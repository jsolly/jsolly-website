// Build-time card fragments for native browsing: RecipeExperience renders each
// collection's cards once per servings choice and writes them beside dist/,
// where the browse function's deployment reads them.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReleaseId } from "../../lib/release-id.ts";
import {
	type BrowseFragments,
	browseFragmentsFile,
} from "./recipe-browse-fragments.ts";
import { byServings } from "./recipe-settings.ts";
import { recipeCardSummary } from "./recipe-summary.ts";
import type { BrowseRecipe, RecipeCardSummary, RecipeType } from "./types.ts";

/** The library's recipe card as HTML, without the reader's badge or print action. */
export type RenderCard = (props: {
	readonly recipe: RecipeCardSummary;
	readonly href: string;
}) => string;

/** Every `collection` recipe's card, rendered by `renderCard` for each servings choice. */
export function renderBrowseFragments(
	renderCard: RenderCard,
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	release: ReleaseId,
): BrowseFragments {
	const listed = recipes.filter((recipe) => recipe.type === collection);
	return {
		release,
		cards: byServings((servings) =>
			Object.fromEntries(
				listed.map((recipe) => [
					recipe.id,
					renderCard({
						recipe: recipeCardSummary(recipe, servings),
						href: `/recipes/${recipe.id}/`,
					}),
				]),
			),
		),
	};
}

/**
 * Writes `collection`'s fragments into `directory`, replacing any earlier
 * file, so writing the same fragments twice leaves one identical file.
 */
export async function writeBrowseFragments(
	directory: string,
	collection: RecipeType,
	fragments: BrowseFragments,
): Promise<void> {
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, browseFragmentsFile(collection)),
		JSON.stringify(fragments),
	);
}
