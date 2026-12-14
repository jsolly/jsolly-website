// What a printed recipe page and a printed cooking copy show, read from the
// pages tests/recipes/print-probes.ts records, and the recipe page opened to
// print.
import type { BrowserContext, Page } from "playwright";
import { collectErrors } from "../browser.helpers.ts";
import {
	VITAMINS_LABEL,
	waitForRecipeReady,
} from "../recipes-browser.helpers.ts";
import {
	anyShown,
	matches,
	type PrintedPage,
	shown,
	textContents,
	texts,
} from "./print-probes.helpers.ts";

export const MEAL_ID = "greek-turkey-patties";

/** How a recipe page prints: its cooking copy alone, chrome and nutrition hidden. */
export const RECIPE_PAGE_PRINTED = {
	document: "shown",
	flowTitle: "shown",
	table: "shown",
	paperChecks: "shown",
	buttons: "hidden",
	header: "hidden",
	mobileMenu: "hidden",
	breadcrumbs: "hidden",
	footer: "hidden",
	nutrition: "hidden",
	nutrientContent: "hidden",
	pills: "hidden",
	photo: "hidden",
	summary: "hidden",
};

/** How each probe of RECIPE_PAGE_PRINTED printed. */
export const recipePageLayout = (page: PrintedPage) =>
	Object.fromEntries(
		Object.keys(RECIPE_PAGE_PRINTED).map((probe) => [
			probe,
			shown(page, probe),
		]),
	);

/**
 * Opens the meal's page at a phone's width with the mobile menu and the
 * vitamins disclosure open, so that restoring both after printing shows.
 */
export async function openRecipeForPrint(
	context: BrowserContext,
	origin: string,
) {
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	await page.goto(`${origin}/recipes/${MEAL_ID}/`);
	await waitForRecipeReady(page);
	await page.getByRole("button", { name: "Toggle mobile menu" }).click();
	await page.locator("#mobile-menu").waitFor({ state: "visible" });
	const content = page.locator(".recipe-content");
	await content.getByRole("button", { name: VITAMINS_LABEL }).click();
	await content.locator(".nutrient-content").waitFor({ state: "visible" });
	return { page, errors };
}

/** The recipe page as the reader sees it again once printing ends. */
export async function readRestoredRecipePage(page: Page) {
	return {
		mark: await page.locator("html").getAttribute("data-recipe-print"),
		header: await page.locator("#site-header").isVisible(),
		mobileMenu: await page.locator("#mobile-menu").isVisible(),
		detail: await page.locator(".recipe-detail").isVisible(),
		nutrientContent: await page
			.locator(".recipe-content .nutrient-content")
			.isVisible(),
	};
}

/** What a printed cooking copy shows, to compare a recipe page's with a card's. */
export function cookingCopy(printed: PrintedPage) {
	return {
		title: textContents(printed, "title"),
		facts: textContents(printed, "facts"),
		rows: texts(printed, "rows"),
		nutritionShown: anyShown(printed, "nutrition"),
		pillsShown: anyShown(printed, "pills"),
	};
}

/** The packets a print showed, with their accessible names. */
export const packets = (printed: PrintedPage) =>
	matches(printed, "packet").map(({ visible, label }) => ({ visible, label }));
