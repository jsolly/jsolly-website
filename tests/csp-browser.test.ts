import assert from "node:assert/strict";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { launchLoopbackBrowser } from "../monitoring/loopback-browser.ts";
import { siteHeaderPolicy } from "../src/lib/csp-policy.ts";
import { config as vercelConfig } from "../vercel.ts";
import { collectErrors, serveStatic, stubOffOrigin } from "./browser.ts";
import { DIST } from "./support/built-site.ts";
import type { VercelSite } from "./support/vercel-site.ts";

const RECIPES = "/recipes/";
const UNLISTED_IMAGE = "https://example.invalid/x.png";
const PROTEINS = /^Proteins:/u;
const WAIT_MS = 15_000;

interface CspViolation {
	directive: string;
	blocked: string;
	policy: string;
}

interface CspPageSpec {
	path: string;
	hosts: readonly string[];
	prepare?: (page: Page) => Promise<void>;
	redirect?: string;
}

declare global {
	interface Window {
		__violations?: CspViolation[];
	}
}

let site: VercelSite;
let browser: Browser;
let headerPolicy: string;

async function loadSearchResults(page: Page) {
	await page.locator(".post-card").first().waitFor();
	await page.evaluate(() => {
		for (const image of document.querySelectorAll(".post-card img")) {
			if (image instanceof HTMLImageElement) {
				image.loading = "eager";
			}
		}
	});
}

async function openMethodDialog(page: Page) {
	await page
		.getByRole("button", { name: "Learn more about Tabular Recipe Notation" })
		.click();
	await page.getByRole("dialog").waitFor();
}

async function openLibraryPopovers(page: Page) {
	await page.locator("[data-hydrated=true]").waitFor();
	await page.getByRole("button", { name: PROTEINS }).click();
	await page.locator(".multi-options").waitFor();
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "About nutrition filters" }).click();
	await page.locator(".nutrition-help").waitFor();
}

async function waitForLibrary(page: Page) {
	await page.locator("[data-hydrated=true]").waitFor();
}

async function waitForRecipeDetail(page: Page) {
	await page.locator(".recipe-detail").waitFor();
}

const PORTFOLIO_AND_BLOG_PAGES: readonly CspPageSpec[] = [
	{ path: "/about/", hosts: [] },
	{ path: "/blog/", hosts: [] },
	{
		path: "/blog/how-to-debug-an-astro-app/",
		hosts: ["www.youtube-nocookie.com"],
	},
	{ path: "/blog/Planetary-Computer-STAC-Landsat-data/", hosts: [] },
	{ path: "/blog/productivity-flow-chart/", hosts: ["viewer.diagrams.net"] },
	{
		path: "/blog/search/?searched=django",
		hosts: [],
		prepare: loadSearchResults,
	},
];

const RECIPE_PAGES: readonly CspPageSpec[] = [
	{
		path: "/recipes/greek-turkey-patties/",
		hosts: [],
		prepare: openMethodDialog,
	},
	{ path: "/recipes/meals/", hosts: [], prepare: openLibraryPopovers },
	{ path: "/recipes/", hosts: [], prepare: waitForLibrary },
	{
		path: "/recipes/#lemon-salmon-and-asparagus",
		redirect: "/recipes/lemon-salmon-and-asparagus/",
		hosts: [],
		prepare: waitForRecipeDetail,
	},
];

/**
 * Settles once `context` has requested every `expected` host or given up on
 * one, with an error naming each host it never requested within WAIT_MS (or
 * before the context closed). It never rejects, so a visit that fails earlier
 * leaves no stray rejection behind. Start it before navigating so no request
 * goes unseen.
 */
async function missedHosts(
	context: BrowserContext,
	expected: readonly string[],
): Promise<readonly Error[]> {
	const outcomes = await Promise.all(
		expected.map((host) =>
			context
				.waitForEvent("request", {
					predicate: (request) => new URL(request.url()).host === host,
					timeout: WAIT_MS,
				})
				.then(
					() => null,
					(error: unknown) =>
						new Error(`the page never requested ${host}`, { cause: error }),
				),
		),
	);
	return outcomes.filter((outcome) => outcome !== null);
}

