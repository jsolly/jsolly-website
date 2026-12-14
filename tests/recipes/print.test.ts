import assert from "node:assert/strict";
import type { Browser } from "playwright";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { z } from "zod";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { collectErrors, serveStatic } from "../browser.ts";
import type { VercelSite } from "../vercel-site.ts";
import {
	byText,
	findRecipe,
	loadCanonicalRecipes,
} from "./canonical-recipes.ts";
import {
	anyShown,
	clickWhilePrinting,
	matches,
	shown,
	textContents,
	watchPrints,
} from "./print-probes.ts";
import {
	cookingCopy,
	MEAL_ID,
	openRecipeForPrint,
	packets,
	RECIPE_PAGE_PRINTED,
	readRestoredRecipePage,
	recipePageLayout,
} from "./printed-recipes.ts";
import {
	DESKTOP_VIEWPORT,
	MOBILE_VIEWPORT,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes-browser.ts";

const SMOOTHIE_ID = "strawberry-avocado-smoothie";
const PRINT_ONLY_BOILERPLATE =
	/Before you start|Where your attention goes|First-cook checks|These recipes include household adaptations/u;
const SIX_SERVINGS = /6\s+servings/u;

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

const RECIPE_PAGE_PROBES = {
	document: ".print-document",
	flowTitle: ".recipe-content .flow-print-title",
	table: ".recipe-content table",
	ingredientRows: ".print-document .trn-ingredient",
	paperChecks: ".print-document .trn-ingredient .paper-check",
	buttons: ".print-document button:not(.nutrient-trigger):not(.nutrition-info)",
	header: "#site-header",
	mobileMenu: "#mobile-menu",
	breadcrumbs: ".breadcrumbs",
	footer: ".site-footer",
	nutrition: ".recipe-content .nutrition",
	nutrientContent: ".recipe-content .nutrient-content",
	pills: ".recipe-content .nutrition-pills",
	photo: ".recipe-content .recipe-photo",
	summary: ".recipe-content .detail-summary",
} as const;

const RESTORED_RECIPE_PAGE = {
	mark: null,
	header: true,
	mobileMenu: true,
	detail: true,
	nutrientContent: true,
};

it("recipe page Print recipe hides chrome, nutrition, photo, and pills, shows cooking table with paper checks, and restores on afterprint", async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const meal = findRecipe(recipes, MEAL_ID);

	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: MOBILE_VIEWPORT,
		reducedMotion: "reduce",
	});
	try {
		const prints = await watchPrints(context, RECIPE_PAGE_PROBES);
		const { page, errors } = await openRecipeForPrint(context, site.origin);
		const printing = prints.next();
		await clickWhilePrinting(
			page,
			page.getByRole("button", { name: "Print recipe", exact: true }),
		);
		const printed = await printing;

		assert.deepEqual(
			{
				mark: printed.mark,
				layout: recipePageLayout(printed),
				flowTitle: textContents(printed, "flowTitle"),
				paperChecksPerRow:
					matches(printed, "paperChecks").length ===
					matches(printed, "ingredientRows").length,
			},
			{
				mark: "recipe",
				layout: RECIPE_PAGE_PRINTED,
				flowTitle: [meal.title],
				paperChecksPerRow: true,
			},
		);
		// A recipe page's print styles hold for the page itself, unmarked, so
		// print media still shows the paper checks' printed borders.
		assert.equal(
			await page
				.locator(".print-document .paper-check")
				.evaluateAll((boxes) =>
					boxes.every(
						(box) => getComputedStyle(box).borderTopStyle === "solid",
					),
				),
			true,
		);

		await page.emulateMedia({ media: "screen" });
		assert.deepEqual(
			{
				restored: await readRestoredRecipePage(page),
				prints: prints.count,
				errors,
			},
			{ restored: RESTORED_RECIPE_PAGE, prints: 1, errors: [] },
		);
	} finally {
		await context.close();
	}
});

it("the browser's own print command prints a recipe page the same way and restores it", async () => {
	assert.ok(site && browser);
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: MOBILE_VIEWPORT,
		reducedMotion: "reduce",
	});
	try {
		const prints = await watchPrints(context, RECIPE_PAGE_PROBES);
		const { page, errors } = await openRecipeForPrint(context, site.origin);
		await page.emulateMedia({ media: "print" });
		const printing = prints.next();
		// Ctrl+P or the browser's menu: no Print button, only the print events.
		await page.evaluate(() => window.print());
		const printed = await printing;

		assert.deepEqual(
			{ mark: printed.mark, layout: recipePageLayout(printed) },
			{ mark: "recipe", layout: RECIPE_PAGE_PRINTED },
		);
		await page.emulateMedia({ media: "screen" });
		assert.deepEqual(
			{
				restored: await readRestoredRecipePage(page),
				prints: prints.count,
				errors,
			},
			{ restored: RESTORED_RECIPE_PAGE, prints: 1, errors: [] },
		);
	} finally {
		await context.close();
	}
});

