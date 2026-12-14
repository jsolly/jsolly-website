import MiniSearch, { type AsPlainObject, type Options } from "minisearch";
import { isString } from "../../lib/guards.ts";
import {
	applianceChoices,
	BASE_SERVINGS,
	dietaryLabels,
	proteins,
	starchTypes,
} from "./constants.ts";
import { nutrientFilters, nutritionPills } from "./nutrient-filters.ts";
import { dietaryClass } from "./recipe-logic.ts";
import type { Recipe, ServingChoice } from "./types.ts";

interface SearchDocument {
	readonly id: string;
	readonly title: string;
	readonly ingredients: string;
	readonly details: string;
}
/** A recipe full-text index, built at one servings choice (its nutrition highlights are searchable). */
export type RecipeSearchIndex = MiniSearch<SearchDocument>;

// Index cooking content, including nested steps and family sides, without
// exposing internal IDs, image paths or provenance URLs as search terms.
function text(value: unknown): string {
	if (typeof value === "string") return value.replace(/https?:\/\/\S+/gu, "");
	if (Array.isArray(value)) return value.map(text).join(" ");
	if (!value || typeof value !== "object") return "";
	return Object.entries(value)
		.filter(([key]) => !["id", "ingredientId", "url"].includes(key))
		.map(([, child]) => text(child))
		.join(" ");
}

const labelOf = (labels: Readonly<Record<string, string>>, key: string) =>
	labels[key];

// Build and restore must agree on fields, tokenization and query behavior.
const searchOptions: Options<SearchDocument> = {
	fields: ["title", "ingredients", "details"],
	processTerm: (term) =>
		term.toLowerCase().normalize("NFD").replace(/\p{M}/gu, ""),
	searchOptions: {
		boost: { title: 8, ingredients: 4 },
		combineWith: "AND",
		prefix: (term) => term.length >= 2,
		fuzzy: (term) => (term.length >= 5 ? 0.25 : false),
		maxFuzzy: 2,
	},
};

export function buildRecipeSearchIndex(
	recipes: readonly Recipe[],
	servings: ServingChoice = BASE_SERVINGS,
): RecipeSearchIndex {
	const index = new MiniSearch(searchOptions);
	index.addAll(
		recipes.map((recipe) => ({
			id: recipe.id,
			title: recipe.title,
			ingredients: text(recipe.ingredients),
			details: text([
				recipe.summary,
				recipe.sharedTable,
				recipe.steps,
				recipe.equipment,
				recipe.timeline,
				recipe.tips,
				recipe.fallback,
				recipe.limitations,
				recipe.familyOptions,
				recipe.attentionSummary,
				recipe.flavorRationale,
				recipe.flow,
				recipe.capacity,
				recipe.timingNote,
				recipe.safety,
				recipe.allergens,
				recipe.boosters,
				recipe.sourceRecipe?.author,
				nutritionPills(nutrientFilters(recipe, servings)).map(
					({ label }) => label,
				),
				dietaryLabels[dietaryClass(recipe)],
				labelOf(proteins, recipe.proteinType),
				recipe.appliancesNeeded.map((name) => labelOf(applianceChoices, name)),
				recipe.starches.map((name) => labelOf(starchTypes, name)),
			]),
		})),
	);
	return index;
}

/** An index serialized at build time, restored with the options it was built with. */
export function restoreRecipeSearchIndex(
	serialized: AsPlainObject,
): RecipeSearchIndex {
	return MiniSearch.loadJS(serialized, searchOptions);
}

/**
 * The recipes matching `query`, best first; a blank query returns `recipes`.
 * The index must cover only these recipes: a hit it cannot place is an error.
 */
export function searchRecipes<Searched extends { readonly id: string }>(
	recipes: readonly Searched[],
	index: RecipeSearchIndex,
	query: string,
): readonly Searched[] {
	if (!query.trim()) return recipes;
	const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));
	return index.search(query).map(({ id }: { readonly id: unknown }) => {
		const recipe = isString(id) ? byId.get(id) : undefined;
		if (!recipe)
			throw new Error(
				`Recipe search found ${String(id)}, which is not listed.`,
			);
		return recipe;
	});
}
