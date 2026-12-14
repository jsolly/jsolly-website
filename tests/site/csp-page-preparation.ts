import type { Page } from "playwright";

const PROTEINS = /^Proteins:/u;

/** Waits for the first post card of a search, then makes the card images load eagerly. */
export async function loadSearchResults(page: Page) {
	await page.locator(".post-card").first().waitFor();
	await page.evaluate(() => {
		for (const image of document.querySelectorAll(".post-card img")) {
			if (image instanceof HTMLImageElement) {
				image.loading = "eager";
			}
		}
	});
}

/** Opens the recipe page's Tabular Recipe Notation dialog. */
export async function openMethodDialog(page: Page) {
	await page
		.getByRole("button", { name: "Learn more about Tabular Recipe Notation" })
		.click();
	await page.getByRole("dialog").waitFor();
}

/** Opens the library's Proteins filter popover and closes it with Escape, then opens the nutrition help popover. */
export async function openLibraryPopovers(page: Page) {
	await waitForLibraryHydrated(page);
	await page.getByRole("button", { name: PROTEINS }).click();
	await page.locator(".multi-options").waitFor();
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "About nutrition filters" }).click();
	await page.locator(".nutrition-help").waitFor();
}

/**
 * Waits for the library's `data-hydrated` marker alone. `waitForLibraryReady`
 * (tests/recipes/recipes-browser.ts) also waits for every island to hydrate
 * and for the results to stop being busy.
 */
export async function waitForLibraryHydrated(page: Page) {
	await page.locator("[data-hydrated=true]").waitFor();
}

/**
 * Waits for the recipe's `.recipe-detail` section alone. `waitForRecipeReady`
 * (tests/recipes/recipes-browser.ts) also waits for every island to hydrate,
 * for the saved settings to load and for the Print recipe button.
 */
export async function waitForRecipeDetail(page: Page) {
	await page.locator(".recipe-detail").waitFor();
}
