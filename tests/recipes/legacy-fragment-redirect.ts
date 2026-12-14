// Follows a legacy blogthedata.com fragment link to the recipe's page, then
// reloads it and takes its Back link to the collection.
import type { Browser } from "playwright";
import { collectErrors } from "../browser.ts";
import type { CanonicalRecipe } from "./canonical-recipes.ts";
import {
	DESKTOP_VIEWPORT,
	waitForLibraryReady,
	waitForRecipeReady,
} from "./recipes-browser.ts";

/** The collection each recipe type's Back link returns to. */
export const COLLECTIONS = { meal: "meals", smoothie: "smoothies" } as const;

/**
 * Opens the legacy link `landing` + `#<recipe id>` after an earlier visit to
 * /about/, and reports what the reader meets: the recipe page's heading, the
 * history entries the redirect added, its Back link's address, where that link
 * returns to after a reload, and the page's errors.
 */
export async function collectLegacyRedirectResult(
	browser: Browser,
	origin: string,
	recipe: CanonicalRecipe,
	landing: string,
) {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
	});
	const page = await context.newPage();
	const errors: string[] = collectErrors(page, { ignoreBlockedSw: true });
	const collectionSlug = COLLECTIONS[recipe.type];
	const recipePage = `${origin}/recipes/${recipe.id}/`;
	const collectionPage = `${origin}/recipes/${collectionSlug}/`;

	try {
		// An earlier off-library entry: Back through history would leave recipes.
		await page.goto(`${origin}/about/`);
		const entriesBefore = await page.evaluate(() => history.length);

		await page.goto(`${origin}${landing}#${recipe.id}`, {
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
