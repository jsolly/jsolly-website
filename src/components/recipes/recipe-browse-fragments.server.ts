// Build-time card fragments for native browsing: RecipeExperience renders each
// collection's cards once per servings choice and writes them beside dist/,
// where the browse function's deployment reads them.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Component } from "svelte";
import { render } from "svelte/server";
import type { ReleaseId } from "../../lib/release-id.js";
import {
	BROWSE_FRAGMENTS_DIR,
	type BrowseFragments,
	browseFragmentsFile,
} from "./recipe-browse-fragments.js";
import { byServings } from "./recipe-settings.js";
import { recipeCardSummary } from "./recipe-summary.js";
import type { BrowseRecipe, RecipeCardSummary, RecipeType } from "./types.js";

/** What a browse fragment's card shows: one recipe's summary and its page link. */
interface FragmentCard {
	readonly recipe: RecipeCardSummary;
	readonly href: string;
}

/** The library's recipe card as HTML, without the reader's badge or print action. */
export type RenderCard = (card: FragmentCard) => string;

/**
 * Renders `Card`, the library's recipe card component, on the server. A
 * fragment carries no reader settings and no print action.
 */
export function renderSvelteCard(Card: Component<FragmentCard>): RenderCard {
	return (card) => render(Card, { props: card }).body;
}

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
 * Writes `collection`'s fragments into the build's `BROWSE_FRAGMENTS_DIR`
 * under `projectRoot`, replacing any earlier file, so writing the same
 * fragments twice leaves one identical file.
 */
export async function writeBrowseFragments(
	projectRoot: string,
	collection: RecipeType,
	fragments: BrowseFragments,
): Promise<void> {
	const directory = join(projectRoot, BROWSE_FRAGMENTS_DIR);
	await mkdir(directory, { recursive: true });
	await writeFile(
		join(directory, browseFragmentsFile(collection)),
		JSON.stringify(fragments),
	);
}
