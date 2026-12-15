// Old blogthedata.com recipe links used fragments of one page; the recipe
// library sends each to its own page or to its retirement notice.
import assert from "node:assert/strict";
import { collectErrors } from "../helpers/browser.ts";
import { DESKTOP, it } from "../helpers/fixtures.ts";
import {
	loadCanonicalRecipes,
	waitForLibraryReady,
} from "../recipes/recipes.helpers.ts";
import { collectLegacyRedirectResult } from "./redirects.helpers.ts";

const LANDING = "/recipes/";

it("A visitor following an old /recipes/#<meal-id> link lands on the meal and returns to meals after reload", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const meal = recipes.find(
		(recipe) => recipe.type === "meal" && recipe.familyOptions.length > 0,
	);
	assert.ok(meal, "a meal with optional sides exists");
	assert.deepEqual(
		await collectLegacyRedirectResult(browser, site.origin, meal, LANDING),
		{
			heading: meal.title,
			historyDelta: 1,
			backHref: "/recipes/meals/",
			returnedPathname: "/recipes/meals/",
			errors: [],
		},
	);
});

it("A visitor following an old /recipes/#<smoothie-id> link lands on the smoothie and returns to smoothies after reload", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const smoothie = recipes.find((recipe) => recipe.type === "smoothie");
	assert.ok(smoothie, "a smoothie exists");
	assert.deepEqual(
		await collectLegacyRedirectResult(browser, site.origin, smoothie, LANDING),
		{
			heading: smoothie.title,
			historyDelta: 1,
			backHref: "/recipes/smoothies/",
			returnedPathname: "/recipes/smoothies/",
			errors: [],
		},
	);
});

it("A visitor following an old /recipes/meals/#<smoothie-id> link lands on the smoothie and returns to smoothies", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const smoothie = recipes.find((recipe) => recipe.type === "smoothie");
	assert.ok(smoothie, "a smoothie exists");
	assert.deepEqual(
		await collectLegacyRedirectResult(
			browser,
			site.origin,
			smoothie,
			"/recipes/meals/",
		),
		{
			heading: smoothie.title,
			historyDelta: 1,
			backHref: "/recipes/smoothies/",
			returnedPathname: "/recipes/smoothies/",
			errors: [],
		},
	);
});

it("A visitor following an old link to a retired recipe sees its retirement notice", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP,
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	try {
		await page.goto(`${site.origin}/about/`);
		const entriesBefore = await page.evaluate(() => history.length);

		await page.goto(`${site.origin}${LANDING}#carrot-cake`, {
			waitUntil: "commit",
		});
		await page.waitForURL(`${site.origin}/recipes/carrot-cake/`);
		assert.equal(
			await page.getByRole("heading", { level: 1 }).textContent(),
			"Carrot cake",
		);
		assert.equal(await page.evaluate(() => history.length), entriesBefore + 1);
		assert.ok(
			await page
				.getByText("no longer in the keto collection", { exact: false })
				.isVisible(),
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});

it("A visitor following an old /recipes/#meal-results link stays on the landing page, scrolled to the results", async ({
	site,
	browser,
}) => {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP,
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	try {
		await page.goto(`${site.origin}${LANDING}#meal-results`);
		await waitForLibraryReady(page);
		const position = await page.evaluate(() => {
			const target = document.querySelector(":target");
			const { top } = target?.getBoundingClientRect() ?? { top: -1 };
			return {
				target: target?.id,
				inView: top >= 0 && top < window.innerHeight,
				path: location.pathname,
			};
		});
		assert.deepEqual(position, {
			target: "meal-results",
			inView: true,
			path: LANDING,
		});
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
