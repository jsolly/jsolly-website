// The build's private card fragments (.recipe-browse/<collection>.json): each
// collection's server-rendered recipe cards, which the native browse function
// places into its result pages. They never enter dist/.

import { fieldsOf, isRecordOf, isString } from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import type { RecipeType } from "./types.js";

/** The directory, beside dist/, that holds each collection's fragments. */
export const BROWSE_FRAGMENTS_DIR = ".recipe-browse";

/** One collection's cards: each recipe id's card HTML. */
export interface BrowseFragments {
	readonly release: ReleaseId;
	readonly cards: Readonly<Record<string, string>>;
}

/** A collection's fragments file, inside `BROWSE_FRAGMENTS_DIR`. */
export function browseFragmentsFile(collection: RecipeType): string {
	return `${collection}.json`;
}

/** Admits a fragments file only when it belongs to `release` and holds its cards. */
export function parseBrowseFragments(
	value: unknown,
	release: ReleaseId,
): BrowseFragments {
	const { release: written, cards } = fieldsOf(value);
	if (written !== release)
		throw new Error("Recipe browse fragments belong to another release.");
	if (!isRecordOf(cards, isString))
		throw new Error("Recipe browse fragments are missing their cards.");
	return { release, cards };
}
