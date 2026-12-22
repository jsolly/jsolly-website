// The published library from the three canonical registries. Pure: callers
// parse the registries and bind the result at their entry point; a broken
// link throws a RecipeLibraryError, and an unbalanced cooking flow an Error.
import { requireOperationEquipment } from "./flow-equipment.js";
import { RecipeLibraryError } from "./recipe-library-error.js";
import { requireDerivedNutrition } from "./recipe-nutrition-integrity.js";
import { requirePublishedRecipe } from "./recipe-publication.js";
import { validateFlow } from "./trn-logic.js";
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
} from "./types.js";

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
	/** What the rows measure, as the message names them: "ingredients". */
	records: "ingredients" | "optional sides",
	rows: readonly NutritionRow[],
	measured: readonly { readonly id: string }[],
): void {
	const rowIds = new Set(rows.map((row) => row.ingredientId));
	if (
		rowIds.size !== rows.length ||
		rows.length !== measured.length ||
		!measured.every((record) => rowIds.has(record.id))
	) {
		throw new RecipeLibraryError(
			`Recipe ${recipeId} has nutrition rows that do not match its ${records} one to one`,
		);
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
			throw new RecipeLibraryError(
				`Recipe ${recipeId} has nutrition rows but is not in the library`,
			);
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
		throw new RecipeLibraryError(
			`Recipe ${recipe.id} has no ingredient nutrition rows`,
		);
	}
	requireOneToOne(recipe.id, "ingredients", rows, recipe.ingredients);

	const sideRows = rowsFor(nutrition.familyOptions, recipe.id);
	if (sideRows === undefined && recipe.familyOptions.length > 0) {
		throw new RecipeLibraryError(
			`Recipe ${recipe.id} has optional sides but no family-option nutrition rows`,
		);
	}
	const familyRows = sideRows ?? [];
	requireOneToOne(
		recipe.id,
		"optional sides",
		familyRows,
		recipe.familyOptions,
	);
	return { nutrients: nutrition.nutrients, rows, familyRows };
}

type References = ReadonlyMap<string, WeightReference>;

/** A record whose weightRef, when it has one, also carries the reference it names. */
type Weighed<Linked> = Linked & { readonly weightReference?: WeightReference };

/**
 * The record plus the weight reference its weightRef names. A record without
 * a weightRef comes back unchanged; one naming a reference the registry does
 * not hold throws, citing the recipe the record belongs to.
 */
function weigh<Linked extends { readonly weightRef?: string }>(
	references: References,
	recipeId: string,
	record: Linked,
): Weighed<Linked> {
	const { weightRef } = record;
	if (weightRef === undefined) return record;
	const weightReference = references.get(weightRef);
	if (weightReference === undefined) {
		throw new RecipeLibraryError(
			`Recipe ${recipeId} names a weight reference the registry does not hold: ${weightRef}`,
		);
	}
	return { ...record, weightReference };
}

/** One ingredient, weighed along with each of its alternatives. */
function weighIngredient(
	references: References,
	recipeId: string,
	ingredient: CanonicalIngredient,
): Ingredient {
	const weighed = weigh(references, recipeId, ingredient);
	if (ingredient.alternatives === undefined) return weighed;
	// Overwriting the existing key keeps the canonical key order.
	return {
		...weighed,
		alternatives: ingredient.alternatives.map((alternative) =>
			weigh(references, recipeId, alternative),
		),
	};
}

/**
 * One published recipe: its cooking flow and operation equipment checked, its own nutrition
 * rows attached once its recorded nutrition follows from them, every weightRef
 * weighed (the weightRef stays), and the result passed through the
 * publication boundary.
 */
function publish(
	canonical: CanonicalRecipe,
	references: References,
	nutrition: NutritionRegistry,
): Recipe {
	const recipe = requireOperationEquipment(canonical);
	validateFlow(recipe);
	const calculation = calculationFor(recipe, nutrition);
	requireDerivedNutrition(recipe, calculation);
	return requirePublishedRecipe({
		...recipe,
		ingredients: recipe.ingredients.map((ingredient) =>
			weighIngredient(references, recipe.id, ingredient),
		),
		familyOptions: recipe.familyOptions.map((option) =>
			weigh(references, recipe.id, option),
		),
		calculation,
	});
}

/**
 * The published library. Stale nutrition rows fail first; then each recipe is
 * published in canonical order, and the first broken rule throws.
 */
export function contextualizeRecipes(
	library: CanonicalLibrary,
	weights: WeightRegistry,
	nutrition: NutritionRegistry,
): RecipeLibrary {
	requireNoStaleRows(library, nutrition);
	const references: References = new Map(
		weights.references.map((reference) => [reference.id, reference]),
	);
	return {
		...library,
		recipes: library.recipes.map((recipe) =>
			publish(recipe, references, nutrition),
		),
	};
}
