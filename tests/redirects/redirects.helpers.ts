import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import { z } from "zod";
import { LEGACY_PROJECT } from "../../build/blogthedata-redirects.ts";
import { SITE_ORIGIN } from "../../src/content/constants.ts";
import { collectErrors } from "../helpers/browser.ts";
import {
	type CompiledRoute,
	compileRoutes,
	layered,
	listen,
	routePath,
	staticFile,
} from "../helpers/deployment.ts";
import { DESKTOP } from "../helpers/fixtures.ts";
import {
	type CanonicalRecipe,
	COLLECTIONS,
	waitForLibraryReady,
	waitForRecipeReady,
} from "../recipes/recipes.helpers.ts";

// The two-origin cutover harness the kill-switch scenarios run against
// (old-site-service-workers.test.ts tells the story), and the tab helpers that
// drive Chromium through it. Origin A plays the old blogthedata.com, then the
// legacy redirect project; origin B plays www.jsolly.com.

const PUBLIC_DIR = fileURLToPath(
	new URL(`../../${LEGACY_PROJECT}/public/`, import.meta.url),
);
export const RECIPE_POST = "/post/15-minute-dump-and-go-instant-pot-recipes/";
export const LANDING_TIMEOUT_MS = 15_000;

interface OldWorkerSpec {
	cache: string;
	scope: string;
	page: string;
}

const OLD_WORKERS: Record<string, OldWorkerSpec> = {
	"/recipe-service-worker.js": {
		cache: "recipe-pages-pwa-fixture",
		scope: "/",
		page: "/recipes/meals/",
	},
	[`${RECIPE_POST}service-worker.js`]: {
		cache: "recipe-pwa-fixture",
		scope: RECIPE_POST,
		page: RECIPE_POST,
	},
};

const LEGACY_VERCEL_JSON = fileURLToPath(
	new URL("../../legacy/blogthedata/vercel.json", import.meta.url),
);

// The parts of a vercel.json that routing reads.
const routingSchema = z.object({
	redirects: z.array(
		z.strictObject({
			source: z.string(),
			destination: z.string(),
			statusCode: z.number(),
		}),
	),
	headers: z.array(
		z.strictObject({
			source: z.string(),
			headers: z.array(z.strictObject({ key: z.string(), value: z.string() })),
		}),
	),
});

/** The legacy project's committed vercel.json, compiled. */
function legacyVercelRoutes(): readonly CompiledRoute[] {
	return compileRoutes(
		routingSchema.parse(JSON.parse(readFileSync(LEGACY_VERCEL_JSON, "utf8"))),
	);
}

const routes = legacyVercelRoutes();

export interface CutoverHarness {
	origins: { blogthedata: string; jsolly: string };
	setLegacyMode: (active: boolean) => void;
	close: () => Promise<void>;
}

function oldWorker({ cache, page }: OldWorkerSpec): string {
	return `const CACHE = ${JSON.stringify(cache)};
const ASSETS = ${JSON.stringify([page])};
self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE).then((store) => store.addAll(ASSETS)));
});
self.addEventListener("activate", (event) => {
	event.waitUntil(self.clients.claim());
});
self.addEventListener("fetch", (event) => {
	const { pathname } = new URL(event.request.url);
	if (event.request.method !== "GET" || !ASSETS.includes(pathname)) return;
	event.respondWith(
		caches.match(pathname).then((hit) => hit ?? fetch(event.request)),
	);
});
`;
}

function oldPage(script: string, scope: string): string {
	return `<!doctype html><html lang="en"><head><title>Recipes on blogthedata.com</title></head><body><p>Saved recipes</p><script>navigator.serviceWorker.register(${JSON.stringify(script)}, { scope: ${JSON.stringify(scope)}, updateViaCache: "none" });</script></body></html>`;
}

const HTML = { "Content-Type": "text/html; charset=utf-8" };

function oldSite(pathname: string): Response {
	for (const [script, worker] of Object.entries(OLD_WORKERS)) {
		if (pathname === script) {
			return new Response(oldWorker(worker), {
				headers: { "Content-Type": "text/javascript" },
			});
		}
		if (pathname === worker.page) {
			return new Response(oldPage(script, worker.scope), { headers: HTML });
		}
	}
	return new Response("not found", {
		status: 404,
		headers: { "Content-Type": "text/plain" },
	});
}

/** The legacy redirect project's answer, with its redirects pointed at `jsollyOrigin`. */
async function legacySite(
	request: Request,
	jsollyOrigin: string,
): Promise<Response> {
	const { pathname, search } = new URL(request.url);
	const { redirect, headers } = routePath(routes, pathname);
	if (redirect) {
		return new Response(null, {
			status: redirect.status,
			headers: {
				Location: `${redirect.location.replace(SITE_ORIGIN, jsollyOrigin)}${search}`,
			},
		});
	}
	return layered(await staticFile(PUBLIC_DIR, request), new Headers(headers));
}

