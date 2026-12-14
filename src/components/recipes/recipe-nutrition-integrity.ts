// The rules that keep a recipe's recorded nutrition derived from its current
// ingredients: every snapshot a nutrition model took still matches the
// ingredient it measured, each estimated macro is the per-serving total of the
// rows, and net carbs follow from carbs, fiber and erythritol. A recipe edit
// that skips reconcile-nutrition breaks one of them and fails the build.
import { BASE_SERVINGS } from "./constants.js";
import { RecipeLibraryError } from "./recipe-library-error.js";
import type {
	Calculation,
	CanonicalRecipe,
	NutritionEstimate,
} from "./types.js";

type IngredientSnapshot = NutritionEstimate["ingredientSnapshot"][number];
type MacroKey = NutritionEstimate["estimatedMacroFields"][number];

// Recorded values are rounded from sums of products; 1e-6 absorbs float error only.
const TOLERANCE = 1e-6;
const close = (a: number, b: number): boolean => Math.abs(a - b) <= TOLERANCE;

function estimateOf(recipe: CanonicalRecipe): NutritionEstimate {
	const estimate =
		recipe.sourceRecipe?.nutritionEstimate ?? recipe.nutritionEstimate;
	if (estimate === undefined)
		throw new RecipeLibraryError({
			kind: "missing-nutrition-estimate",
			recipeId: recipe.id,
		});
	return estimate;
}

function requireFreshSnapshots(
	recipe: CanonicalRecipe,
	estimate: NutritionEstimate,
	calculation: Calculation,
): void {
	const stale = (ingredientId: string): never => {
		throw new RecipeLibraryError({
			kind: "stale-ingredient-snapshot",
			recipeId: recipe.id,
			ingredientId,
		});
	};
	if (estimate.ingredientSnapshot.length !== recipe.ingredients.length)
		stale(recipe.ingredients[0]?.id ?? recipe.id);
	recipe.ingredients.forEach((ingredient, index) => {
		const snapshot: IngredientSnapshot | undefined =
			estimate.ingredientSnapshot[index];
		if (
			snapshot?.id !== ingredient.id ||
			snapshot.name !== ingredient.name ||
			snapshot.amount !== ingredient.amount ||
			snapshot.unit !== ingredient.unit ||
			snapshot.state !== ingredient.state
		)
			stale(ingredient.id);
	});
	const measured = [
		...calculation.rows.map((row) => ({
			row,
			record: recipe.ingredients.find((item) => item.id === row.ingredientId),
		})),
		...calculation.familyRows.map((row) => {
			const option = recipe.familyOptions.find(
				(item) => item.id === row.ingredientId,
			);
			return {
				row,
				record: option && { ...option, name: option.ingredientName },
			};
		}),
	];
	for (const { row, record } of measured) {
		const snapshot = row.ingredientSnapshot;
		if (
			record === undefined ||
			(snapshot.name !== undefined && snapshot.name !== record.name) ||
			snapshot.amount !== record.amount ||
			snapshot.unit !== record.unit ||
			snapshot.state !== record.state
		)
			stale(row.ingredientId);
	}
}

function requireRowTotals(
	recipe: CanonicalRecipe,
	estimate: NutritionEstimate,
	calculation: Calculation,
): void {
	const fields = estimate.estimatedMacroFields.filter(
		(field): field is Exclude<MacroKey, "net_carbs_g"> =>
			field !== "net_carbs_g" &&
			!(estimate.publisherBaselineFields ?? []).includes(field),
	);
	for (const field of fields) {
		let total = 0;
		for (const row of calculation.rows) {
			const per100g = row.macros[field];
			if (typeof per100g !== "number" || !Number.isFinite(per100g))
				throw new RecipeLibraryError({
					kind: "macro-total-mismatch",
					recipeId: recipe.id,
					field,
				});
			total += (per100g * row.grams) / 100;
		}
		const recorded = recipe.nutrition[field];
		if (recorded === undefined || !close(total / BASE_SERVINGS, recorded))
			throw new RecipeLibraryError({
				kind: "macro-total-mismatch",
				recipeId: recipe.id,
				field,
			});
	}
}

function requireNetCarbs(recipe: CanonicalRecipe): void {
	const { carbs_g, fiber_g, net_carbs_g, erythritol_g } = recipe.nutrition;
	if (!close(net_carbs_g, Math.max(0, carbs_g - fiber_g - (erythritol_g ?? 0))))
		throw new RecipeLibraryError({
			kind: "inconsistent-net-carbs",
			recipeId: recipe.id,
		});
}

/** Throws a RecipeLibraryError when the recipe's nutrition no longer follows from its rows. */
export function requireDerivedNutrition(
	recipe: CanonicalRecipe,
	calculation: Calculation,
): void {
	const estimate = estimateOf(recipe);
	requireFreshSnapshots(recipe, estimate, calculation);
	requireRowTotals(recipe, estimate, calculation);
	requireNetCarbs(recipe);
}
