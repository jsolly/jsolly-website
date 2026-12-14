import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import type { Browser, Page } from "playwright";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { launchLoopbackBrowser } from "../monitoring/loopback-browser.ts";
import { collectErrors, serveStatic, waitForHydration } from "./browser.ts";
import { DESKTOP_VIEWPORT } from "./recipes-browser.ts";
import {
	loadCanonicalRecipes,
	sortStrings,
} from "./support/canonical-recipes.ts";
import type { VercelSite } from "./support/vercel-site.ts";

// biome-ignore lint/security/noSecrets: hostile public search fixture
const HOSTILE_QUERY = "<script>alert(1)</script>";
// biome-ignore lint/security/noSecrets: HTML canonical selector
const CANONICAL = 'link[rel="canonical"]';
// biome-ignore lint/security/noSecrets: public shuffle state form field selector
const SHUFFLE_SEED_FIELD = 'input[name="seed"]';
const NO_MATCHES = /No recipes match/u;

let site: VercelSite | undefined;
let browser: Browser | undefined;

before(async () => {
	site = await serveStatic();
	browser = await launchLoopbackBrowser();
});

after(async () => {
	await browser?.close();
	await site?.close();
});

function visibleCardIds(page: Page): Promise<string[]> {
	return page
		.locator(".recipe-card .title-button")
		.evaluateAll((links) =>
			links.map((link) => link.getAttribute("data-recipe-id") ?? ""),
		);
}

async function allPaginatedCardIds(page: Page): Promise<string[]> {
	const start = new URL(page.url());
	if (start.searchParams.get("shuffle") === "1") {
		start.searchParams.delete("shuffle");
		start.searchParams.set(
			"seed",
			await page.locator(SHUFFLE_SEED_FIELD).inputValue(),
		);
	}
	const ids: string[] = [];
	let hasNext = true;
	while (hasNext) {
		// biome-ignore lint/performance/noAwaitInLoops: each native page must load before following Next recipes.
		ids.push(...(await visibleCardIds(page)));
		const next = page.getByRole("link", { name: "Next recipes", exact: true });
		hasNext = (await next.count()) > 0;
		if (!hasNext) break;
		await Promise.all([page.waitForEvent("load"), next.click()]);
	}
	if (page.url() !== start.href) {
		await page.goto(start.href);
	}
	return ids;
}

