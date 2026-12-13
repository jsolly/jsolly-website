// The published library from the three canonical registries. Pure: callers
// parse the registries (recipe-schema.server.ts) and bind the result once
// (recipe-data.server.ts); every rule here fails on a broken link.
import { validateOperationEquipment } from "./flow-equipment.ts";
import { requirePublishedRecipe } from "./recipe-publication.ts";
import type {
	Alternative,
	Calculation,
	CanonicalFamilyOption,
	CanonicalIngredient,
	CanonicalLibrary,
	CanonicalRecipe,
	FamilyOption,
	Ingredient,
	NutritionRegistry,
	NutritionRow,
	RecipeLibrary,
	WeightReference,
	WeightRegistry,
} from "./types.ts";

/** Attaches registry weight references to the records that name a weightRef. */
interface WeightContext {
	readonly ingredient: (ingredient: CanonicalIngredient) => Ingredient;
	readonly familyOption: (option: CanonicalFamilyOption) => FamilyOption;
}

function weightContext(weights: WeightRegistry): WeightContext {
	const references = new Map(
		weights.references.map((reference) => [reference.id, reference]),
	);
	const lookup = (item: {
		readonly weightRef?: string;
	}): { readonly weightReference?: WeightReference } => {
		if (item.weightRef === undefined) return {};
		const weightReference = references.get(item.weightRef);
		if (!weightReference)
			throw new Error(`Unknown ingredient weight reference: ${item.weightRef}`);
		return { weightReference };
	};
	return {
		ingredient: (ingredient) => ({
			...ingredient,
			...lookup(ingredient),
			...(ingredient.alternatives
				? {
						alternatives: ingredient.alternatives.map(
							(alternative): Alternative => ({
								...alternative,
								...lookup(alternative),
							}),
						),
					}
				: {}),
		}),
		familyOption: (option) => ({ ...option, ...lookup(option) }),
	};
}

/** Every row names one record, and every record has exactly one row. */
function requireOneRowEach(
	recipeId: string,
	kind: "ingredient" | "family option",
	rows: readonly NutritionRow[],
	records: readonly { readonly id: string }[],
): readonly NutritionRow[] {
	const rowIds = new Set(rows.map((row) => row.ingredientId));
	if (
		rowIds.size !== rows.length ||
		rows.length !== records.length ||
		!records.every((record) => rowIds.has(record.id))
	)
		throw new Error(
			`Nutrition rows for recipe ${recipeId} do not match its ${kind}s one to one`,
		);
	return rows;
}

/**
 * Each recipe's measured rows. Every recipe has ingredient rows; family rows
 * exist exactly for recipes with optional sides. Rows for a recipe the
 * library does not hold are stale data, never ignored.
 */
function nutritionContext(
	library: CanonicalLibrary,
	nutrition: NutritionRegistry,
): (recipe: CanonicalRecipe) => Calculation {
	const ingredientRows = new Map(Object.entries(nutrition.recipes));
	const familyRows = new Map(Object.entries(nutrition.familyOptions));
	const recipeIds = new Set(library.recipes.map((recipe) => recipe.id));
	for (const id of [...ingredientRows.keys(), ...familyRows.keys()])
		if (!recipeIds.has(id))
			throw new Error(`Nutrition rows for unknown recipe ${id}`);

	const sideRows = (recipe: CanonicalRecipe): readonly NutritionRow[] => {
		const rows = familyRows.get(recipe.id);
		if (rows)
			return requireOneRowEach(
				recipe.id,
				"family option",
				rows,
				recipe.familyOptions,
			);
		if (recipe.familyOptions.length)
			throw new Error(
				`Missing family-option nutrition rows for recipe ${recipe.id}`,
			);
		return [];
	};
	return (recipe) => {
		const rows = ingredientRows.get(recipe.id);
		if (!rows)
			throw new Error(`Missing nutrition rows for recipe ${recipe.id}`);
		return {
			nutrients: nutrition.nutrients,
			rows: requireOneRowEach(
				recipe.id,
				"ingredient",
				rows,
				recipe.ingredients,
			),
			familyRows: sideRows(recipe),
		};
	};
}

/**
 * The published library: each canonical recipe with its own weight references
 * and nutrition rows, after its operation equipment is checked, and only if it
 * passes the publication boundary.
 */
export function contextualizeRecipes(
	library: CanonicalLibrary,
	weights: WeightRegistry,
	nutrition: NutritionRegistry,
): RecipeLibrary {
	for (const recipe of library.recipes) validateOperationEquipment(recipe);
	const weighed = weightContext(weights);
	const calculation = nutritionContext(library, nutrition);
	return {
		...library,
		recipes: library.recipes.map((recipe) =>
			requirePublishedRecipe({
				...recipe,
				ingredients: recipe.ingredients.map(weighed.ingredient),
				familyOptions: recipe.familyOptions.map(weighed.familyOption),
				calculation: calculation(recipe),
			}),
		),
	};
}