async function visit({
	path,
	hosts: expected,
	prepare,
	redirect,
}: CspPageSpec) {
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
	});
	const hosts = await stubOffOrigin(context, site.origin);
	await context.addInitScript(() => {
		window.__violations = [];
		document.addEventListener("securitypolicyviolation", (event) => {
			window.__violations?.push({
				directive: event.effectiveDirective,
				blocked: event.blockedURI,
				policy: event.originalPolicy,
			});
		});
	});
	const page = await context.newPage();
	page.setDefaultTimeout(WAIT_MS);
	const errors: string[] = collectErrors(page);
	const missed = missedHosts(context, expected);
	try {
		const target = redirect ? `${site.origin}${redirect}` : undefined;
		const redirected = target
			? page.waitForResponse(
					(candidate) =>
						candidate.url() === target &&
						candidate.request().resourceType() === "document",
				)
			: undefined;
		let response = await page.goto(`${site.origin}${path}`, {
			waitUntil: redirect ? "commit" : "load",
		});
		if (redirected && target) {
			response = await redirected;
			await page.waitForURL(target, { waitUntil: "load" });
		}
		await page.evaluate(() => {
			for (const element of document.querySelectorAll("img, iframe")) {
				if (
					element instanceof HTMLImageElement ||
					element instanceof HTMLIFrameElement
				) {
					element.loading = "eager";
				}
			}
		});
		await prepare?.(page);
		await page.waitForFunction(
			() =>
				!document.querySelector("astro-island[ssr]") &&
				Array.from(document.images).every((image) => image.complete),
		);
		const misses = await missed;
		if (misses.length > 0) {
			throw new AggregateError(
				misses,
				misses.map(({ message }) => message).join("; "),
			);
		}
		if (path.startsWith(RECIPES)) {
			await page.waitForFunction(() => navigator.serviceWorker.controller);
		}
		return {
			header: response?.headers()["content-security-policy"],
			metaPolicies: await page
				.locator('meta[http-equiv="content-security-policy"]')
				.evaluateAll((metas) =>
					metas.map((meta) => meta.getAttribute("content") ?? ""),
				),
			violations: await page.evaluate(() => window.__violations ?? []),
			requested: [...hosts].toSorted((a, b) => a.localeCompare(b, "en")),
			workerScope: await page.evaluate(
				async () =>
					(await navigator.serviceWorker.getRegistration())?.scope ?? null,
			),
			errors,
		};
	} finally {
		await context.close();
	}
}

async function visitAll(specs: readonly CspPageSpec[]) {
	const results: {
		spec: CspPageSpec;
		result: Awaited<ReturnType<typeof visit>>;
	}[] = [];
	for (const spec of specs) {
		// biome-ignore lint/performance/noAwaitInLoops: run one page at a time so each page's off-origin requests stay isolated.
		results.push({ spec, result: await visit(spec) });
	}
	return results;
}

beforeAll(async () => {
	headerPolicy = siteHeaderPolicy(vercelConfig);
	site = await serveStatic(DIST, { "Content-Security-Policy": headerPolicy });
	browser = await launchLoopbackBrowser();
});

afterAll(async () => {
	await browser.close();
	await site.close();
});

it("portfolio and blog pages (including YouTube, diagrams.net embeds and search) load under both CSP policies without violations or a service worker", {
	timeout: 60_000,
}, async () => {
	for (const { spec, result } of await visitAll(PORTFOLIO_AND_BLOG_PAGES)) {
		assert.equal(
			result.header,
			headerPolicy,
			`${spec.path}: header policy sent`,
		);
		assert.equal(
			result.metaPolicies.length,
			1,
			`${spec.path}: one meta policy`,
		);
		assert.deepEqual(result.violations, [], `${spec.path}: CSP violations`);
		assert.deepEqual(result.errors, [], `${spec.path}: page errors`);
		assert.equal(result.workerScope, null, `${spec.path}: no service worker`);
		for (const host of spec.hosts) {
			assert.ok(
				result.requested.includes(host),
				`${spec.path} requested ${host} (requested: ${result.requested.join(", ") || "none"})`,
			);
		}
	}
});

it("recipe landing, library with popovers, detail with notation dialog, and legacy hash redirect load under both CSP policies with the /recipes/ service worker active", {
	timeout: 60_000,
}, async () => {
	for (const { spec, result } of await visitAll(RECIPE_PAGES)) {
		assert.equal(
			result.header,
			headerPolicy,
			`${spec.path}: header policy sent`,
		);
		assert.equal(
			result.metaPolicies.length,
			1,
			`${spec.path}: one meta policy`,
		);
		assert.deepEqual(result.violations, [], `${spec.path}: CSP violations`);
		assert.deepEqual(result.errors, [], `${spec.path}: page errors`);
		assert.equal(
			result.workerScope,
			`${site.origin}${RECIPES}`,
			`${spec.path}: service worker scope`,
		);
	}
});

it("positive control: an image from an unlisted host injected on /about/ raises one img-src violation per policy and never leaves the page", {
	timeout: 30_000,
}, async () => {
	const control = await visit({
		path: "/about/",
		hosts: [],
		prepare: async (page) => {
			await page.evaluate((src) => {
				const image = document.createElement("img");
				image.src = src;
				image.alt = "";
				document.body.append(image);
			}, UNLISTED_IMAGE);
			await page.waitForFunction(() => (window.__violations?.length ?? 0) >= 2);
		},
	});
	const metaPolicy = control.metaPolicies[0] ?? "";
	const policyName = (policy: string) => {
		if (policy === headerPolicy) return "header";
		if (policy === metaPolicy) return "meta";
		return policy;
	};
	assert.deepEqual(
		control.violations
			.map(({ policy, ...violation }) => ({
				...violation,
				policy: policyName(policy),
			}))
			.toSorted((a, b) => a.policy.localeCompare(b.policy, "en")),
		["header", "meta"].map((policy) => ({
			directive: "img-src",
			blocked: UNLISTED_IMAGE,
			policy,
		})),
		"an image from an unlisted host raises exactly one img-src violation per policy",
	);
	assert.ok(
		!control.requested.includes(new URL(UNLISTED_IMAGE).host),
		"the blocked image never left the page",
	);
});
