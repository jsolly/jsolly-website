import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import type { Locator } from "playwright";
import { describe } from "vitest";
import { collectErrors, waitForHydration } from "../helpers/browser.ts";
import { DESKTOP, it, PHONE } from "../helpers/fixtures.ts";
import {
	afterTwoFrames,
	allPaginatedCardIds,
	type CanonicalRecipe,
	focusReaches,
	focusWithin,
	followLibraryLink,
	hasFocus,
	LEARN_MORE_LABEL,
	loadCanonicalRecipes,
	matchCount,
	matchingCardIds,
	openLibraryPage,
	SERVINGS_LABEL,
	SHUFFLE_SEED_FIELD,
	sortStrings,
	visibleCardIds,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes.helpers.ts";

const LANDING = "/recipes/";
const PROTEINS = /^Proteins:/u;
const KETO_LANDING_HEADING = /^Keto meals & smoothies/u;
const CARBS = /^Carbs:/u;
const INGREDIENTS = /^Ingredients:/u;
const EIGHT_SERVINGS = /8\s+servings/u;
// Runs the page's timers past the help popover's 120ms hover close delay.
const HELP_CLOSE_DELAY_MS = 400;
// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
const NATIVE_CHECKBOX = "input[type=checkbox]:visible";
// biome-ignore lint/security/noSecrets: HTML canonical selector
const CANONICAL = 'link[rel="canonical"]';
const NO_MATCHES = /No recipes match/u;

it("A visitor sees per-serving macros on cards as servings change, and can page through collections without JavaScript", {
	timeout: 60_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const smoothieCount = recipes.filter(
		(recipe) => recipe.type === "smoothie",
	).length;

	const plain = await browser.newContext({
		serviceWorkers: "block",
		javaScriptEnabled: false,
		viewport: DESKTOP,
		reducedMotion: "reduce",
	});
	const live = await openLibraryPage(browser, site.origin, LANDING, {
		warnings: true,
	});
	try {
		// No-JS landing shows six static summary cards with no recipe open.
		const staticPage = await plain.newPage();
		await staticPage.goto(`${site.origin}${LANDING}`);
		assert.equal(await staticPage.locator(".recipe-card").count(), 6);
		assert.equal(
			await staticPage.getByRole("navigation", { name: "Breadcrumb" }).count(),
			0,
		);
		assert.equal(await staticPage.locator(".recipe-detail").count(), 0);

		// Hydrated landing keeps card nutrition per-serving across serving picks.
		const cardFacts = () =>
			live.page.locator(".recipe-card .card-numbers").allTextContents();
		const initialFacts = await cardFacts();
		for (const count of ["2", "6", "8", "4"]) {
			// biome-ignore lint/performance/noAwaitInLoops: verify successive serving picks on the same page.
			await live.page
				.getByRole("combobox", { name: SERVINGS_LABEL })
				.selectOption(count);
			assert.deepEqual(
				await cardFacts(),
				initialFacts,
				`card facts stay per serving at ${count} servings`,
			);
		}
		assert.equal(
			await live.page
				.getByText("Net carbs per serving", { exact: true })
				.count(),
			await live.page.locator(".recipe-card").count(),
		);
		assert.equal(
			await live.page.locator(".time-number").filter({ hasText: "+" }).count(),
			0,
		);
		assert.equal(
			await live.page
				.getByText("Prep time (publisher)", { exact: true })
				.count(),
			0,
		);

		// Opening a recipe carries the chosen servings into its URL and detail facts.
		await live.page
			.getByRole("combobox", { name: SERVINGS_LABEL })
			.selectOption("8");
		await live.page
			.locator(".recipe-card")
			.filter({ hasText: "Lemon salmon and asparagus" })
			.getByRole("link", {
				name: "Open recipe: Lemon salmon and asparagus",
				exact: true,
			})
			.click();
		await live.page.waitForURL(
			(url) => url.pathname === "/recipes/lemon-salmon-and-asparagus/",
		);
		await waitForRecipeReady(live.page);
		assert.equal(new URL(live.page.url()).searchParams.get("servings"), "8");
		assert.match(
			(await live.page.locator(".detail-facts").textContent()) ?? "",
			EIGHT_SERVINGS,
		);

		// No-JS collection navigation between meals, smoothies, and recipe pages.
		await staticPage.goto(`${site.origin}/recipes/meals/`);
		assert.equal(await staticPage.locator(".recipe-card").count(), 6);
		assert.equal(await staticPage.locator(".recipe-detail").count(), 0);
		const hiddenServings = staticPage.getByRole("combobox", {
			name: SERVINGS_LABEL,
			includeHidden: true,
		});
		assert.equal(await hiddenServings.count(), 1);
		assert.equal(await hiddenServings.isVisible(), false);
		const hiddenPrintAll = staticPage.getByRole("button", {
			name: "Print all meals",
			exact: true,
			includeHidden: true,
		});
		assert.equal(await hiddenPrintAll.count(), 1);
		assert.equal(await hiddenPrintAll.isVisible(), false);
		const next = staticPage
			.getByRole("navigation", { name: "Recipe pages" })
			.getByRole("link", { name: "Next recipes" });
		assert.equal(await next.isVisible(), true);
		assert.equal(
			await next.getAttribute("href"),
			// biome-ignore lint/security/noSecrets: public collection pagination URL, not a credential.
			"/recipes/meals/?browse=1&page=2",
		);
		assert.equal(
			await staticPage
				.getByRole("navigation", { name: "Primary navigation" })
				.getByRole("link", { name: "Blog by John Solly", exact: true })
				.isVisible(),
			true,
		);
		await Promise.all([
			staticPage.waitForURL("**/recipes/smoothies/"),
			staticPage.getByRole("link", { name: "Smoothies", exact: true }).click(),
		]);
		assert.equal(
			await staticPage.locator(".recipe-card").count(),
			smoothieCount,
		);
		await Promise.all([
			staticPage.waitForURL("**/recipes/avocado-lime-smoothie/**"),
			staticPage
				.getByRole("link", { name: "Avocado-lime smoothie", exact: true })
				.click(),
		]);
		assert.equal(await staticPage.locator(".recipe-detail").count(), 1);
		const firstCheck = staticPage.locator(NATIVE_CHECKBOX).first();
		await firstCheck.check();
		assert.equal(await firstCheck.isChecked(), true);
		await staticPage.locator(".nutrient-disclosure summary").click();
		await staticPage.locator(".recipe-body .daily-values:visible").waitFor();
		await Promise.all([
			staticPage.waitForURL("**/recipes/smoothies/"),
			staticPage
				.getByRole("link", { name: "← Back to smoothies", exact: true })
				.click(),
		]);
		assert.equal(
			await staticPage.locator(".recipe-card").count(),
			smoothieCount,
		);
		assert.deepEqual(live.errors, []);
	} finally {
		await live.close();
		await plain.close();
	}
});

it("A visitor can filter meals and smoothies, including by their appliances, sees when nothing matches, loads more by scrolling, and keeps filters after reload", {
	timeout: 120_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const meals = recipes.filter((recipe) => recipe.type === "meal");
	const smoothieCount = recipes.filter(
		(recipe) => recipe.type === "smoothie",
	).length;

	const session = await openLibraryPage(browser, site.origin, LANDING, {
		viewport: { width: 1280, height: 984 },
	});
	const { page, errors } = session;
	const checkbox = (name: string) =>
		page.getByRole("checkbox", { name, exact: true });

	const assertMatches = async (expected: readonly CanonicalRecipe[]) => {
		const shown = await matchingCardIds(page, expected.length);
		assert.ok(shown.length >= Math.min(6, expected.length));
		assert.ok(shown.length <= expected.length);
		assert.deepEqual(
			shown,
			sortStrings(expected.slice(0, shown.length).map((recipe) => recipe.id)),
		);
	};

	try {
		assert.equal(
			await page.getByRole("heading", { name: KETO_LANDING_HEADING }).count(),
			1,
		);
		assert.deepEqual(
			await Promise.all(
				["Keto", "Not keto", "Keto Friendly"].map((name) =>
					checkbox(name).count(),
				),
			),
			[0, 0, 0],
		);

		for (const vegetarian of [true, false]) {
			// biome-ignore lint/performance/noAwaitInLoops: verify each filter toggle sequentially.
			await checkbox("Vegetarian").setChecked(vegetarian);
			await assertMatches(
				meals.filter((recipe) => !vegetarian || recipe.vegetarian === true),
			);
		}

		// Protein filter + scroll-driven load-more pagination.
		await page.getByRole("button", { name: PROTEINS }).click();
		await checkbox("Chicken").check();
		await page.keyboard.press("Escape");
		const chickenMeals = meals.filter(
			(recipe) => recipe.proteinType === "chicken",
		);
		await assertMatches(chickenMeals);
		const expectedFirstTwelve = chickenMeals.slice(0, 12).map(({ id }) => id);
		assert.equal(expectedFirstTwelve.length, 12);
		assert.notDeepEqual(
			expectedFirstTwelve,
			meals.slice(0, 12).map(({ id }) => id),
		);
		await page
			.getByRole("button", { name: "Load more recipes", exact: true })
			.scrollIntoViewIfNeeded();
		await page.waitForFunction(
			() => document.querySelectorAll(".recipe-card").length >= 12,
		);
		assert.deepEqual(
			(await visibleCardIds(page)).slice(0, 12),
			expectedFirstTwelve,
		);
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.getByRole("button", { name: PROTEINS }).click();
		await checkbox("Chicken").uncheck();
		await page.keyboard.press("Escape");
		await assertMatches(meals);

		// Vegetarian filter survives reload.
		await checkbox("Vegetarian").check();
		await page.reload();
		await waitForLibraryReady(page);
		assert.equal(await checkbox("Vegetarian").isChecked(), true);
		await checkbox("Vegetarian").uncheck();

		// Appliance inventory toggles recipes needing two air fryers.
		await checkbox("Air fryers").uncheck();
		await assertMatches(
			meals.filter(
				(recipe) => !recipe.appliancesNeeded.includes("Two air fryers"),
			),
		);
		await checkbox("Air fryers").check();
		await assertMatches(meals);
		assert.equal(
			await page
				.getByRole("combobox", { name: "Air fryers count", exact: true })
				.inputValue(),
			"2",
		);

		// Multi-select proteins + carbs + empty appliance inventory -> zero matches, persisted on reload.
		await page.getByRole("button", { name: PROTEINS }).click();
		await checkbox("Fish").check();
		await checkbox("Turkey").check();
		await page.keyboard.press("Escape");
		await page
			.getByRole("dialog", { name: "Proteins choices", exact: true })
			.waitFor({ state: "detached" });
		assert.equal(await checkbox("Vegetarian").isDisabled(), true);

		await page.getByRole("button", { name: CARBS }).click();
		await page
			.getByRole("dialog", { name: "Carbs choices", exact: true })
			.waitFor({ state: "visible" });
		assert.equal(
			await page.getByRole("button", { name: "Clear selections" }).count(),
			0,
		);
		assert.equal(await checkbox("No starch").count(), 0);
		await checkbox("Bread").check();
		await page.keyboard.press("Escape");

		const applianceNames = [
			"Pressure cookers",
			"Air fryers",
			"Oven",
			"Microwave",
			"Blender",
			"Pans",
			"Stovetop",
			"Grill",
			"Slow cooker",
			"Waffle iron",
		];
		for (const name of applianceNames) {
			// biome-ignore lint/performance/noAwaitInLoops: each toggle updates appliance controls.
			await checkbox(name).uncheck();
		}
		assert.equal(await matchCount(page), 0);
		assert.match(
			(await page.locator(".no-results").textContent()) ?? "",
			/No recipes match/u,
		);
		await page.getByRole("button", { name: PROTEINS }).click();
		assert.equal(await checkbox("Fish").isDisabled(), false);
		await page.keyboard.press("Escape");

		// Reload preserves zero-match state, selected filters (chips), and unchecked appliances.
		await page.reload();
		await waitForLibraryReady(page);
		assert.equal(await matchCount(page), 0);
		const activeList = page.getByRole("list", {
			name: "Active filters and search",
		});
		const chipVisibility = await Promise.all(
			["Fish", "Turkey", "Bread"].map((label) =>
				activeList
					.getByRole("button", { name: `Remove filter: ${label}`, exact: true })
					.isVisible(),
			),
		);
		assert.deepEqual(chipVisibility, [true, true, true]);
		assert.equal(await checkbox("Oven").isChecked(), false);
		assert.equal(await checkbox("Blender").isChecked(), false);

		await checkbox("Oven").check();
		await checkbox("Microwave").check();
		await checkbox("Blender").check();

		// Smoothies collection hides meal-only filters and persists ingredient filter across reload.
		await followLibraryLink(
			page,
			page.getByRole("link", { name: "Smoothies", exact: true }),
			"**/recipes/smoothies/",
		);
		assert.equal(await matchCount(page), smoothieCount);
		assert.equal(await page.getByRole("button", { name: PROTEINS }).count(), 0);
		assert.equal(await page.getByRole("button", { name: CARBS }).count(), 0);
		assert.equal(
			await page
				.getByRole("checkbox", { name: "Vegetarian", includeHidden: true })
				.count(),
			0,
		);
		assert.equal(await page.locator(".inventory-options label").count(), 1);

		await page.getByRole("button", { name: INGREDIENTS }).click();
		await checkbox("Hulled hemp hearts").check();
		await page.keyboard.press("Escape");
		assert.equal(await matchCount(page), 1);

		await page.reload();
		await waitForLibraryReady(page);
		assert.equal(await matchCount(page), 1);
		assert.equal(
			await page
				.getByRole("list", { name: "Active filters and search" })
				.getByRole("button", {
					name: "Remove filter: Hulled hemp hearts",
					exact: true,
				})
				.isVisible(),
			true,
		);

		await page.getByRole("button", { name: INGREDIENTS }).click();
		await page
			.getByRole("button", { name: "Clear selections", exact: true })
			.click();
		await page.keyboard.press("Escape");
		assert.equal(await matchCount(page), smoothieCount);

		// Open smoothie page, exercise notation modal, and navigate Back / Forward.
		const avocado = page.getByRole("link", {
			name: "Avocado-lime smoothie",
			exact: true,
		});
		await avocado.scrollIntoViewIfNeeded();
		await page.waitForFunction(() => {
			const image = document
				.querySelector('[data-recipe-id="avocado-lime-smoothie"]')
				?.closest(".recipe-card")
				?.querySelector("img");
			return Boolean(image?.complete && image.naturalWidth > 0);
		});
		await avocado.click();
		await page.waitForURL(`${site.origin}/recipes/avocado-lime-smoothie/`);
		await waitForRecipeReady(page);
		await page
			.getByRole("button", { name: LEARN_MORE_LABEL, exact: true })
			.click();
		await page.locator(".method-dialog").waitFor();
		await page.keyboard.press("Escape");
		await page.locator(".method-dialog").waitFor({ state: "detached" });
		assert.equal(await page.locator(".recipe-detail").isVisible(), true);

		const smoothiesUrl = (url: URL) => url.pathname === "/recipes/smoothies/";
		await page
			.getByRole("link", { name: "← Back to smoothies", exact: true })
			.click();
		await page.waitForURL(smoothiesUrl);
		await waitForLibraryReady(page);
		assert.equal(await matchCount(page), smoothieCount);
		await page.goForward();
		await page.waitForURL(`${site.origin}/recipes/avocado-lime-smoothie/`);
		await waitForRecipeReady(page);
		await page.goBack();
		await page.waitForURL(smoothiesUrl);
		await waitForLibraryReady(page);
		assert.deepEqual(errors, []);
	} finally {
		await session.close();
	}
});

it("A visitor can search, remove filter chips, shuffle, and go Back to earlier results", {
	timeout: 60_000,
}, async ({ site, browser }) => {
	const { recipes } = await loadCanonicalRecipes();
	const meals = recipes.filter((recipe) => recipe.type === "meal");
	const session = await openLibraryPage(
		browser,
		site.origin,
		"/recipes/meals/",
	);
	const { page, errors } = session;

	try {
		const searchbox = page.getByRole("searchbox", { name: "Search recipes" });
		await searchbox.fill("salmon");
		await page
			.getByRole("status")
			.filter({ hasText: /recipes found/u })
			.waitFor();
		const salmonCount = await matchCount(page);
		assert.ok(salmonCount > 0 && salmonCount < meals.length);

		const activeList = page.getByRole("list", {
			name: "Active filters and search",
		});
		const searchChip = activeList.getByRole("button", {
			name: /^Remove search:/u,
		});
		assert.equal(await searchChip.isVisible(), true);

		// Add a protein filter alongside the search query.
		await page.getByRole("button", { name: PROTEINS }).click();
		await page.getByRole("checkbox", { name: "Fish", exact: true }).check();
		await page.keyboard.press("Escape");
		const fishChip = activeList.getByRole("button", {
			name: "Remove filter: Fish",
			exact: true,
		});
		assert.equal(await fishChip.isVisible(), true);
		const fishSalmonCount = await matchCount(page);
		assert.ok(fishSalmonCount > 0 && fishSalmonCount <= salmonCount);

		// Removing the Fish chip keeps the search active and restores search-only matches.
		await fishChip.click();
		assert.equal(await fishChip.count(), 0);
		assert.equal(await searchChip.isVisible(), true);
		assert.equal(await matchCount(page), salmonCount);

		// Clear all resets both chips and search input, restoring all meals.
		await page.getByRole("button", { name: "Clear all", exact: true }).click();
		assert.equal(await activeList.count(), 0);
		assert.equal(await searchbox.inputValue(), "");
		assert.equal(await matchCount(page), meals.length);

		// Shuffle changes visible order and Back from a recipe restores that shuffled order.
		const beforeShuffle = await visibleCardIds(page);
		let afterShuffle = beforeShuffle;
		for (let attempt = 0; attempt < 3; attempt += 1) {
			// biome-ignore lint/performance/noAwaitInLoops: repeat shuffle until order visibly changes.
			await page.getByRole("button", { name: "Shuffle meals" }).click();
			await waitForLibraryReady(page);
			afterShuffle = await visibleCardIds(page);
			if (afterShuffle.join(",") !== beforeShuffle.join(",")) break;
		}
		assert.notDeepEqual(
			afterShuffle,
			beforeShuffle,
			"shuffle changes the visible card order",
		);

		const firstShuffledId = afterShuffle[0];
		assert.ok(firstShuffledId);
		await page.locator(".recipe-card a.title-button").first().click();
		await page.waitForURL(`${site.origin}/recipes/${firstShuffledId}/`);
		await waitForRecipeReady(page);

		await page
			.getByRole("link", { name: "← Back to meals", exact: true })
			.click();
		await page.waitForURL((url) => url.pathname === "/recipes/meals/");
		await waitForLibraryReady(page);
		assert.deepEqual(
			await visibleCardIds(page),
			afterShuffle,
			"Back restores the shuffled order on the collection page",
		);
		assert.deepEqual(errors, []);
	} finally {
		await session.close();
	}
});

it("A visitor's browser loads a card's photo only as they scroll near it", {
	timeout: 30_000,
}, async ({ site, browser }) => {
	// Every recipe has a photo, so each of the six server-rendered cards shows one.
	const { recipes } = await loadCanonicalRecipes();
	const firstPage = recipes
		.filter((recipe) => recipe.type === "meal")
		.slice(0, 6);
	const session = await openLibraryPage(
		browser,
		site.origin,
		`${LANDING}meals/`,
		{ viewport: PHONE },
	);
	const { page, errors } = session;
	const photos = page.locator(".recipe-card .card-photo > img");
	const loaded = (index: number) =>
		page.waitForFunction((at) => {
			const image = [
				...document.querySelectorAll(".recipe-card .card-photo > img"),
			].at(at);
			return (
				image instanceof HTMLImageElement &&
				image.complete &&
				image.naturalWidth > 0
			);
		}, index);
	const requested = (photo: Locator) =>
		photo.evaluate((image: HTMLImageElement) => ({
			src: image.getAttribute("src"),
			current: image.currentSrc,
		}));
	const unrequested = { src: null, current: "" };
	try {
		assert.equal(await photos.count(), firstPage.length);
		// On a phone the library's controls push even the first card below the fold.
		const first = photos.first();
		const firstBox = await first.boundingBox();
		assert.ok(firstBox && firstBox.y > PHONE.height);
		for (const photo of await photos.all()) {
			// biome-ignore lint/performance/noAwaitInLoops: one photo at a time keeps the failure named.
			assert.deepEqual(await requested(photo), unrequested);
		}

		await first.scrollIntoViewIfNeeded();
		await loaded(0);
		const last = photos.last();
		const lastBox = await last.boundingBox();
		assert.ok(
			lastBox && lastBox.y > 2 * PHONE.height,
			"the last card is still more than two screens down",
		);
		assert.deepEqual(await requested(last), unrequested);

		await last.scrollIntoViewIfNeeded();
		await loaded(firstPage.length - 1);
		assert.deepEqual(errors, []);
	} finally {
		await session.close();
	}
});

// AGENTS.md's popover focus rules for the filter choices and the nutrition
// help, which ride on bits-ui's Popover: re-run these on any bits-ui bump.
describe("A visitor using the filters and nutrition help", () => {
	it("A keyboard user can pick a protein, close the list with Escape, and tab on past it", async ({
		site,
		browser,
	}) => {
		const session = await openLibraryPage(
			browser,
			site.origin,
			"/recipes/meals/",
		);
		const { page, errors } = session;
		try {
			const trigger = page.getByRole("button", { name: PROTEINS });
			const panel = page.getByRole("dialog", { name: "Proteins choices" });
			const first = panel.getByRole("checkbox").first();
			const summary = await trigger.textContent();

			await trigger.focus();
			await page.keyboard.press("Enter");
			await panel.waitFor();
			await focusReaches(first);
			await page.keyboard.press("Space");
			assert.equal(await first.getAttribute("aria-checked"), "true");
			assert.notEqual(await trigger.textContent(), summary);

			await page.keyboard.press("Escape");
			await panel.waitFor({ state: "detached" });
			assert.equal(await hasFocus(trigger), true);

			await page.keyboard.press("Enter");
			await panel.waitFor();
			// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
			await panel.locator("button:not([disabled])").last().focus();
			await page.keyboard.press("Tab");
			await afterTwoFrames(page);
			assert.equal(await focusWithin(page, ".multi-options"), false);
			assert.deepEqual(errors, []);
		} finally {
			await session.close();
		}
	});

	it("A mouse user with the protein list open can pick a servings count straight away", async ({
		site,
		browser,
	}) => {
		const session = await openLibraryPage(
			browser,
			site.origin,
			"/recipes/meals/",
		);
		const { page, errors } = session;
		try {
			await page.getByRole("button", { name: PROTEINS }).click();
			const panel = page.getByRole("dialog", { name: "Proteins choices" });
			await panel.waitFor();
			const servings = page.getByRole("combobox", { name: SERVINGS_LABEL });
			await servings.click();
			await panel.waitFor({ state: "detached" });
			assert.equal(await hasFocus(servings), true);
			assert.deepEqual(errors, []);
		} finally {
			await session.close();
		}
	});

	it("A keyboard user can open the nutrition help, read it, and return to the button with Escape", async ({
		site,
		browser,
	}) => {
		const session = await openLibraryPage(
			browser,
			site.origin,
			"/recipes/meals/",
		);
		const { page, errors } = session;
		try {
			const help = page.getByRole("button", {
				name: "About nutrition filters",
				exact: true,
			});
			const popover = page.locator(".nutrition-help");
			await help.focus();
			await page.keyboard.press("Enter");
			await popover.waitFor();
			assert.equal(
				await help.getAttribute("aria-describedby"),
				await popover.getAttribute("id"),
			);
			await page.keyboard.press("Escape");
			await popover.waitFor({ state: "detached" });
			assert.equal(await hasFocus(help), true);
			assert.deepEqual(errors, []);
		} finally {
			await session.close();
		}
	});

	it("A mouse user can hover the nutrition help to read it, and a click keeps it open after the pointer leaves", async ({
		site,
		browser,
	}) => {
		const session = await openLibraryPage(
			browser,
			site.origin,
			"/recipes/meals/",
			{
				installClock: true,
			},
		);
		const { page, errors } = session;
		try {
			const help = page.getByRole("button", {
				name: "About nutrition filters",
				exact: true,
			});
			const popover = page.locator(".nutrition-help");
			const heading = page.getByRole("heading", { name: "Meals", exact: true });

			await help.hover();
			await popover.waitFor();
			await heading.hover();
			await popover.waitFor({ state: "detached" });

			await help.hover();
			await popover.waitFor();
			await help.click();
			await heading.hover();
			await page.clock.runFor(HELP_CLOSE_DELAY_MS);
			assert.equal(await popover.isVisible(), true);
			assert.deepEqual(errors, []);
		} finally {
			await session.close();
		}
	});
});

it("A visitor without JavaScript can filter, search, shuffle, reset and page through the library", async ({
	site,
	browser,
}) => {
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
		viewport: DESKTOP,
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

it("A visitor without JavaScript gets search results that keep their query and stay out of caches and search indexes", async ({
	site,
	browser,
}) => {
	const original = new JSDOM(
		await readFile("dist/recipes/meals/index.html", "utf8"),
	);
	const query = new URLSearchParams({
		browse: "1",
		q: "salmon",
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