/** A printed cooking copy: a recipe page's own document, or the library's print packet. */
const COOKING_COPY_PROBES = {
	packet: ".print-output .print-document",
	title: ".print-document .flow-print-title",
	facts: ".print-document .detail-facts",
	rows: ".print-document table tr:not(.reset-checks-row)",
	nutrition: ".print-document .nutrition",
	pills: ".print-document .nutrition-pills",
	articles: ".print-output .print-document article",
	tables: ".print-output .print-document table",
	controls: ".library-controls",
} as const;

it("library card Print recipe matches the recipe page cooking copy for meals and smoothies", {
	timeout: 90_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const context = await browser.newContext({
		viewport: DESKTOP_VIEWPORT,
		reducedMotion: "reduce",
		serviceWorkers: "block",
	});
	try {
		const prints = await watchPrints(context, COOKING_COPY_PROBES);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
		for (const id of [MEAL_ID, SMOOTHIE_ID]) {
			const recipe = findRecipe(recipes, id);
			// biome-ignore lint/performance/noAwaitInLoops: each recipe compares its page print copy to its card print packet sequentially.
			await page.goto(`${site.origin}/recipes/${id}/?servings=6`);
			await waitForRecipeReady(page);
			const pagePrinting = prints.next();
			await clickWhilePrinting(
				page,
				page.getByRole("button", { name: "Print recipe", exact: true }),
			);
			const pageCopy = cookingCopy(await pagePrinting);
			await page.emulateMedia({ media: "screen" });
			assert.deepEqual(
				{
					title: pageCopy.title,
					hasRows: pageCopy.rows.length > 0,
					nutritionShown: pageCopy.nutritionShown,
					pillsShown: pageCopy.pillsShown,
				},
				{
					title: [recipe.title],
					hasRows: true,
					nutritionShown: false,
					pillsShown: false,
				},
				id,
			);

			const collection = recipe.type === "smoothie" ? "smoothies" : "meals";
			await page.goto(`${site.origin}/recipes/${collection}/`);
			await waitForLibraryReady(page);
			await page
				.getByRole("combobox", { name: "Servings", exact: true })
				.selectOption("6");
			await page
				.getByRole("searchbox", { name: "Search recipes" })
				.fill(recipe.title);
			const card = page.locator(".recipe-card").filter({
				has: page.getByRole("link", { name: recipe.title, exact: true }),
			});
			const cardPrinting = prints.next();
			await clickWhilePrinting(
				page,
				card.getByRole("button", { name: "Print recipe", exact: true }),
			);
			const cardPrinted = await cardPrinting;
			await page.emulateMedia({ media: "screen" });

			assert.deepEqual(
				{
					packets: packets(cardPrinted),
					copy: cookingCopy(cardPrinted),
					boilerplate: textContents(cardPrinted, "packet").some((text) =>
						PRINT_ONLY_BOILERPLATE.test(text),
					),
					packetsAfter: await page
						.locator(".print-output .print-document")
						.count(),
				},
				{
					packets: [{ visible: true, label: "Printable recipe" }],
					copy: pageCopy,
					boilerplate: false,
					packetsAfter: 0,
				},
				id,
			);
		}
		assert.deepEqual(
			{ prints: prints.count, errors },
			{ prints: 4, errors: [] },
		);
	} finally {
		await context.close();
	}
});

// The reader's saved settings, as docs/recipes.md documents the record the
// recipe pages and the library share.
const SETTINGS_KEY = "recipes-settings-v1";
const savedSettings = z.object({ servings: z.number(), units: z.string() });