export async function createCutoverHarness(): Promise<CutoverHarness> {
	let legacyActive = false;
	const jsolly = await listen((request) =>
		Promise.resolve(
			new Response(
				`<!doctype html><html lang="en"><head><title>jsolly.com${new URL(request.url).pathname}</title></head><body></body></html>`,
				{ headers: HTML },
			),
		),
	);
	let blogthedata: Awaited<ReturnType<typeof listen>>;
	try {
		blogthedata = await listen((request) =>
			legacyActive
				? legacySite(request, jsolly.origin)
				: Promise.resolve(oldSite(new URL(request.url).pathname)),
		);
	} catch (error) {
		await jsolly.close();
		throw error;
	}
	return {
		origins: { blogthedata: blogthedata.origin, jsolly: jsolly.origin },
		setLegacyMode(active: boolean) {
			legacyActive = active;
		},
		async close() {
			await Promise.all([blogthedata.close(), jsolly.close()]);
		},
	};
}

/** What a tab shows for a navigation: the page's title, or why the navigation failed. */
type Shown = { readonly title: string } | { readonly failure: string };

// Navigates `page` to `url` with the network gone and reports what it shows.
async function showOffline(
	context: BrowserContext,
	page: Page,
	url: string,
): Promise<Shown> {
	await context.setOffline(true);
	try {
		await page.goto(url);
		return { title: await page.title() };
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return { failure: error.message };
	} finally {
		await context.setOffline(false);
	}
}

// Opens `path` on the old site, waits until its worker controls the tab, then
// returns the tab and what it shows for `path` with the network gone.
export async function openUnderOldWorker(
	harness: CutoverHarness,
	context: BrowserContext,
	path: string,
) {
	harness.setLegacyMode(false);
	const page = await context.newPage();
	const url = `${harness.origins.blogthedata}${path}`;
	await page.goto(url);
	await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
	return { page, offline: await showOffline(context, page, url) };
}

// Waits until the old origin has no worker registered, then returns what a
// new tab shows for `path` there with the network gone.
export async function afterRetirement(
	harness: CutoverHarness,
	context: BrowserContext,
	path: string,
): Promise<Shown> {
	const page = await context.newPage();
	await page.goto(`${harness.origins.blogthedata}/404.html`);
	await page.waitForFunction(
		async () => (await navigator.serviceWorker.getRegistrations()).length === 0,
		undefined,
		{ timeout: LANDING_TIMEOUT_MS },
	);
	return showOffline(context, page, `${harness.origins.blogthedata}${path}`);
}

// Follows a legacy blogthedata.com fragment link to the recipe's page, then
// reloads it and takes its Back link to the collection.

/**
 * Opens the legacy link `landing` + `#<recipe id>` after an earlier visit to
 * /about/, and reports what the reader meets: the recipe page's heading, the
 * history entries the redirect added, its Back link's address, where that link
 * returns to after a reload, and the page's errors.
 */
export async function collectLegacyRedirectResult(
	browser: Browser,
	origin: string,
	recipe: CanonicalRecipe,
	landing: string,
) {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP,
	});
	try {
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		const collectionSlug = COLLECTIONS[recipe.type];
		const recipePage = `${origin}/recipes/${recipe.id}/`;
		const collectionPage = `${origin}/recipes/${collectionSlug}/`;
		// An earlier off-library entry: Back through history would leave recipes.
		await page.goto(`${origin}/about/`);
		const entriesBefore = await page.evaluate(() => history.length);

		await page.goto(`${origin}${landing}#${recipe.id}`, {
			waitUntil: "commit",
		});
		await page.waitForURL(recipePage);
		await waitForRecipeReady(page);

		const section = page.locator(`.recipe-page section#${recipe.id}`);
		await section.waitFor();
		const heading = await section
			.getByRole("heading", { level: 1 })
			.textContent();
		const historyLengthAfterRedirect = await page.evaluate(
			() => history.length,
		);

		const back = page.getByRole("link", {
			name: `← Back to ${collectionSlug}`,
			exact: true,
		});
		const backHref = await back.getAttribute("href");

		// A reload preserves the collection-returning Back link instead of going to /about/.
		await page.reload();
		await waitForRecipeReady(page);
		await back.click();
		await page.waitForURL(collectionPage);
		await waitForLibraryReady(page);
		return {
			heading,
			historyDelta: historyLengthAfterRedirect - entriesBefore,
			backHref,
			returnedPathname: new URL(page.url()).pathname,
			errors,
		};
	} finally {
		await context.close();
	}
}
