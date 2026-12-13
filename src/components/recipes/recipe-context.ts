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
	WeightRegistry,
} from "./types.ts";

/**
 * Rows name each record once, and every record has exactly one row. Row order
 * is the registry's own: the published calculation keeps it.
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
	)
		throw new RecipeLibraryError({ kind, recipeId });
}

/**
 * Each recipe's measured rows. Every recipe has ingredient rows; family rows
 * exist exactly for recipes with optional sides. Rows for a recipe the
 * library does not hold are stale data, never ignored.
 */
function nutritionResolver(
	library: CanonicalLibrary,
	nutrition: NutritionRegistry,
): (recipe: CanonicalRecipe) => Calculation {
	const ingredientRows = new Map(Object.entries(nutrition.recipes));
	const familyRows = new Map(Object.entries(nutrition.familyOptions));
	const recipeIds = new Set(library.recipes.map((recipe) => recipe.id));
	for (const recipeId of [...ingredientRows.keys(), ...familyRows.keys()])
		if (!recipeIds.has(recipeId))
			throw new RecipeLibraryError({
				kind: "rows-for-unknown-recipe",
				recipeId,
			});

	const sideRowsFor = (recipe: CanonicalRecipe): readonly NutritionRow[] => {
		const rows = familyRows.get(recipe.id);
		if (rows !== undefined) return rows;
		if (recipe.familyOptions.length > 0)
			throw new RecipeLibraryError({
				kind: "missing-family-option-rows",
				recipeId: recipe.id,
			});
		// A recipe without optional sides measures none.
		return [];
	};

	return (recipe) => {
		const rows = ingredientRows.get(recipe.id);
		if (rows === undefined)
			throw new RecipeLibraryError({
				kind: "missing-ingredient-rows",
				recipeId: recipe.id,
			});
		const sideRows = sideRowsFor(recipe);
		requireOneToOne(
			recipe.id,
			"mismatched-ingredient-rows",
			rows,
			recipe.ingredients,
		);
		requireOneToOne(
			recipe.id,
			"mismatched-family-option-rows",
			sideRows,
			recipe.familyOptions,
		);
		return { nutrients: nutrition.nutrients, rows, familyRows: sideRows };
	};
}

/**
 * The published library: each canonical recipe, once its operation equipment
 * is checked, with its weight references and nutrition rows attached, and only
 * if it passes the publication boundary.
 */
export function contextualizeRecipes(
	library: CanonicalLibrary,
	weights: WeightRegistry,
	nutrition: NutritionRegistry,
): RecipeLibrary {
	const references = new Map(
		weights.references.map((reference) => [reference.id, reference]),
	);
	const calculate = nutritionResolver(library, nutrition);

	const publish = (canonical: CanonicalRecipe): Recipe => {
		const recipe = requireOperationEquipment(canonical);
		/** Replaces a record's weightRef link with the reference it names. */
		const weigh = <Linked extends { readonly weightRef?: string }>({
			weightRef,
			...record
		}: Linked) => {
			if (weightRef === undefined) return record;
			const weightReference = references.get(weightRef);
			if (weightReference === undefined)
				throw new RecipeLibraryError({
					kind: "unknown-weight-reference",
					recipeId: recipe.id,
					weightRef,
				});
			return { ...record, weightReference };
		};
		const resolveIngredient = (ingredient: CanonicalIngredient): Ingredient => {
			const { alternatives, ...weighed } = weigh(ingredient);
			return alternatives === undefined
				? weighed
				: { ...weighed, alternatives: alternatives.map(weigh) };
		};
		return requirePublishedRecipe({
			...recipe,
			ingredients: recipe.ingredients.map(resolveIngredient),
			familyOptions: recipe.familyOptions.map(weigh),
			calculation: calculate(recipe),
		});
	};
	return { ...library, recipes: library.recipes.map(publish) };
}
