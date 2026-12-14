// Old blogthedata.com recipe links used fragments of one page; the recipe
// library sends each to its own page or to its retirement notice.
import assert from "node:assert/strict";
import { collectErrors } from "../browser.helpers.ts";
import { loadCanonicalRecipes } from "../canonical-recipes.helpers.ts";
import { waitForLibraryReady } from "../recipes-browser.helpers.ts";
import { DESKTOP, it } from "../suite.helpers.ts";
import { collectLegacyRedirectResult } from "./legacy-fragment-redirect.helpers.ts";

const LANDING = "/recipes/";

it("legacy /recipes/#<meal-id> replaces history and returns to meals after reload", {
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

it("legacy /recipes/#<smoothie-id> replaces history and returns to smoothies after reload", {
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

it("cross-collection /recipes/meals/#<smoothie-id> redirects to the smoothie and returns to smoothies", {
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

it("retired fragment /recipes/#carrot-cake redirects to its retirement notice", {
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

it("/recipes/#meal-results stays on the landing page and scrolls the results into view", async ({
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