it("a servings change in the library keeps the units a recipe page chose, in saved settings, card links and the printed card", {
	timeout: 60_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const recipe = findRecipe(recipes, MEAL_ID);
	const context = await browser.newContext({
		viewport: DESKTOP_VIEWPORT,
		reducedMotion: "reduce",
		serviceWorkers: "block",
	});
	try {
		const prints = await watchPrints(context, COOKING_COPY_PROBES);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
		const saved = async () =>
			savedSettings.parse(
				JSON.parse(
					(await page.evaluate(
						(key) => localStorage.getItem(key),
						SETTINGS_KEY,
					)) ?? "null",
				),
			);
		const servings = page.getByRole("combobox", {
			name: "Servings",
			exact: true,
		});

		// A metric link to the recipe page; choosing servings there saves both.
		await page.goto(`${site.origin}/recipes/${MEAL_ID}/?units=metric`);
		await waitForRecipeReady(page);
		await servings.selectOption("6");
		const pagePrinting = prints.next();
		await clickWhilePrinting(
			page,
			page.getByRole("button", { name: "Print recipe", exact: true }),
		);
		const pageCopy = cookingCopy(await pagePrinting);
		await page.emulateMedia({ media: "screen" });
		assert.deepEqual(await saved(), { servings: 6, units: "metric" });

		// The library starts from those settings; the reader changes servings twice.
		await page.goto(`${site.origin}/recipes/meals/`);
		await waitForLibraryReady(page);
		await servings.selectOption("2");
		await servings.selectOption("6");
		await page
			.getByRole("searchbox", { name: "Search recipes" })
			.fill(recipe.title);
		const card = page.locator(".recipe-card").filter({
			has: page.getByRole("link", { name: recipe.title, exact: true }),
		});
		const open = new URL(
			(await card
				.getByRole("link", {
					name: `Open recipe: ${recipe.title}`,
					exact: true,
				})
				.getAttribute("href")) ?? "",
			site.origin,
		);
		const cardPrinting = prints.next();
		await clickWhilePrinting(
			page,
			card.getByRole("button", { name: "Print recipe", exact: true }),
		);
		const cardCopy = cookingCopy(await cardPrinting);
		await page.emulateMedia({ media: "screen" });

		assert.deepEqual(
			{
				saved: await saved(),
				link: {
					servings: open.searchParams.get("servings"),
					units: open.searchParams.get("units"),
				},
				printed: cardCopy,
				errors,
			},
			{
				saved: { servings: 6, units: "metric" },
				link: { servings: "6", units: "metric" },
				printed: pageCopy,
				errors: [],
			},
		);
	} finally {
		await context.close();
	}
});

it("Print all smoothies renders every canonical smoothie cooking table and restores the library on afterprint", {
	timeout: 60_000,
}, async () => {
	assert.ok(site && browser);
	const { recipes } = await loadCanonicalRecipes();
	const smoothies = recipes.filter((recipe) => recipe.type === "smoothie");
	assert.ok(smoothies.length > 1);
	const titles = smoothies.map((smoothie) => smoothie.title).sort(byText);

	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
		reducedMotion: "reduce",
	});
	try {
		const prints = await watchPrints(context, COOKING_COPY_PROBES);
		const page = await context.newPage();
		const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
		await page.goto(`${site.origin}/recipes/smoothies/`);
		await waitForLibraryReady(page);

		await page
			.getByRole("combobox", { name: "Servings", exact: true })
			.selectOption("6");
		const printing = prints.next();
		await clickWhilePrinting(
			page,
			page.getByRole("button", { name: "Print all smoothies", exact: true }),
		);
		const printed = await printing;
		await page.emulateMedia({ media: "screen" });

		const facts = textContents(printed, "facts");
		assert.deepEqual(
			{
				packets: packets(printed),
				controls: shown(printed, "controls"),
				articles: shown(printed, "articles"),
				articleNames: matches(printed, "articles")
					.map(({ label }) => label ?? "")
					.sort(byText),
				titles: textContents(printed, "title").sort(byText),
				tables: shown(printed, "tables"),
				tableCount: matches(printed, "tables").length,
				nutritionShown: anyShown(printed, "nutrition"),
				pillsShown: anyShown(printed, "pills"),
				factCount: facts.length,
				factsAtSixServings: facts.every((text) => SIX_SERVINGS.test(text)),
			},
			{
				packets: [{ visible: true, label: "Printable recipes" }],
				controls: "hidden",
				articles: "shown",
				articleNames: titles,
				titles,
				tables: "shown",
				tableCount: smoothies.length,
				nutritionShown: false,
				pillsShown: false,
				factCount: smoothies.length,
				factsAtSixServings: true,
			},
		);

		assert.deepEqual(
			{
				controls: await page.locator(".library-controls").isVisible(),
				cards: await page.locator(".recipe-card").count(),
				packets: await page.locator(".print-output .print-document").count(),
				prints: prints.count,
				errors,
			},
			{
				controls: true,
				cards: smoothies.length,
				packets: 0,
				prints: 1,
				errors: [],
			},
		);
	} finally {
		await context.close();
	}
});
