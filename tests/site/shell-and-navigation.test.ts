import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import {
	collectErrors,
	serveStatic,
	stubOffOrigin,
	waitForHydration,
} from "../browser.ts";
import { DIST } from "../built-site.ts";
import type { VercelSite } from "../vercel-site.ts";
import { nodeReuse } from "./hydration-node-reuse.ts";
import { landmarkLinks } from "./landmark-links.ts";
import { nextReleaseIndexHtml } from "./next-release-index.ts";
import { sameSet } from "./same-set.ts";

const GEO_DEV_LINK = /Geo Dev/u;
const NEXT_SHA = "b".repeat(40);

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

const SITE_LINKS = [
	{ text: "About", href: "/about/", target: null, rel: null },
	{ text: "Contact", href: "/contact/", target: null, rel: null },
	{ text: "Blog", href: "/blog/", target: null, rel: null },
	{ text: "My Recipes", href: "/recipes/", target: null, rel: null },
	{
		text: "Resume",
		href: "/John-Solly-Resume.pdf",
		target: "_blank",
		rel: "noopener noreferrer",
	},
];

let browser: Browser;
let site: VercelSite;
let nextIndexHtml: string;

beforeAll(async () => {
	nextIndexHtml = await nextReleaseIndexHtml(DIST, NEXT_SHA);
	site = await serveStatic(DIST, { "Cache-Control": "no-store" });
	browser = await launchLoopbackBrowser();
});

afterAll(async () => {
	await browser.close();
	await site.close();
});

for (const { path, stable } of [
	...FULL_REUSE_PAGES.map((route) => ({ path: route, stable: undefined })),
	...STABLE_REUSE_PAGES,
]) {
	// biome-ignore lint/suspicious/noLoopFunc: beforeAll assigns browser and site once, before any case runs.
	it(`a visitor opening ${path} keeps its server-rendered UI through hydration`, async () => {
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

it("a phone blog visitor uses shared navigation and the hydrated category disclosure without horizontal overflow", async () => {
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
	});
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.goto(`${site.origin}/blog/works-cited/`);
		await waitForHydration(page);
		const menu = page.getByRole("button", { name: "Toggle mobile menu" });
		await menu.click();
		await page
			.getByRole("navigation", { name: "Mobile navigation" })
			.waitFor({ state: "visible" });
		await menu.press("Escape");
		assert.equal(await menu.getAttribute("aria-expanded"), "false");

		const toggle = page.getByRole("button", {
			name: "Categories",
			exact: true,
		});
		assert.equal(await toggle.getAttribute("aria-expanded"), "false");
		await toggle.focus();
		await toggle.press("Enter");
		await page.waitForFunction(
			() =>
				document
					.querySelector(".category-toggle")
					?.getAttribute("aria-expanded") === "true",
		);
		const category = page
			.getByRole("navigation", { name: "Blog navigation" })
			.getByRole("link", { name: GEO_DEV_LINK });
		await category.waitFor({ state: "visible" });
		for (const width of [320, 390]) {
			// biome-ignore lint/performance/noAwaitInLoops: each viewport width must be applied before measuring this shared page.
			await page.setViewportSize({ width, height: 844 });
			const bounds = await page.locator(".category-options").boundingBox();
			assert.ok(
				bounds && bounds.x >= 0 && bounds.x + bounds.width <= width,
				"every category stays inside the viewport when the toolbar wraps",
			);
		}
		await toggle.press("Tab");
		assert.equal(
			await page.evaluate(
				() => document.activeElement?.closest(".category-options") !== null,
			),
			true,
			"Tab reaches category links",
		);
		await toggle.click();
		await category.waitFor({ state: "hidden" });

		await page.goto(
			`${site.origin}/blog/Planetary-Computer-STAC-Landsat-data/`,
		);
		assert.ok(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
			"the preserved long image credit must wrap within the mobile page",
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a desktop blog visitor reaches the archive through the section toolbar and shared primary navigation", async () => {
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
	});
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.goto(`${site.origin}/blog/works-cited/`);
		await waitForHydration(page);
		assert.equal(
			await page
				.getByRole("button", { name: "Toggle mobile menu" })
				.isVisible(),
			false,
		);
		assert.equal(
			await page
				.getByRole("navigation", { name: "Primary navigation" })
				.isVisible(),
			true,
		);
		await Promise.all([
			page.waitForURL("**/blog/all-posts/"),
			page
				.getByRole("navigation", { name: "Blog navigation" })
				.getByRole("link", { name: "All posts", exact: true })
				.click(),
		]);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("a phone visitor without JavaScript can use shared links, categories and GET search", async () => {
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
		javaScriptEnabled: false,
	});
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		await page.goto(`${site.origin}/blog/works-cited/`);
		assert.equal(
			await page
				.getByRole("button", { name: "Toggle mobile menu" })
				.isVisible(),
			false,
		);
		assert.equal(
			await page
				.getByRole("navigation", { name: "Mobile navigation" })
				.getByRole("link", { name: "My Recipes" })
				.isVisible(),
			true,
		);
		const toolbar = page.getByRole("navigation", { name: "Blog navigation" });
		const category = toolbar.getByRole("link", { name: GEO_DEV_LINK });
		assert.equal(await category.isVisible(), true);
		await Promise.all([
			page.waitForURL("**/blog/category/Geodev/"),
			category.click(),
		]);
		await page.getByLabel("Search posts", { exact: true }).fill("django");
		await Promise.all([
			page.waitForURL("**/blog/search/?searched=django"),
			page.getByRole("button", { name: "Search", exact: true }).click(),
		]);
	} finally {
		await context.close();
	}
});

