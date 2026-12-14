// Where a recipe page's Back link returns: the collection the reader came
// from, or, after a legacy redirect, the collection link rather than history.

import { fieldsOf } from "../../lib/guards.js";
import { COLLECTION_PATHS, RECIPES_PATH } from "./constants.js";
import type { StoragePorts } from "./recipe-storage.js";
import type { RecipeType } from "./types.js";

/** The candidate as a URL against `base`, or null when it does not parse. */
function parsedURL(candidate: string, base: URL): URL | null {
	try {
		return new URL(candidate, base);
	} catch {
		return null;
	}
}

/**
 * The collection URL (path, query and hash) a recipe page returns to: the one
 * its history entry recorded, else the referrer. Browser history owns return
 * points, so unrelated visits and tabs cannot reuse a stale scroll position.
 * Only same-origin URLs of the library, the saved view or the collection of
 * the recipe's `type` count; "" when neither candidate is one.
 */
export function collectionReturn(
	state: unknown,
	referrer: string,
	currentUrl: URL,
	type: RecipeType,
): string {
	const returnPaths = new Set([
		RECIPES_PATH,
		`${RECIPES_PATH}saved/`,
		COLLECTION_PATHS[type],
	]);
	const { recipeReturn } = fieldsOf(state);
	for (const candidate of [recipeReturn, referrer]) {
		if (typeof candidate !== "string" || !candidate) continue;
		const url = parsedURL(candidate, currentUrl);
		if (url?.origin === currentUrl.origin && returnPaths.has(url.pathname))
			return `${url.pathname}${url.search}${url.hash}`;
	}
	return "";
}

// A legacy blogthedata.com /recipes/#<recipe-id> link replaces its library
// entry with the recipe page, so that page's Back must not traverse history,
// which would leave the site. The library marks the redirect in
// sessionStorage for the page.
const LEGACY_REDIRECT_KEY = "recipes-legacy-redirect";

export function markLegacyRedirect(
	id: string,
	{ storage, reportFailure }: StoragePorts,
): void {
	try {
		storage.setItem(LEGACY_REDIRECT_KEY, id);
	} catch (error) {
		reportFailure(
			"recipe-storage-write",
			"The legacy recipe link could not be recorded; Back may leave the site.",
			error,
		);
	}
}

/** Consumes the library's mark for this recipe; true when the page was redirected to. */
export function takeLegacyRedirect(
	id: string,
	{ storage, reportFailure }: StoragePorts,
): boolean {
	try {
		if (storage.getItem(LEGACY_REDIRECT_KEY) !== id) return false;
		storage.removeItem(LEGACY_REDIRECT_KEY);
		return true;
	} catch (error) {
		reportFailure(
			"recipe-storage-read",
			"The legacy recipe link could not be read; Back uses browser history.",
			error,
		);
		return false;
	}
}

/** An ordinary library visit drops a mark whose redirect never reached its page. */
export function clearLegacyRedirect({
	storage,
	reportFailure,
}: StoragePorts): void {
	try {
		storage.removeItem(LEGACY_REDIRECT_KEY);
	} catch (error) {
		reportFailure(
			"recipe-storage-write",
			"A stale legacy recipe link could not be cleared; a later Back may follow its collection link.",
			error,
		);
	}
}