it("native filters, search, shuffle, reset, and pagination survive full-page reloads without JS", async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const mealCount = recipes.filter((recipe) => recipe.type === "meal").length;
	const salmonFishIds = sortStrings(
		recipes
			.filter(
				(recipe) =>
					recipe.type === "meal" &&
					recipe.proteinType === "fish" &&
					recipe.title.toLowerCase().includes("salmon"),
			)
			.map((recipe) => recipe.id),
	);
	const ketoSmoothieIds = sortStrings(
		recipes
			.filter(
				(recipe) =>
					recipe.type === "smoothie" && recipe.nutrition.net_carbs_g <= 12.5,
			)
			.map((recipe) => recipe.id),
	);

	const context = await browser.newContext({
		javaScriptEnabled: false,
		viewport: DESKTOP_VIEWPORT,
		serviceWorkers: "block",
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { warnings: true });
	try {
		await page.goto(`${site.origin}/recipes/meals/`);
		assert.equal(
			await page.locator(".recipe-card").count(),
			Math.min(6, mealCount),
		);
		await page
			.getByRole("searchbox", { name: "Search recipes" })
			.fill("salmon");
		assert.equal(
			await page
				.getByRole("checkbox", { name: "Not keto", exact: true })
				.count(),
			0,
		);
		await page.getByRole("checkbox", { name: "Fish", exact: true }).check();
		await page.getByRole("button", { name: "Apply filters" }).click();
		await page.waitForURL("**/recipes/meals/?**");
		assert.equal(new URL(page.url()).searchParams.get("q"), "salmon");
		assert.equal(
			await page
				.getByRole("searchbox", { name: "Search recipes" })
				.inputValue(),
			"salmon",
		);

		const original = await allPaginatedCardIds(page);
		assert.deepEqual(sortStrings(original), salmonFishIds);

		const orders = new Set<string>([original.join(",")]);
		async function shuffleOnce() {
			await Promise.all([
				page.waitForEvent("load"),
				page.getByRole("button", { name: "Shuffle meals" }).click(),
			]);
			const ids = await allPaginatedCardIds(page);
			assert.deepEqual(sortStrings(ids), sortStrings(original));
			orders.add(ids.join(","));
			assert.equal(
				await page
					.getByRole("searchbox", { name: "Search recipes" })
					.inputValue(),
				"salmon",
			);
		}
		await shuffleOnce();
		await shuffleOnce();
		await shuffleOnce();
		assert.ok(
			orders.size > 1,
			"shuffle changes order while preserving every match",
		);

		const savedOrder = await allPaginatedCardIds(page);
		const savedSeed = await page.locator(SHUFFLE_SEED_FIELD).inputValue();
		assert.ok(savedSeed);
		assert.equal(
			await page
				.getByRole("checkbox", { name: "Fish", exact: true })
				.isChecked(),
			true,
		);
		await Promise.all([
			page.waitForEvent("load"),
			page.getByRole("button", { name: "Apply filters" }).click(),
		]);
		assert.deepEqual(await allPaginatedCardIds(page), savedOrder);
		assert.equal(
			await page.locator(SHUFFLE_SEED_FIELD).inputValue(),
			savedSeed,
		);

		await page.getByRole("link", { name: "Reset filters" }).click();
		await page.waitForURL("**/recipes/meals/");
		assert.equal(
			await page.locator(".recipe-card").count(),
			Math.min(6, mealCount),
		);
		const pageOneIds = await visibleCardIds(page);
		await Promise.all([
			page.waitForEvent("load"),
			page.getByRole("link", { name: "Next recipes", exact: true }).click(),
		]);
		const pageTwoIds = await visibleCardIds(page);
		assert.equal(pageTwoIds.length, 6);
		assert.ok(pageTwoIds.every((id) => !pageOneIds.includes(id)));

		await page.goto(`${site.origin}/recipes/smoothies/`);
		assert.equal(
			await page.getByRole("button", { name: "Shuffle smoothies" }).count(),
			1,
		);
		assert.deepEqual(
			sortStrings(await allPaginatedCardIds(page)),
			ketoSmoothieIds,
		);
		await page
			.getByRole("searchbox", { name: "Search recipes" })
			.fill("impossiblezzznomatch");
		await Promise.all([
			page.waitForEvent("load"),
			page.getByRole("button", { name: "Apply filters" }).click(),
		]);
		assert.equal(await page.locator(".recipe-card").count(), 0);
		assert.match(
			(await page.locator(".no-results").textContent()) ?? "",
			NO_MATCHES,
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("native browse HTTP response sets no-store/noindex headers, preserves canonical and CSP script bytes, escapes hostile text, and renders with JS enabled", async () => {
	assert.ok(site && browser);
	const original = new JSDOM(
		await readFile("dist/recipes/meals/index.html", "utf8"),
	);
	const query = new URLSearchParams({
		browse: "1",
		q: HOSTILE_QUERY,
	});
	const response = await fetch(`${site.origin}/recipes/meals/?${query}`, {
		headers: { accept: "text/html" },
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");

	const rendered = new JSDOM(await response.text());
	try {
		const beforeDocument = original.window.document;
		const afterDocument = rendered.window.document;
		assert.equal(
			afterDocument.querySelector(CANONICAL)?.getAttribute("href"),
			"https://www.jsolly.com/recipes/meals/",
		);
		assert.deepEqual(
			[...afterDocument.scripts].map((script) => script.textContent),
			[...beforeDocument.scripts].map((script) => script.textContent),
		);
		assert.equal(
			afterDocument
				.querySelector('meta[http-equiv="content-security-policy"]')
				?.getAttribute("content"),
			beforeDocument
				.querySelector('meta[http-equiv="content-security-policy"]')
				?.getAttribute("content"),
		);
		assert.equal(
			afterDocument.querySelector(".recipe-server-browse astro-island"),
			null,
		);
		assert.equal(
			afterDocument.querySelectorAll("astro-island").length,
			beforeDocument.querySelectorAll("astro-island").length - 1,
		);
		const queryInput = afterDocument.querySelector('[name="q"]');
		assert.ok(queryInput instanceof rendered.window.HTMLInputElement);
		// The field holds the hostile query the request sent, as text.
		assert.equal(queryInput.value, query.get("q"));
		assert.equal(
			afterDocument.querySelector("#recipe-browse-form")?.closest("noscript"),
			null,
		);

		const context = await browser.newContext({ serviceWorkers: "block" });
		try {
			const page = await context.newPage();
			const errors: string[] = collectErrors(page, {
				warnings: true,
				ignoreBlockedSw: true,
			});
			await page.goto(
				`${site.origin}/recipes/meals/?${new URLSearchParams({
					browse: "1",
					q: "salmon",
				})}`,
			);
			await waitForHydration(page);
			assert.equal(
				await page
					.getByRole("searchbox", { name: "Search recipes" })
					.inputValue(),
				"salmon",
			);
			assert.equal(
				await page.locator(".recipe-server-browse").isVisible(),
				true,
			);
			assert.deepEqual(errors, []);
		} finally {
			await context.close();
		}
	} finally {
		original.window.close();
		rendered.window.close();
	}
});

it("native browse endpoint rejects traversal routes, POST, and non-HTML Accept, and returns an empty body for HEAD", async () => {
	assert.ok(site);
	const origin = site.origin;
	const checks: Array<[string, RequestInit, number]> = [
		["../secret", {}, 404],
		["/recipes/meals/", { method: "POST" }, 405],
		["/recipes/meals/", { headers: { accept: "text/markdown" } }, 406],
	];
	await Promise.all(
		checks.map(async ([path, options, expectedStatus]) => {
			const response = await fetch(
				`${origin}/api/recipe-browse/?path=${encodeURIComponent(path)}`,
				options,
			);
			assert.equal(response.status, expectedStatus);
		}),
	);

	const head = await fetch(
		`${origin}/api/recipe-browse/?path=${encodeURIComponent("/recipes/meals/")}`,
		{ method: "HEAD" },
	);
	assert.equal(head.status, 200);
	assert.equal(await head.text(), "");
});
