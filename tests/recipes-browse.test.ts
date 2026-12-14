import assert from "node:assert/strict";
import type { Browser, Locator, Page, Route } from "playwright";
import { afterAll as after, beforeAll as before, describe, it } from "vitest";
import { launchLoopbackBrowser } from "../monitoring/loopback-browser.ts";
import { collectErrors, serveStatic, waitForHydration } from "./browser.ts";
import {
	DESKTOP_VIEWPORT,
	LEARN_MORE_LABEL,
	MOBILE_VIEWPORT,
	openLibraryPage,
	SERVINGS_LABEL,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes-browser.ts";
import {
	type CanonicalRecipe,
	loadCanonicalRecipes,
	sortStrings,
} from "./support/canonical-recipes.ts";
import type { VercelSite } from "./support/vercel-site.ts";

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

const NO_MATCHES = /^No (?:saved )?recipes match/u;
const SHOWN_OF_TOTAL = /^\d+ of (?<total>\d+) recipes shown$/u;

/**
 * How many recipes match, as the reader reads it once the library settles:
 * none when it says so, the total under "Load more recipes" while more
 * remain, and otherwise the cards on the page.
 */
async function matchCount(page: Page): Promise<number> {
	await waitForLibraryReady(page);
	const results = page.locator("#meal-results");
	const status = (await results.locator(".no-results").textContent()) ?? "";
	if (NO_MATCHES.test(status.trim())) return 0;
	const progress = await results.locator(".load-more p").allTextContents();
	if (progress.length === 0) return (await visibleCardIds(page)).length;
	const { total } = SHOWN_OF_TOTAL.exec(progress.join("").trim())?.groups ?? {
		total: undefined,
	};
	if (total === undefined)
		throw new Error(`Unexpected load-more progress: ${progress.join(" ")}`);
	return Number(total);
}

function visibleCardIds(page: Page): Promise<string[]> {
	return page
		.locator(".recipe-card a.title-button")
		.evaluateAll((links) =>
			links.map((link) => link.getAttribute("data-recipe-id") ?? ""),
		);
}

async function matchingCardIds(
	page: Page,
	expectedTotal: number,
): Promise<string[]> {
	const total = await matchCount(page);
	if (total !== expectedTotal)
		throw new Error(`${total} recipes match, not ${expectedTotal}.`);
	return sortStrings(await visibleCardIds(page));
}

async function followLibraryLink(
	page: Page,
	link: Locator,
	urlPattern: string,
): Promise<void> {
	await Promise.all([page.waitForURL(urlPattern), link.click()]);
	await waitForLibraryReady(page);
}

it("card macros stay per-serving across serving changes and collection pages navigate without JavaScript", {
	timeout: 60_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const smoothieCount = recipes.filter(
		(recipe) => recipe.type === "smoothie",
	).length;

	const plain = await browser.newContext({
		serviceWorkers: "block",
		javaScriptEnabled: false,
		viewport: DESKTOP_VIEWPORT,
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

it("meal and smoothie filters, appliance inventory, zero-match state, scroll load-more, and reload persistence", {
	timeout: 120_000,
}, async () => {
	assert.ok(site && browser);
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

it("interactive search, active filter chips, shuffle, and Back history restoration work together", {
	timeout: 60_000,
}, async () => {
	assert.ok(site && browser);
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

it("a card's photo loads only as the reader nears it", {
	timeout: 30_000,
}, async () => {
	assert.ok(site && browser);
	// Every recipe has a photo, so each of the six server-rendered cards shows one.
	const { recipes } = await loadCanonicalRecipes();
	const firstPage = recipes
		.filter((recipe) => recipe.type === "meal")
		.slice(0, 6);
	const session = await openLibraryPage(
		browser,
		site.origin,
		`${LANDING}meals/`,
		{ viewport: MOBILE_VIEWPORT },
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
		assert.ok(firstBox && firstBox.y > MOBILE_VIEWPORT.height);
		for (const photo of await photos.all()) {
			// biome-ignore lint/performance/noAwaitInLoops: one photo at a time keeps the failure named.
			assert.deepEqual(await requested(photo), unrequested);
		}

		await first.scrollIntoViewIfNeeded();
		await loaded(0);
		const last = photos.last();
		const lastBox = await last.boundingBox();
		assert.ok(
			lastBox && lastBox.y > 2 * MOBILE_VIEWPORT.height,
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

describe("browse download failures, as the reader reads them", () => {
	const LIBRARY =
		/\/recipes\/data\/summaries\/library-(?<release>[a-f0-9]{40})\.json/u;
	const SEARCH =
		/\/recipes\/data\/search\/index-(?<release>[a-f0-9]{40})\.json/u;
	const OTHER_RELEASE = "0".repeat(40);
	const RETRY = "Retry";
	const UPDATE = "Check for update";

	/** How a download request is answered, given the release its URL names. */
	type Answer = (route: Route, release: string) => Promise<void>;

	const json =
		(body: unknown): Answer =>
		(route) =>
			route.fulfill({ status: 200, json: body });

	/**
	 * Opens the meal library with every request for `download` answered by
	 * `answer`, asks for more recipes (or searches for `query`), and returns
	 * the failure the library shows and the actions it offers.
	 */
	async function failureShown(
		download: RegExp,
		answer: Answer,
		query?: string,
	): Promise<{ readonly copy: string; readonly actions: readonly string[] }> {
		if (!(site && browser)) throw new Error("The site and browser start first");
		const context = await browser.newContext({
			serviceWorkers: "block",
			viewport: DESKTOP_VIEWPORT,
			reducedMotion: "reduce",
		});
		try {
			await context.route(download, (route) => {
				const { release = "" } =
					download.exec(route.request().url())?.groups ?? {};
				return answer(route, release);
			});
			const page = await context.newPage();
			await page.goto(`${site.origin}/recipes/meals/`);
			await waitForHydration(page);
			await page.locator("[data-hydrated=true]").waitFor();
			if (query === undefined)
				await page.getByRole("button", { name: "Load more recipes" }).click();
			else
				await page
					.getByRole("searchbox", { name: "Search recipes" })
					.fill(query);
			const results = page.locator("#meal-results");
			const alert = results.getByRole("alert");
			await alert.waitFor();
			const actions = await results
				.getByRole("button", {
					name: new RegExp(`^(?:${RETRY}|${UPDATE})$`, "u"),
				})
				.allTextContents();
			return {
				copy: (await alert.textContent()) ?? "",
				actions,
			};
		} finally {
			await context.close();
		}
	}

	it("asks for an update when the library download belongs to another release", async () => {
		assert.deepEqual(
			await failureShown(
				LIBRARY,
				json({ schemaVersion: 1, release: OTHER_RELEASE, recipes: [] }),
			),
			{
				copy: "A newer recipe library is available. Update and reload to continue.",
				actions: [UPDATE],
			},
		);
	});

	it("asks for an update when the page's release has no library any more", async () => {
		assert.deepEqual(
			await failureShown(LIBRARY, (route) => route.fulfill({ status: 404 })),
			{
				copy: "This recipe library version is no longer available. Update and reload to continue.",
				actions: [UPDATE],
			},
		);
	});

	it("offers a retry when the library download misses fields browsing reads", async () => {
		assert.deepEqual(
			await failureShown(LIBRARY, (route, release) =>
				json({ schemaVersion: 2, release, recipes: [] })(route, release),
			),
			{
				copy: "The recipe library download is incomplete. Try again.",
				actions: [RETRY],
			},
		);
	});

	it("offers a retry when the library download is not JSON", async () => {
		assert.deepEqual(
			await failureShown(LIBRARY, (route) =>
				route.fulfill({
					status: 200,
					contentType: "text/html",
					body: "<!doctype html><title>Not JSON</title>",
				}),
			),
			{
				copy: "The recipe library download is incomplete. Try again.",
				actions: [RETRY],
			},
		);
	});

	it("offers a retry and keeps the shown results when the server fails or the network drops", async () => {
		const unavailable = {
			copy: "Recipes could not be loaded. Your current results are still here.",
			actions: [RETRY],
		};
		assert.deepEqual(
			await failureShown(LIBRARY, (route) => route.fulfill({ status: 503 })),
			unavailable,
		);
		assert.deepEqual(
			await failureShown(LIBRARY, (route) =>
				route.abort("internetdisconnected"),
			),
			unavailable,
		);
	});

	it("names the search download when its indexes are incomplete", async () => {
		assert.deepEqual(
			await failureShown(
				SEARCH,
				(route, release) =>
					json({ schemaVersion: 1, release, indexes: [], searchIndexes: {} })(
						route,
						release,
					),
				"salmon",
			),
			{
				copy: "The recipe search download is incomplete. Try again.",
				actions: [RETRY],
			},
		);
	});
});

describe("popover focus", () => {
	// AGENTS.md's popover focus rules for the nutrition help and the filter
	// choices, which ride on bits-ui's Popover: re-run on any bits-ui bump.
	const ON_HELP = { onHelp: true, inPopover: false, label: undefined };
	const IMMUNE = { onHelp: false, inPopover: false, label: "Immune support" };
	const EXPECTED_HELP = {
		descriptions: {
			closed: null,
			opened: true,
			closedAfterHover: null,
			reopened: true,
		},
		clickedStaysOpen: true,
		movedOnOpen: IMMUNE,
		movedOnOpenClosed: IMMUNE,
		opened: ON_HELP,
		tabbed: {
			onHelp: false,
			inPopover: false,
			label: undefined,
			control: "Proteins: All proteins",
		},
		tabbedClosed: {
			onHelp: false,
			inPopover: false,
			label: undefined,
			control: "Proteins: All proteins",
		},
		onTriggerClosed: ON_HELP,
		clickedInside: { onHelp: false, inPopover: true, label: undefined },
		clickedInsideClosed: ON_HELP,
		hoveredInsideClosed: ON_HELP,
	};

	it("NutritionHelp respects pointer hover, click-pin, and non-trapping keyboard focus", {
		timeout: 60_000,
	}, async () => {
		assert.ok(site && browser);
		const session = await openLibraryPage(
			browser,
			site.origin,
			"/recipes/meals/",
			{ installClock: true },
		);
		const { page, errors } = session;
		try {
			const help = page.getByRole("button", {
				name: "About nutrition filters",
				exact: true,
			});
			const popover = page.locator(".nutrition-help");
			const heading = page.getByRole("heading", { name: "Meals", exact: true });

			const moveToHeading = async () => {
				await heading.scrollIntoViewIfNeeded();
				const target = await heading.boundingBox();
				assert.ok(target);
				await page.mouse.move(
					target.x + target.width / 2,
					target.y + target.height / 2,
					{ steps: 10 },
				);
			};
			const focused = () =>
				page.evaluate(() => ({
					onHelp: Boolean(
						document.activeElement?.classList.contains("nutrition-info"),
					),
					inPopover: Boolean(
						document.activeElement?.closest(".nutrition-help"),
					),
					label: document.activeElement?.closest("label")?.textContent?.trim(),
				}));
			const hasDescription = async () => {
				const id = await help.getAttribute("aria-describedby");
				return Boolean(id && id === (await popover.getAttribute("id")));
			};
			const openFromKeyboard = async () => {
				await help.focus();
				await page.keyboard.press("Enter");
				await popover.waitFor();
			};
			const close = async () => {
				await page.keyboard.press("Escape");
				await popover.waitFor({ state: "detached" });
				return focused();
			};

			const descriptions: {
				closed: string | null;
				opened: boolean;
				closedAfterHover: string | null;
				reopened: boolean;
			} = {
				closed: await help.getAttribute("aria-describedby"),
				opened: false,
				closedAfterHover: null,
				reopened: false,
			};
			await help.hover();
			await popover.waitFor();
			descriptions.opened = await hasDescription();
			await moveToHeading();
			await popover.waitFor({ state: "detached" });
			descriptions.closedAfterHover =
				await help.getAttribute("aria-describedby");

			await help.hover();
			await popover.waitFor();
			await help.click();
			await moveToHeading();
			await page.clock.runFor(HELP_CLOSE_DELAY_MS);
			const clickedStaysOpen = await popover.isVisible();
			await page.keyboard.press("Escape");
			await popover.waitFor({ state: "detached" });

			await page.evaluate(() => {
				const next = [...document.querySelectorAll("label")]
					.find((label) => label.textContent?.trim() === "Immune support")
					?.querySelector("button, input");
				const observer = new MutationObserver(() => {
					if (!document.querySelector(".nutrition-help")) return;
					observer.disconnect();
					if (next instanceof HTMLElement) next.focus();
				});
				observer.observe(document.body, { childList: true, subtree: true });
			});
			await openFromKeyboard();
			descriptions.reopened = await hasDescription();
			const movedOnOpen = await focused();
			const movedOnOpenClosed = await close();

			await openFromKeyboard();
			const opened = await focused();
			await page.keyboard.press("Tab");
			const tabbed = {
				...(await focused()),
				control: await page.evaluate(() =>
					document.activeElement?.getAttribute("aria-label"),
				),
			};
			const tabbedClosed = {
				...(await close()),
				control: await page.evaluate(() =>
					document.activeElement?.getAttribute("aria-label"),
				),
			};
			await openFromKeyboard();
			const onTriggerClosed = await close();
			await openFromKeyboard();
			await popover.locator("p").first().click();
			const clickedInside = await focused();
			const clickedInsideClosed = await close();

			await page
				.getByRole("checkbox", { name: "Iron-rich", exact: true })
				.focus();
			await help.hover();
			await popover.waitFor();
			await popover.locator("p").first().click();
			const hoveredInsideClosed = await close();

			assert.deepEqual(
				{
					descriptions,
					clickedStaysOpen,
					movedOnOpen,
					movedOnOpenClosed,
					opened,
					tabbed,
					tabbedClosed,
					onTriggerClosed,
					clickedInside,
					clickedInsideClosed,
					hoveredInsideClosed,
				},
				EXPECTED_HELP,
			);
			assert.deepEqual(errors, []);
		} finally {
			await session.close();
		}
	});

	it("FilterMultiSelect preserves keyboard focus inside open panels and yields focus on outside click and Tab", {
		timeout: 60_000,
	}, async () => {
		assert.ok(site && browser);
		const context = await browser.newContext({
			serviceWorkers: "block",
			viewport: DESKTOP_VIEWPORT,
		});
		const page = await context.newPage();
		const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
		try {
			const targets: Array<[string, string, RegExp]> = [
				["/recipes/meals/", "Proteins", PROTEINS],
				["/recipes/meals/", "Carbs", CARBS],
				["/recipes/smoothies/", "Ingredients", INGREDIENTS],
			];
			for (const [route, label, triggerPattern] of targets) {
				// biome-ignore lint/performance/noAwaitInLoops: verify each filter panel sequentially on one page.
				await page.goto(`${site.origin}${route}`);
				await waitForLibraryReady(page);
				const trigger = page.getByRole("button", { name: triggerPattern });
				const panel = page.getByRole("dialog", { name: `${label} choices` });
				// Every element focus moves to outside the panel once it has held focus.
				const escapes = await page.evaluateHandle(() => {
					const escaped: string[] = [];
					let entered = false;
					document.addEventListener("focusin", (event) => {
						if (!(event.target instanceof Element)) return;
						if (event.target.closest(".multi-options")) entered = true;
						else if (entered && document.querySelector(".multi-options")) {
							escaped.push(event.target.outerHTML);
						}
					});
					return escaped;
				});

				await trigger.focus();
				await page.keyboard.press("Enter");
				await panel.waitFor();
				await page.waitForFunction(() =>
					Boolean(document.activeElement?.closest(".multi-options")),
				);
				await page.waitForFunction(() => {
					const element = document.querySelector(".multi-options");
					if (!element) return false;
					const bounds = element.getBoundingClientRect();
					return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
				});
				await page.evaluate(
					() =>
						new Promise<void>((resolve) => {
							requestAnimationFrame(() =>
								requestAnimationFrame(() => resolve()),
							);
						}),
				);
				assert.deepEqual(
					await escapes.jsonValue(),
					[],
					`${label}: remount never moves focus out of the open panel`,
				);
				const option = panel.getByRole("checkbox").first();
				assert.equal(
					await option.evaluate(
						(element) => element === document.activeElement,
					),
					true,
					`${label}: open panel retains keyboard focus after remount`,
				);

				const emptySummary = await trigger.textContent();
				await page.keyboard.press("Space");
				assert.equal(await option.getAttribute("aria-checked"), "true");
				assert.notEqual(await trigger.textContent(), emptySummary);

				await page.keyboard.press("Escape");
				await panel.waitFor({ state: "detached" });
				assert.equal(
					await trigger.evaluate(
						(element) => element === document.activeElement,
					),
					true,
					`${label}: Escape returns focus to the trigger`,
				);

				await trigger.click();
				await panel.waitFor();
				const servings = page.getByRole("combobox", { name: SERVINGS_LABEL });
				await servings.click();
				await panel.waitFor({ state: "detached" });
				assert.equal(
					await servings.evaluate(
						(element) => element === document.activeElement,
					),
					true,
					`${label}: clicking Servings keeps focus on Servings`,
				);

				await page.keyboard.press("Escape");
				await trigger.click();
				await panel.waitFor();
				// biome-ignore lint/security/noSecrets: CSS selector, not credential material.
				await panel.locator("button:not([disabled])").last().focus();
				await page.keyboard.press("Tab");
				assert.equal(
					await page.evaluate(() =>
						Boolean(document.activeElement?.closest(".multi-options")),
					),
					false,
					`${label}: Tab leaves the nonmodal filter`,
				);
				await page.evaluate(
					() =>
						new Promise<void>((resolve) => {
							requestAnimationFrame(() =>
								requestAnimationFrame(() => resolve()),
							);
						}),
				);
				assert.equal(
					await page.evaluate(() =>
						Boolean(document.activeElement?.closest(".multi-options")),
					),
					false,
					`${label}: autofocus does not reclaim focus after Tab`,
				);
			}
			assert.deepEqual(errors, []);
		} finally {
			await context.close();
		}
	});
});
