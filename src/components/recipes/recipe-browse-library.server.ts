// Build-only projections of the published library into the release's browse
// downloads. Cooking instructions and nutrient rows stay in detail packs.
import type { AsPlainObject } from "minisearch";
import type { ReleaseId } from "../../lib/release-id.ts";
import { nutrientFilters } from "./nutrient-filters.ts";
import type { BrowseLibrary } from "./recipe-browse-library.ts";
import { buildRecipeSearchIndex } from "./recipe-search.ts";
import { byServings } from "./recipe-settings.ts";
import { recipeCardSummary } from "./recipe-summary.ts";
import type { Recipe, ServingChoice } from "./types.ts";

/** The search download as built: one index per distinct servings choice. */
interface SearchDownload {
	readonly schemaVersion: 1;
	readonly release: ReleaseId;
	readonly indexes: readonly AsPlainObject[];
	/** Each servings choice's position in `indexes`. */
	readonly searchIndexes: Readonly<Record<ServingChoice, number>>;
}

export function buildBrowseLibrary(
	recipes: readonly Recipe[],
	release: ReleaseId,
): BrowseLibrary {
	return {
		schemaVersion: 1,
		release,
		recipes: recipes.map((recipe) => ({
			id: recipe.id,
			type: recipe.type,
			proteinType: recipe.proteinType,
			vegetarian: recipe.vegetarian,
			dumpAndGo: recipe.dumpAndGo === true,
			starches: recipe.starches,
			appliancesNeeded: recipe.appliancesNeeded,
			ingredients: recipe.ingredients.map(({ id, name }) => ({ id, name })),
			familyOptions: recipe.familyOptions.map(({ id }) => ({ id })),
			browse: {
				card: recipeCardSummary(recipe),
				flags: byServings((servings) => nutrientFilters(recipe, servings)),
			},
		})),
	};
}

/** Search is optional and downloaded only for a nonblank query; servings choices with identical indexes share one. */
export function buildBrowseSearch(
	recipes: readonly Recipe[],
	release: ReleaseId,
): SearchDownload {
	const indexes: AsPlainObject[] = [];
	const serialized: string[] = [];
	const searchIndexes = byServings((servings) => {
		const index = buildRecipeSearchIndex(recipes, servings).toJSON();
		const json = JSON.stringify(index);
		const position = serialized.indexOf(json);
		if (position !== -1) return position;
		indexes.push(index);
		serialized.push(json);
		return indexes.length - 1;
	});
	return { schemaVersion: 1, release, indexes, searchIndexes };
}
