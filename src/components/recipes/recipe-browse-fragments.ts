// The build's private card fragments (.recipe-browse/<collection>.json): each
// collection's server-rendered recipe cards for every servings choice, which
// the native browse function places into its result pages. They never enter
// dist/.

import { fieldsOf, isRecordOf, isString } from "../../lib/guards.ts";
import type { ReleaseId } from "../../lib/release-id.ts";
import { byServings } from "./recipe-settings.ts";
import type { RecipeType, ServingChoice } from "./types.ts";

/** The directory, beside dist/, that holds each collection's fragments. */
export const BROWSE_FRAGMENTS_DIR = ".recipe-browse";

/** One collection's cards: by servings choice, each recipe id's card HTML. */
export interface BrowseFragments {
	readonly release: ReleaseId;
	readonly cards: Readonly<
		Record<ServingChoice, Readonly<Record<string, string>>>
	>;
}

/** A collection's fragments file, inside `BROWSE_FRAGMENTS_DIR`. */
export function browseFragmentsFile(collection: RecipeType): string {
	return `${collection}.json`;
}

/** Admits a fragments file only when it belongs to `release` and holds a card set for every servings choice. */
export function parseBrowseFragments(
	value: unknown,
	release: ReleaseId,
): BrowseFragments {
	const { release: written, cards } = fieldsOf(value);
	if (written !== release)
		throw new Error("Recipe browse fragments belong to another release.");
	const bySize = fieldsOf(cards);
	return {
		release,
		cards: byServings((servings) => {
			const html = bySize[servings];
			if (!isRecordOf(html, isString))
				throw new Error(
					`Recipe browse fragments are missing the ${servings}-serving cards.`,
				);
			return html;
		}),
	};
}
