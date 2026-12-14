import assert from "node:assert/strict";
import { it } from "../suite.helpers.ts";
import { nodeReuse, sameSet } from "./shell-browser.helpers.ts";

// Every island on these pages must reuse every server-rendered node.
const FULL_REUSE_PAGES = ["/", "/blog/", "/blog/search/"] as const;
// These islands replace part of their server render after hydration; assert
// that core interactive controls and server-rendered cards/tables survive.
const STABLE_REUSE_PAGES = [
	{
		path: "/recipes/meals/",
		stable: ".library-controls *, .recipe-card, .recipe-card *",
	},
	{ path: "/recipes/greek-turkey-patties/", stable: "h1, .trn-view table" },
] as const;

for (const { path, stable } of [
	...FULL_REUSE_PAGES.map((route) => ({ path: route, stable: undefined })),
	...STABLE_REUSE_PAGES,
]) {
	it(`a visitor opening ${path} keeps its server-rendered UI through hydration`, async ({
		site,
		browser,
	}) => {
		const report = await nodeReuse(browser, site.origin, path, stable);
		assert.ok(report.held.size > 0, `${path}: island modules exist`);
		assert.ok(
			sameSet(report.intercepted, report.held),
			`${path}: modules were held until the SSR snapshot`,
		);
		assert.deepEqual(report.errors, [], `${path}: no browser errors`);
		assert.ok(report.total > 0, `${path}: island nodes are server-rendered`);
		const retained = stable ? report.stable : report;
		assert.ok(
			retained.total > 0,
			`${path}: expected nodes are server-rendered`,
		);
		assert.equal(
			retained.reused,
			retained.total,
			`${path}: expected server-rendered nodes survive hydration`,
		);
	});
}
