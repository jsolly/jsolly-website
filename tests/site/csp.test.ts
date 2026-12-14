import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { siteHeaderPolicy } from "../../src/lib/csp-policy.ts";
import { serveStatic } from "../browser.ts";
import { DIST } from "../built-site.ts";
import type { VercelSite } from "../vercel-site.ts";
import {
	type CspPageSpec,
	loadSearchResults,
	openLibraryPopovers,
	openMethodDialog,
	RECIPES,
	visitAll,
	waitForLibraryHydrated,
	waitForRecipeDetail,
} from "./csp-visits.ts";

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