it("a visitor on / reaches the on-site blog and recipes in the same tab and gets the resume in a new tab", async () => {
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
	});
	try {
		await stubOffOrigin(context, site.origin);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.goto(`${site.origin}/`);
		await waitForHydration(page);
		await page.getByRole("button", { name: "Toggle mobile menu" }).click();
		await page
			.getByRole("navigation", { name: "Mobile navigation" })
			.waitFor({ state: "visible" });
		const names = [
			"Primary navigation",
			"Mobile navigation",
			"Footer navigation",
		];
		const landmarks = Object.fromEntries(
			await Promise.all(
				names.map(async (name) => [name, await landmarkLinks(page, name)]),
			),
		);
		assert.deepEqual(landmarks, {
			"Primary navigation": SITE_LINKS,
			"Mobile navigation": SITE_LINKS,
			"Footer navigation": SITE_LINKS,
		});
		assert.deepEqual(errors, [], "no page errors");
	} finally {
		await context.close();
	}
});

it("detects a new release, lets the visitor dismiss and reopen the notice, and reloads into the new release on request", async () => {
	let release: "A" | "B" = "A";
	const context = await browser.newContext({ serviceWorkers: "block" });
	try {
		await stubOffOrigin(context, site.origin);
		await context.route(`${site.origin}/release.json`, async (route) => {
			if (release === "A") {
				await route.continue();
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				headers: { "Cache-Control": "no-store" },
				body: JSON.stringify({ sha: NEXT_SHA }),
			});
		});
		await context.route(`${site.origin}/`, async (route) => {
			if (release === "A") {
				await route.continue();
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: "text/html; charset=utf-8",
				headers: { "Cache-Control": "no-store" },
				body: nextIndexHtml,
			});
		});
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
		await page.clock.install();
		const initialCheck = page.waitForResponse((response) =>
			response.url().endsWith("/release.json"),
		);
		await page.goto(`${site.origin}/`);
		await initialCheck;
		const notice = page.locator("#site-update-notice");
		assert.equal(await notice.isVisible(), false);

		release = "B";
		const nextCheck = page.waitForResponse((response) =>
			response.url().endsWith("/release.json"),
		);
		await page.clock.fastForward(6 * 60_000);
		await nextCheck;
		await notice.waitFor({ state: "visible" });

		await page.getByRole("button", { name: "Later", exact: true }).click();
		await page
			.getByRole("button", { name: "Show update", exact: true })
			.waitFor({ state: "visible" });
		await page
			.getByRole("button", { name: "Show update", exact: true })
			.click();
		const reloadButton = page.getByRole("button", {
			name: "Update and reload",
			exact: true,
		});
		await reloadButton.waitFor({ state: "visible" });

		await Promise.all([page.waitForEvent("load"), reloadButton.click()]);
		assert.equal(
			await page.locator("#site-update-notice").getAttribute("data-release"),
			NEXT_SHA,
		);
		assert.equal(await notice.isVisible(), false);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
