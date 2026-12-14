import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { siteHeaderPolicy } from "../../src/lib/csp-policy.ts";
import { serveStatic } from "../browser.ts";
import { DIST } from "../built-site.ts";
import type { VercelSite } from "../vercel-site.ts";
import {
	loadSearchResults,
	openLibraryPopovers,
	openMethodDialog,
	waitForLibraryHydrated,
	waitForRecipeDetail,
} from "./csp-page-preparation.ts";
import {
	type CspPageSpec,
	RECIPES,
	visit,
	visitAll,
} from "./visit-under-csp.ts";

const UNLISTED_IMAGE = "https://example.invalid/x.png";

let site: VercelSite;
let browser: Browser;
let headerPolicy: string;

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
	{ path: "/recipes/", hosts: [], prepare: waitForLibraryHydrated },
	{
		path: "/recipes/#lemon-salmon-and-asparagus",
		redirect: "/recipes/lemon-salmon-and-asparagus/",
		hosts: [],
		prepare: waitForRecipeDetail,
	},
];

beforeAll(async () => {
	headerPolicy = siteHeaderPolicy();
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
	for (const { spec, result } of await visitAll(
		browser,
		site.origin,
		PORTFOLIO_AND_BLOG_PAGES,
	)) {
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
	for (const { spec, result } of await visitAll(
		browser,
		site.origin,
		RECIPE_PAGES,
	)) {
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
	const control = await visit(browser, site.origin, {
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
