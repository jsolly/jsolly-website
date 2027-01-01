// Keto sides listed on a recipe: one person's portion, with net carbs taken
// from a USDA row the nutrition registry already holds. familyOptions stay the
// optional shared-table starches and are not these sides.
import { RecipeLibraryError } from "./recipe-library-error.js";
import type {
	CanonicalRecipe,
	CanonicalSide,
	MacroProfile,
	NutritionRegistry,
	NutritionRow,
	RowMacros,
} from "./types.js";

const TOLERANCE = 1e-6;
const close = (a: number, b: number): boolean => Math.abs(a - b) <= TOLERANCE;
const PORK = /\b(?:pork|ham|bacon|prosciutto|pancetta)\b/iu;
const TURKEY_BACON = /\bturkey bacon\b/iu;

const finite = (value: number | null | undefined): value is number =>
	typeof value === "number" && Number.isFinite(value);

/** One side's macros from its per-100 g USDA macros and gram portion. */
function sideNutritionFromMacros(
	macros: RowMacros,
	grams: number,
): MacroProfile | undefined {
	const scaled = (key: "kcal" | "protein_g" | "carbs_g" | "fiber_g") => {
		const per100g = macros[key];
		return finite(per100g) ? (per100g * grams) / 100 : undefined;
	};
	const kcal = scaled("kcal");
	const protein_g = scaled("protein_g");
	const carbs_g = scaled("carbs_g");
	const fiber_g = scaled("fiber_g");
	if (
		kcal === undefined ||
		protein_g === undefined ||
		carbs_g === undefined ||
		fiber_g === undefined
	) {
		return undefined;
	}
	return {
		kcal,
		protein_g,
		carbs_g,
		fiber_g,
		net_carbs_g: Math.max(0, carbs_g - fiber_g),
	};
}

function rowsOf(nutrition: NutritionRegistry): readonly NutritionRow[] {
	return [
		...Object.values(nutrition.recipes).flat(),
		...Object.values(nutrition.familyOptions).flat(),
	];
}

function macrosForSide(
	side: CanonicalSide,
	rows: readonly NutritionRow[],
): RowMacros {
	const matches = rows.filter(
		(row) => row.source === side.source || row.fdcId === side.fdcId,
	);
	const [first] = matches;
	if (first === undefined) {
		throw new RecipeLibraryError(
			`Side ${side.id} has no nutrition row for ${side.source}`,
		);
	}
	for (const row of matches) {
		if (
			row.macros.kcal !== first.macros.kcal ||
			row.macros.protein_g !== first.macros.protein_g ||
			row.macros.carbs_g !== first.macros.carbs_g ||
			row.macros.fiber_g !== first.macros.fiber_g
		) {
			throw new RecipeLibraryError(
				`Side ${side.id} matches nutrition rows with different macros`,
			);
		}
	}
	return first.macros;
}

function requireSide(
	recipeId: string,
	side: CanonicalSide,
	rows: readonly NutritionRow[],
): void {
	const text = `${side.name} ${side.notes}`;
	if (PORK.test(text) && !TURKEY_BACON.test(text)) {
		throw new RecipeLibraryError(
			`Recipe ${recipeId} lists a pork side: ${side.id}`,
		);
	}
	if (side.name.trim() === "" || side.notes.trim() === "") {
		throw new RecipeLibraryError(
			`Recipe ${recipeId} has a side without a name or notes: ${side.id}`,
		);
	}
	const expected = sideNutritionFromMacros(
		macrosForSide(side, rows),
		side.amount,
	);
	if (expected === undefined) {
		throw new RecipeLibraryError(
			`Recipe ${recipeId} has a side whose carb count cannot be sourced: ${side.id}`,
		);
	}
	const recorded = side.nutrition;
	if (
		!close(recorded.kcal, expected.kcal) ||
		!close(recorded.protein_g, expected.protein_g) ||
		!close(recorded.carbs_g, expected.carbs_g) ||
		!close(recorded.fiber_g, expected.fiber_g) ||
		!close(recorded.net_carbs_g, expected.net_carbs_g)
	) {
		throw new RecipeLibraryError(
			`Recipe ${recipeId} records side nutrition other than its USDA portion: ${side.id}`,
		);
	}
}

/**
 * Published keto recipes must list at least one sourced side. Sides on a
 * non-keto recipe would be optional; the publication boundary currently
 * refuses every non-keto recipe.
 */
export function requireRecipeSides(
	recipe: CanonicalRecipe,
	nutrition: NutritionRegistry,
): void {
	if (recipe.sides.length === 0) {
		throw new RecipeLibraryError(`Recipe ${recipe.id} has no keto sides`);
	}
	const ids = new Set(recipe.sides.map((side) => side.id));
	if (ids.size !== recipe.sides.length) {
		throw new RecipeLibraryError(
			`Recipe ${recipe.id} lists the same side twice`,
		);
	}
	const rows = rowsOf(nutrition);
	for (const side of recipe.sides) requireSide(recipe.id, side, rows);
}
