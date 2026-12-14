import assert from "node:assert/strict";
import { collectErrors } from "../browser.helpers.ts";
import { loadCanonicalRecipes } from "../canonical-recipes.helpers.ts";
import {
	COLLECTIONS,
	FAMILY_SIDE_LABEL,
	openLibraryPage,
	SERVINGS_LABEL,
	waitForLibraryReady,
	waitForRecipeReady,
} from "../recipes-browser.helpers.ts";
import { DESKTOP, it, PHONE } from "../suite.helpers.ts";

const LANDING = "/recipes/";

it("explicit shared-link defaults override prior saved recipe preferences across reload", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const meal = recipes.find(
		(recipe) => recipe.type === "meal" && recipe.familyOptions.length > 0,
	);
	const firstSide = meal?.familyOptions[0];
	assert.ok(meal && firstSide);
	const sideId = firstSide.id;

	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP,
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	try {
		// Establish prior preferences through real user controls.
		await page.goto(`${site.origin}/recipes/${meal.id}/`);
		await waitForRecipeReady(page);
		await page
			.getByRole("combobox", { name: SERVINGS_LABEL })
			.selectOption("6");
		await page
			.getByRole("combobox", { name: FAMILY_SIDE_LABEL })
			.selectOption(sideId);
		await page
			.getByRole("combobox", { name: "People having this side", exact: true })
			.selectOption("2");

		// Open a legacy shared link carrying explicit default overrides.
		await page.goto(
			`${site.origin}${LANDING}?servings=4&units=us&starch=&sideDiners=0#${meal.id}`,
			{ waitUntil: "commit" },
		);
		await page.waitForURL((url) => url.pathname === `/recipes/${meal.id}/`);
		await waitForRecipeReady(page);

		const redirected = new URL(page.url()).searchParams;
		await page.reload();
		await waitForRecipeReady(page);

		assert.deepEqual(
			{
				servings: redirected.get("servings"),
				units: redirected.get("units"),
				explicitSide: redirected.has("starch"),
				side: redirected.get("starch"),
				shownSide: await page
					.getByRole("combobox", { name: FAMILY_SIDE_LABEL })
					.inputValue(),
				shownServings: await page
					.getByRole("combobox", { name: SERVINGS_LABEL })
					.inputValue(),
				sideDinerControls: await page
					.getByRole("combobox", {
						name: "People having this side",
						exact: true,
					})
					.count(),
				errors,
			},
			{
				servings: "4",
				units: "us",
				explicitSide: true,
				side: "",
				shownSide: "",
				shownServings: "4",
				sideDinerControls: 0,
				errors: [],
			},
		);
	} finally {
		await context.close();
	}
});

it("Back to a library left before any browsing restores its first page, place and focus", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const firstPage = recipes
		.filter((recipe) => recipe.type === "meal")
		.slice(0, 6)
		.map(({ id }) => id);
	// On a phone the next batch's trigger stays far below the second card, so
	// the reader leaves the very cards the server rendered.
	const session = await openLibraryPage(
		browser,
		site.origin,
		`${LANDING}${COLLECTIONS.meal}/`,
		{ viewport: PHONE },
	);
	const { page, errors } = session;
	const titles = page.locator(".recipe-card a.title-button");
	const shownIds = () =>
		titles.evaluateAll((links) =>
			links.map((link) => link.getAttribute("data-recipe-id")),
		);
	try {
		assert.deepEqual(await shownIds(), firstPage);
		const opened = titles.nth(1);
		await opened.scrollIntoViewIfNeeded();
		const left = await page.evaluate(() => Math.round(window.scrollY));
		assert.ok(left > 0, "the reader scrolled down to the card");
		await opened.click();
		await page.waitForURL(`${site.origin}/recipes/${firstPage[1]}/`);
		await page.goBack();
		await page.waitForURL(`${site.origin}/recipes/${COLLECTIONS.meal}/`);
		// The library restores the reader's place as it finishes starting.
		await waitForLibraryReady(page);
		assert.deepEqual(
			{
				shown: await shownIds(),
				focused: await page.evaluate(() =>
					document.activeElement?.getAttribute("data-recipe-id"),
				),
				scrollY: await page.evaluate(() => Math.round(window.scrollY)),
				errors,
			},
			{ shown: firstPage, focused: firstPage[1], scrollY: left, errors: [] },
		);
	} finally {
		await session.close();
	}
});
