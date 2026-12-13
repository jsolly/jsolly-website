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

/** A record whose weightRef link is replaced by the reference it names. */
type Weighed<Item> = Omit<Item, "weightRef"> & {
	readonly weightReference?: WeightReference;
};

/** Resolves one recipe's weightRef links against the weight registry. */
function weightResolver(weights: WeightRegistry) {
	const references = new Map(
		weights.references.map((reference) => [reference.id, reference]),
	);
	return (recipeId: string) =>
		<Item extends { readonly weightRef?: string }>({
			weightRef,
			...record
		}: Item): Weighed<Item> => {
			if (weightRef === undefined) return record;
			const weightReference = references.get(weightRef);
			if (!weightReference)
				throw new RecipeLibraryError(
					recipeId,
					"unknown-weight-reference",
					weightRef,
				);
			return { ...record, weightReference };
		};
}

/** Rows name each record once, and every record has exactly one row. */
function matchOneToOne(
	recipeId: string,
	kind: "mismatched-ingredient-rows" | "mismatched-family-option-rows",
	rows: readonly NutritionRow[],
	records: readonly { readonly id: string }[],
): readonly NutritionRow[] {
	const rowIds = new Set(rows.map((row) => row.ingredientId));
	if (
		rowIds.size !== rows.length ||
		rows.length !== records.length ||
		!records.every((record) => rowIds.has(record.id))
	)
		throw new RecipeLibraryError(recipeId, kind);
	return rows;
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
	for (const id of [...ingredientRows.keys(), ...familyRows.keys()])
		if (!recipeIds.has(id))
			throw new RecipeLibraryError(id, "rows-for-unknown-recipe");

	return (recipe) => {
		const rows = ingredientRows.get(recipe.id);
		if (!rows)
			throw new RecipeLibraryError(recipe.id, "missing-ingredient-rows");
		const sideRows = familyRows.get(recipe.id);
		if (!sideRows && recipe.familyOptions.length)
			throw new RecipeLibraryError(recipe.id, "missing-family-option-rows");
		return {
			nutrients: nutrition.nutrients,
			rows: matchOneToOne(
				recipe.id,
				"mismatched-ingredient-rows",
				rows,
				recipe.ingredients,
			),
			familyRows: matchOneToOne(
				recipe.id,
				"mismatched-family-option-rows",
				sideRows ?? [],
				recipe.familyOptions,
			),
		};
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
	const weigherFor = weightResolver(weights);
	const calculate = nutritionResolver(library, nutrition);

	const publish = (canonical: CanonicalRecipe): Recipe => {
		const recipe = requireOperationEquipment(canonical);
		const weigh = weigherFor(recipe.id);
		const resolveIngredient = (ingredient: CanonicalIngredient): Ingredient => {
			const { alternatives, ...weighed } = weigh(ingredient);
			return alternatives
				? { ...weighed, alternatives: alternatives.map(weigh) }
				: weighed;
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
