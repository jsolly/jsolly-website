import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import {
	JSOLLY_ORIGIN,
	LEGACY_PROJECT,
} from "../../build/blogthedata-redirects.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { legacyVercelRoutes, routePath } from "../support/vercel-routes.ts";

// Two origins stand in for the cutover. Origin A first plays the old
// blogthedata.com: a cache-first recipe worker, like the retired ones (same
// script URLs, scopes and cache prefixes), precaches a page and controls it.
// Origin A then switches to the legacy redirect project: the files in
// legacy/blogthedata/public with the headers and 301s that vercel.json
// compiles to, pointed at origin B instead of www.jsolly.com. The browser's
// update check must install the kill-switch, which empties the caches,
// unregisters and reloads the tab onto origin B's mapped page.
const PUBLIC_DIR = fileURLToPath(
	new URL(`../../${LEGACY_PROJECT}/public/`, import.meta.url),
);
const RECIPE_POST = "/post/15-minute-dump-and-go-instant-pot-recipes/";
const LANDING_TIMEOUT_MS = 15_000;
const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript",
	".txt": "text/plain; charset=utf-8",
};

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

const routes = legacyVercelRoutes();

interface CutoverHarness {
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

function serveOldSite(pathname: string, response: ServerResponse): void {
	for (const [script, worker] of Object.entries(OLD_WORKERS)) {
		if (pathname === script) {
			response.writeHead(200, { "Content-Type": "text/javascript" });
			response.end(oldWorker(worker));
			return;
		}
		if (pathname === worker.page) {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			response.end(oldPage(script, worker.scope));
			return;
		}
	}
	response.writeHead(404, { "Content-Type": "text/plain" });
	response.end("not found");
}

async function readPublic(pathname: string) {
	// normalize() resolves "..", so the path never leaves PUBLIC_DIR.
	const file = join(PUBLIC_DIR, normalize(decodeURIComponent(pathname)));
	try {
		return { file, body: await fs.readFile(file) };
	} catch {
		return null;
	}
}

async function serveLegacy(
	url: URL,
	jsollyOrigin: string,
	response: ServerResponse,
): Promise<void> {
	const { redirect, headers } = routePath(routes, url.pathname);
	if (redirect) {
		response.writeHead(redirect.status, {
			Location: `${redirect.location.replace(JSOLLY_ORIGIN, jsollyOrigin)}${url.search}`,
		});
		response.end();
		return;
	}
	const found = await readPublic(url.pathname);
	const served = found ?? (await readPublic("/404.html"));
	if (!served) {
		throw new Error("fallback /404.html is missing in legacy public/");
	}
	response.writeHead(found ? 200 : 404, {
		"Content-Type":
			CONTENT_TYPES[extname(served.file)] ?? "application/octet-stream",
		...headers,
	});
	response.end(served.body);
}

function listen(
	handler: (url: URL, response: ServerResponse) => Promise<void>,
): Promise<{ server: Server; origin: string }> {
	const server = createServer((request, response) => {
		handler(new URL(request.url ?? "/", "http://127.0.0.1"), response).catch(
			(error: unknown) => {
				response.writeHead(500);
				response.end(String(error));
			},
		);
	});
	return new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", rejectListen);
			const address = server.address();
			if (!address || typeof address === "string") {
				rejectListen(new Error("Expected TCP server address"));
				return;
			}
			resolveListen({ server, origin: `http://127.0.0.1:${address.port}` });
		});
	});
}

async function createCutoverHarness(): Promise<CutoverHarness> {
	let legacyActive = false;
	const jsollyServer = await listen((url, response) => {
		response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		response.end(
			`<!doctype html><html lang="en"><head><title>jsolly.com${url.pathname}</title></head><body></body></html>`,
		);
		return Promise.resolve();
	});
	const legacyServer = await listen((url, response) =>
		legacyActive
			? serveLegacy(url, jsollyServer.origin, response)
			: Promise.resolve(serveOldSite(url.pathname, response)),
	);
	const servers = [legacyServer.server, jsollyServer.server];
	return {
		origins: {
			blogthedata: legacyServer.origin,
			jsolly: jsollyServer.origin,
		},
		setLegacyMode(active: boolean) {
			legacyActive = active;
		},
		async close() {
			await Promise.all(
				servers.map(
					(server) =>
						new Promise<void>((resolveClose) => {
							server.closeAllConnections();
							server.close(() => resolveClose());
						}),
				),
			);
		},
	};
}

let harness: CutoverHarness;
let browser: Browser;

beforeAll(async () => {
	harness = await createCutoverHarness();
	browser = await launchLoopbackBrowser();
});

afterAll(async () => {
	await browser.close();
	await harness.close();
});

// The old site's page title, as the tab shows it while a worker serves it.
const OLD_TITLE = "Recipes on blogthedata.com";
// Chromium's error for a navigation nothing answers with the network gone.
const OFFLINE_FAILURE = /net::ERR_INTERNET_DISCONNECTED/u;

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
async function openUnderOldWorker(context: BrowserContext, path: string) {
	harness.setLegacyMode(false);
	const page = await context.newPage();
	const url = `${harness.origins.blogthedata}${path}`;
	await page.goto(url);
	await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
	return { page, offline: await showOffline(context, page, url) };
}

// Waits until the old origin has no worker registered, then returns what a
// new tab shows for `path` there with the network gone.
async function afterRetirement(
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

it("a recipe tab under the old root worker lands on jsolly.com after an update check", async () => {
	const context = await browser.newContext();
	try {
		const { page, offline } = await openUnderOldWorker(
			context,
			"/recipes/meals/",
		);
		assert.deepEqual(offline, { title: OLD_TITLE });
		harness.setLegacyMode(true);
		// Fire the update check without awaiting it: the kill-switch navigates
		// this tab away, which would destroy an awaited evaluation's context.
		await page.evaluate(() => {
			void navigator.serviceWorker
				.getRegistration()
				.then((registration) => registration?.update());
		});
		await page.waitForURL(`${harness.origins.jsolly}/recipes/meals/`, {
			timeout: LANDING_TIMEOUT_MS,
		});
		const retired = await afterRetirement(context, "/recipes/meals/");
		assert.ok("failure" in retired, `still served: ${JSON.stringify(retired)}`);
		assert.match(retired.failure, OFFLINE_FAILURE);
	} finally {
		await context.close();
	}
});

it("the old recipe post under its own worker lands on jsolly.com /recipes/ after a reload", async () => {
	const context = await browser.newContext();
	try {
		const { page, offline } = await openUnderOldWorker(context, RECIPE_POST);
		assert.deepEqual(offline, { title: OLD_TITLE });
		harness.setLegacyMode(true);
		// The cached page answers the reload; the navigation's update check
		// then installs the kill-switch.
		await page.reload({ waitUntil: "commit" });
		await page.waitForURL(`${harness.origins.jsolly}/recipes/`, {
			timeout: LANDING_TIMEOUT_MS,
		});
		const retired = await afterRetirement(context, RECIPE_POST);
		assert.ok("failure" in retired, `still served: ${JSON.stringify(retired)}`);
		assert.match(retired.failure, OFFLINE_FAILURE);
	} finally {
		await context.close();
	}
});
