import assert from "node:assert/strict";
import { siteHeaderPolicy } from "../../src/lib/csp-policy.ts";
import { it } from "../helpers/fixtures.ts";
import {
	waitForLibraryReady,
	waitForRecipeReady,
} from "../recipes/recipes.helpers.ts";
import {
	type CspPageSpec,
	loadSearchResults,
	openLibraryPopovers,
	openMethodDialog,
	RECIPES,
	visitAll,
} from "./security.helpers.ts";

const HEADER_POLICY = siteHeaderPolicy();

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
	// A no-JavaScript search result, rendered per request by the browse function.
	// biome-ignore lint/security/noSecrets: a page path, not credential material.
	{ path: "/recipes/meals/?browse=1&q=salmon", hosts: [] },
	{ path: "/recipes/", hosts: [], prepare: waitForLibraryReady },
	{
		path: "/recipes/#lemon-salmon-and-asparagus",
		redirect: "/recipes/lemon-salmon-and-asparagus/",
		hosts: [],
		prepare: waitForRecipeReady,
	},
];

it("A visitor can load portfolio and blog pages, embeds and search included, with nothing blocked by the security policy and no service worker", {
	timeout: 60_000,
}, async ({ site, browser }) => {
	for (const { spec, result } of await visitAll(
		browser,
		site.origin,
		PORTFOLIO_AND_BLOG_PAGES,
	)) {
		assert.equal(
			result.header,
			HEADER_POLICY,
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

it("A visitor can use the recipe pages, popovers, dialog, no-JavaScript search and old links with nothing blocked by the security policy, and the recipe app worker runs", {
	timeout: 60_000,
}, async ({ site, browser }) => {
	for (const { spec, result } of await visitAll(
		browser,
		site.origin,
		RECIPE_PAGES,
	)) {
		assert.equal(
			result.header,
			HEADER_POLICY,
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
