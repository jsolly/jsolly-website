// The published library from the three canonical registries. Pure: callers
// parse the registries and bind the result at their entry point; every rule
// here throws a RecipeLibraryError on a broken link.
import { requireOperationEquipment } from "./flow-equipment.ts";
import { RecipeLibraryError } from "./recipe-library-error.ts";
import { requirePublishedRecipe } from "./recipe-publication.ts";
import type {
	Calculation,
	CanonicalIngredient,
	CanonicalLibrary,
	CanonicalRecipe,
	Ingredient,
	NutritionRegistry,
	NutritionRow,
	Recipe,
	RecipeLibrary,
	WeightReference,
	WeightRegistry,
} from "./types.ts";

type RowTable = NutritionRegistry["recipes"];

/** The rows a registry table holds for one recipe; inherited keys never count. */
const rowsFor = (
	table: RowTable,
	recipeId: string,
): readonly NutritionRow[] | undefined =>
	Object.hasOwn(table, recipeId) ? table[recipeId] : undefined;

/**
 * Throws unless the rows and the records match one to one: no two rows name
 * the same record, and every record has exactly one row. The rows keep the
 * registry's order, which the published calculation preserves.
 */
function requireOneToOne(
	recipeId: string,
	kind: "mismatched-ingredient-rows" | "mismatched-family-option-rows",
	rows: readonly NutritionRow[],
	records: readonly { readonly id: string }[],
): void {
	const rowIds = new Set(rows.map((row) => row.ingredientId));
	if (
		rowIds.size !== rows.length ||
		rows.length !== records.length ||
		!records.every((record) => rowIds.has(record.id))
	) {
		throw new RecipeLibraryError({ kind, recipeId });
	}
}

/**
 * Throws if the nutrition registry has rows for a recipe the library does not
 * hold. Such rows are stale data, and publishing would silently drop them.
 */
function requireNoStaleRows(
	library: CanonicalLibrary,
	nutrition: NutritionRegistry,
): void {
	const recipeIds = new Set(library.recipes.map((recipe) => recipe.id));
	const measuredIds = [
		...Object.keys(nutrition.recipes),
		...Object.keys(nutrition.familyOptions),
	];
	for (const recipeId of measuredIds) {
		if (!recipeIds.has(recipeId)) {
			throw new RecipeLibraryError({
				kind: "rows-for-unknown-recipe",
				recipeId,
			});
		}
	}
}

/**
 * One recipe's nutrition rows. Every recipe has exactly one ingredient row per
 * ingredient. A recipe with optional sides has exactly one family-option row
 * per side, and a recipe without sides has none. Ingredient rows are checked
 * first, so a recipe that breaks both rules reports its ingredient rows.
 */
function calculationFor(
	recipe: CanonicalRecipe,
	nutrition: NutritionRegistry,
): Calculation {
	const rows = rowsFor(nutrition.recipes, recipe.id);
	if (rows === undefined) {
		throw new RecipeLibraryError({
			kind: "missing-ingredient-rows",
			recipeId: recipe.id,
		});
	}
	requireOneToOne(
		recipe.id,
		"mismatched-ingredient-rows",
		rows,
		recipe.ingredients,
	);

	const sideRows = rowsFor(nutrition.familyOptions, recipe.id);
	if (sideRows === undefined && recipe.familyOptions.length > 0) {
		throw new RecipeLibraryError({
			kind: "missing-family-option-rows",
			recipeId: recipe.id,
		});
	}
	const familyRows = sideRows ?? [];
	requireOneToOne(
		recipe.id,
		"mismatched-family-option-rows",
		familyRows,
		recipe.familyOptions,
	);
	return { nutrients: nutrition.nutrients, rows, familyRows };
}

/**
 * The published library. Stale nutrition rows fail first. Then, recipe by
 * recipe in canonical order: operation equipment is checked, each weightRef
 * gains the weightReference it names (the weightRef stays), the recipe's own
 * nutrition rows are attached, and the recipe must pass the publication
 * boundary.
 */
export function contextualizeRecipes(
	library: CanonicalLibrary,
	weights: WeightRegistry,
	nutrition: NutritionRegistry,
): RecipeLibrary {
	requireNoStaleRows(library, nutrition);
	const references = new Map(
		weights.references.map((reference) => [reference.id, reference]),
	);

	const publish = (canonical: CanonicalRecipe): Recipe => {
		const recipe = requireOperationEquipment(canonical);
		/** The record plus the reference its weightRef names, if it names one. */
		const weigh = <Linked extends { readonly weightRef?: string }>(
			record: Linked,
		): Linked | (Linked & { readonly weightReference: WeightReference }) => {
			const { weightRef } = record;
			if (weightRef === undefined) return record;
			const weightReference = references.get(weightRef);
			if (weightReference === undefined) {
				throw new RecipeLibraryError({
					kind: "unknown-weight-reference",
					recipeId: recipe.id,
					weightRef,
				});
			}
			return { ...record, weightReference };
		};
		const resolveIngredient = (ingredient: CanonicalIngredient): Ingredient => {
			const weighed = weigh(ingredient);
			// Overwriting the existing key keeps the canonical key order.
			return ingredient.alternatives === undefined
				? weighed
				: { ...weighed, alternatives: ingredient.alternatives.map(weigh) };
		};
		return requirePublishedRecipe({
			...recipe,
			ingredients: recipe.ingredients.map(resolveIngredient),
			familyOptions: recipe.familyOptions.map(weigh),
			calculation: calculationFor(recipe, nutrition),
		});
	};
	return { ...library, recipes: library.recipes.map(publish) };
}
