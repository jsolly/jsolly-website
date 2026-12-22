// Build-time card fragments for native browsing: RecipeExperience renders each
// collection's cards and writes them beside dist/, where the browse function
// reads them.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Component } from "svelte";
import { render } from "svelte/server";
import type { ReleaseId } from "../../lib/release-id.js";
import { BASE_SERVINGS } from "./constants.js";
import {
	BROWSE_FRAGMENTS_DIR,
	type BrowseFragments,
	browseFragmentsFile,
} from "./recipe-browse-fragments.js";
import { recipeCardSummary } from "./recipe-summary.js";
import type { BrowseRecipe, RecipeCardSummary, RecipeType } from "./types.js";

/** What a browse fragment's card shows: one recipe's summary and its page link. */
interface FragmentCard {
	readonly recipe: RecipeCardSummary;
	readonly href: string;
}

/**
 * Renders every `collection` recipe's card at the default servings with
 * `Card`, the library's recipe card component, on the server (a fragment
 * carries no reader settings and no print action), and writes them into the
 * build's `BROWSE_FRAGMENTS_DIR` under the working directory, replacing any
 * earlier file, so writing the same fragments twice leaves one identical
 * file. Only Astro and Svelte files import components, so the caller passes
 * it in.
 */
export async function writeBrowseFragments(
	Card: Component<FragmentCard>,
	recipes: readonly BrowseRecipe[],
	collection: RecipeType,
	release: ReleaseId,
): Promise<void> {
	const listed = recipes.filter((recipe) => recipe.type === collection);
	const fragments: BrowseFragments = {
		release,
		cards: Object.fromEntries(
			listed.map((recipe) => [
				recipe.id,
				render(Card, {
					props: {
						recipe: recipeCardSummary(recipe, BASE_SERVINGS),
						href: `/recipes/${recipe.id}/`,
					},
				}).body,
			]),
		),
	};
	const directory = join(process.cwd(), BROWSE_FRAGMENTS_DIR);
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, browseFragmentsFile(collection)),
		JSON.stringify(fragments),
	);
}
