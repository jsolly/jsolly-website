// Readers for the recipe cards a library page shows: how many recipes match
// in the hydrated library, and every card across the native no-JavaScript
// pages.
import type { Page } from "playwright";
import { sortStrings } from "../canonical-recipes.helpers.ts";
import { waitForLibraryReady } from "../recipes-browser.helpers.ts";

const NO_MATCHES = /^No (?:saved )?recipes match/u;
const SHOWN_OF_TOTAL = /^\d+ of (?<total>\d+) recipes shown$/u;
// biome-ignore lint/security/noSecrets: public shuffle state form field selector
export const SHUFFLE_SEED_FIELD = 'input[name="seed"]';

/** The ids of the recipes whose cards the page shows, in the order shown. */
export function visibleCardIds(page: Page): Promise<string[]> {
	return page
		.locator(".recipe-card a.title-button")
		.evaluateAll((links) =>
			links.map((link) => link.getAttribute("data-recipe-id") ?? ""),
		);
}

/**
 * How many recipes match, as the reader reads it once the library settles:
 * none when it says so, the total under "Load more recipes" while more
 * remain, and otherwise the cards on the page.
 */
export async function matchCount(page: Page): Promise<number> {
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

export async function matchingCardIds(
	page: Page,
	expectedTotal: number,
): Promise<string[]> {
	const total = await matchCount(page);
	if (total !== expectedTotal)
		throw new Error(`${total} recipes match, not ${expectedTotal}.`);
	return sortStrings(await visibleCardIds(page));
}

/**
 * The ids of every card across the native pages of the results the page
 * shows, following Next recipes to the last page and returning to the page it
 * started on (a shuffled one by its seed).
 */
export async function allPaginatedCardIds(page: Page): Promise<string[]> {
	const start = new URL(page.url());
	if (start.searchParams.get("shuffle") === "1") {
		start.searchParams.delete("shuffle");
		start.searchParams.set(
			"seed",
			await page.locator(SHUFFLE_SEED_FIELD).inputValue(),
		);
	}
	const ids: string[] = [];
	let hasNext = true;
	while (hasNext) {
		// biome-ignore lint/performance/noAwaitInLoops: each native page must load before following Next recipes.
		ids.push(...(await visibleCardIds(page)));
		const next = page.getByRole("link", { name: "Next recipes", exact: true });
		hasNext = (await next.count()) > 0;
		if (!hasNext) break;
		await Promise.all([page.waitForEvent("load"), next.click()]);
	}
	if (page.url() !== start.href) {
		await page.goto(start.href);
	}
	return ids;
}
