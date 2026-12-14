import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import type { VercelSite } from "../support/vercel-site.ts";
import { collectErrors, serveStatic } from "./pages.ts";
import {
	type CanonicalRecipe,
	DESKTOP_VIEWPORT,
	FAMILY_SIDE_LABEL,
	loadCanonicalRecipes,
	MOBILE_VIEWPORT,
	openLibraryPage,
	SERVINGS_LABEL,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes-helpers.ts";

const LANDING = "/recipes/";
const COLLECTIONS = { meal: "meals", smoothie: "smoothies" } as const;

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

async function collectLegacyRedirectResult(
	recipe: CanonicalRecipe,
	landing: string,
) {
	if (!site || !browser) {
		throw new Error("Test site and browser must be initialized");
	}
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	const collectionSlug = COLLECTIONS[recipe.type];
	const recipePage = `${site.origin}/recipes/${recipe.id}/`;
	const collectionPage = `${site.origin}/recipes/${collectionSlug}/`;

	try {
		// An earlier off-library entry: Back through history would leave recipes.
		await page.goto(`${site.origin}/about/`);
		const entriesBefore = await page.evaluate(() => history.length);

		await page.goto(`${site.origin}${landing}#${recipe.id}`, {
			waitUntil: "commit",
		});
		await page.waitForURL(recipePage);
		await waitForRecipeReady(page);

		const section = page.locator(`.recipe-page section#${recipe.id}`);
		await section.waitFor();
		const heading = await section
			.getByRole("heading", { level: 1 })
			.textContent();
		const historyLengthAfterRedirect = await page.evaluate(
			() => history.length,
		);

		const back = page.getByRole("link", {
			name: `← Back to ${collectionSlug}`,
			exact: true,
		});
		const backHref = await back.getAttribute("href");

		// A reload preserves the collection-returning Back link instead of going to /about/.
		await page.reload();
		await waitForRecipeReady(page);
		await back.click();
		await page.waitForURL(collectionPage);
		await waitForLibraryReady(page);
		return {
			heading,
			historyDelta: historyLengthAfterRedirect - entriesBefore,
			backHref,
			returnedPathname: new URL(page.url()).pathname,
			errors,
		};
	} finally {
		await context.close();
	}
}

it("legacy /recipes/#<meal-id> replaces history and returns to meals after reload", {
	timeout: 30_000,
}, async () => {
	const { recipes } = await loadCanonicalRecipes();
	const meal = recipes.find(
		(recipe) => recipe.type === "meal" && recipe.familyOptions.length > 0,
	);
	assert.ok(meal, "a meal with optional sides exists");
	assert.deepEqual(await collectLegacyRedirectResult(meal, LANDING), {
		heading: meal.title,
		historyDelta: 1,
		backHref: "/recipes/meals/",
		returnedPathname: "/recipes/meals/",
		errors: [],
	});
});

it("legacy /recipes/#<smoothie-id> replaces history and returns to smoothies after reload", {
	timeout: 30_000,
}, async () => {
	const { recipes } = await loadCanonicalRecipes();
	const smoothie = recipes.find((recipe) => recipe.type === "smoothie");
	assert.ok(smoothie, "a smoothie exists");
	assert.deepEqual(await collectLegacyRedirectResult(smoothie, LANDING), {
		heading: smoothie.title,
		historyDelta: 1,
		backHref: "/recipes/smoothies/",
		returnedPathname: "/recipes/smoothies/",
		errors: [],
	});
});

it("cross-collection /recipes/meals/#<smoothie-id> redirects to the smoothie and returns to smoothies", {
	timeout: 30_000,
}, async () => {
	const { recipes } = await loadCanonicalRecipes();
	const smoothie = recipes.find((recipe) => recipe.type === "smoothie");
	assert.ok(smoothie, "a smoothie exists");
	assert.deepEqual(
		await collectLegacyRedirectResult(smoothie, "/recipes/meals/"),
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
}, async () => {
	assert.ok(site && browser);
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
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

it("explicit shared-link defaults override prior saved recipe preferences across reload", {
	timeout: 30_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const meal = recipes.find(
		(recipe) => recipe.type === "meal" && recipe.familyOptions.length > 0,
	);
	const firstSide = meal?.familyOptions[0];
	assert.ok(meal && firstSide);
	const sideId = firstSide.id;

	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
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

it("/recipes/#meal-results stays on the landing page and scrolls the results into view", async () => {
	assert.ok(site && browser);
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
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

it("Back to a library left before any browsing restores its first page, place and focus", {
	timeout: 30_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const firstPage = recipes
		.filter((recipe) => recipe.type === "meal")
		.slice(0, 6)
		.map(({ id }) => id);
	// Holding the page's timers holds the background download, and on a phone
	// the next batch's trigger stays far below the second card, so the reader
	// leaves the very cards the server rendered.
	const session = await openLibraryPage(
		browser,
		site.origin,
		`${LANDING}${COLLECTIONS.meal}/`,
		{ installClock: true, viewport: MOBILE_VIEWPORT },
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
