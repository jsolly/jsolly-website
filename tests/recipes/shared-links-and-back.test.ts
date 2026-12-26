import assert from "node:assert/strict";
import { collectErrors } from "../helpers/browser.ts";
import { DESKTOP, it, PHONE } from "../helpers/fixtures.ts";
import {
	COLLECTIONS,
	FAMILY_SIDE_LABEL,
	matchCount,
	onlyFish,
	openLibraryPage,
	recipes,
	SERVINGS_LABEL,
	showFromMemory,
	visibleCardIds,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes.helpers.ts";

const LANDING = "/recipes/";

it("A visitor opening a shared recipe link sees the sender's settings instead of their own saved ones, even after reload", async ({
	site,
	browser,
}) => {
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
	try {
		const page = await context.newPage();
		const errors: string[] = collectErrors(page);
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

it("A visitor who leaves the library and comes Back returns to its first page, place and focus", async ({
	site,
	browser,
}) => {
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
	try {
		assert.deepEqual(await visibleCardIds(page), firstPage);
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
				shown: await visibleCardIds(page),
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

// The visitor changes the filters on one library page, then returns to another
// one they had already opened.
for (const kept of [false, true]) {
	it(`A visitor who changes a filter on another page and comes back to ${kept ? "a meals page their browser kept in memory" : "Meals"} sees only the meals that match it`, async ({
		site,
		browser,
	}) => {
		const fish = recipes.filter(
			(recipe) => recipe.type === "meal" && recipe.proteinType === "fish",
		);
		const session = await openLibraryPage(
			browser,
			site.origin,
			`${LANDING}${COLLECTIONS.meal}/`,
		);
		const { context, page, errors } = session;
		try {
			assert.ok((await matchCount(page)) > fish.length);
			if (kept) {
				// Playwright turns the browser's back/forward cache off, so the
				// events it sends a page it keeps and shows again stand in for it.
				await showFromMemory(page, async () => {
					const other = await context.newPage();
					await other.goto(`${site.origin}${LANDING}`);
					await waitForLibraryReady(other);
					await onlyFish(other);
					await other.close();
				});
			} else {
				await page.goto(`${site.origin}${LANDING}`);
				await waitForLibraryReady(page);
				await onlyFish(page);
				await page.goBack();
				await page.waitForURL(`${site.origin}/recipes/${COLLECTIONS.meal}/`);
			}
			await page
				.getByRole("button", { name: "Remove filter: Fish", exact: true })
				.waitFor();
			assert.equal(await matchCount(page), fish.length);
			const ids = fish.map(({ id }) => id);
			assert.deepEqual(
				(await visibleCardIds(page)).filter((id) => !ids.includes(id)),
				[],
			);
			assert.deepEqual(errors, []);
		} finally {
			await session.close();
		}
	});
}
