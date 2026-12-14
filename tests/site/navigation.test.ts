import assert from "node:assert/strict";
import {
	collectErrors,
	stubOffOrigin,
	waitForHydration,
} from "../browser.helpers.ts";
import { DESKTOP, it, PHONE } from "../suite.helpers.ts";
import { landmarkLinks } from "./shell-browser.helpers.ts";

const GEO_DEV_LINK = /Geo Dev/u;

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

it("a phone blog visitor uses shared navigation and the hydrated category disclosure without horizontal overflow", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		viewport: PHONE,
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

it("a desktop blog visitor reaches the archive through the section toolbar and shared primary navigation", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		viewport: DESKTOP,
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

it("a phone visitor without JavaScript can use shared links, categories and GET search", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		viewport: PHONE,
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

it("a visitor on / reaches the on-site blog and recipes in the same tab and gets the resume in a new tab", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		viewport: PHONE,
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
