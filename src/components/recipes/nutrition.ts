import { BASE_SERVINGS, FLUID_OUNCE_ML } from "./constants.ts";
import type {
	NutrientDefinition,
	NutritionRow,
	RecipeNutrition,
	RecipeType,
	RowMacros,
	ScaleMode,
} from "./types.ts";

/** An ingredient a measured nutrition row scales with. */
export interface ScalableIngredient {
	readonly id: string;
	readonly amount: number;
	readonly scale?: ScaleMode;
}
/** The amount of an ingredient at a serving count; recipe-logic.ts ingredientAmount in production. */
export type ScaledAmount = (
	ingredient: ScalableIngredient,
	servings: number,
) => number;
/** A measured row: edible grams in the four-serving batch and per-100 g composition. */
type MeasuredRow = Pick<
	NutritionRow,
	| "ingredientId"
	| "grams"
	| "macros"
	| "nutrients"
	| "omega3RecordedGramsPer100g"
>;
/** What nutrition reads from a recipe: its recorded macros and, when measured, its rows. */
export interface NutritionSubject {
	readonly id: string;
	readonly type: RecipeType;
	readonly nutrition: RecipeNutrition;
	readonly ingredients: readonly ScalableIngredient[];
	readonly estimatedYieldMl?: number;
	readonly calculation?: {
		readonly rows: readonly MeasuredRow[];
		readonly nutrients?: readonly NutrientDefinition[];
		readonly familyRows?: readonly MeasuredRow[];
	};
}
/** Per-serving macros at a serving count; null where an observation is missing. */
export interface ServingNutrition {
	readonly kcal: number | null;
	readonly protein_g: number | null;
	readonly carbs_g: number | null;
	readonly fiber_g: number | null;
	readonly net_carbs_g: number | null;
	readonly erythritol_g?: number | null;
	readonly fat_g: number | null;
}
export interface DailyNutrient extends NutrientDefinition {
	/** Per serving or smoothie glass; null when a measured row lacks the nutrient. */
	readonly amount: number | null;
	readonly percent: number | null;
}

type Mutable<Shape> = { -readonly [Key in keyof Shape]: Shape[Key] };

const ROW_MACROS: readonly (keyof RowMacros)[] = [
	"kcal",
	"protein_g",
	"carbs_g",
	"fiber_g",
	"erythritol_g",
];
const SMOOTHIE_GLASS_ML = 8 * FLUID_OUNCE_ML;

const finite = (value: number | null | undefined): value is number =>
	typeof value === "number" && Number.isFinite(value);

function contributionFactor(
	recipe: NutritionSubject,
	row: MeasuredRow,
	servings: number,
	scaledAmount: ScaledAmount,
): number {
	const ingredient = recipe.ingredients.find(
		(item) => item.id === row.ingredientId,
	);
	if (!ingredient || !finite(ingredient.amount) || ingredient.amount <= 0) {
		throw new Error(
			`Invalid nutrition ingredient link: ${recipe.id}/${row.ingredientId}`,
		);
	}
	return scaledAmount(ingredient, servings) / ingredient.amount;
}

function glassesPerBatch(recipe: NutritionSubject): number {
	if (!finite(recipe.estimatedYieldMl) || recipe.estimatedYieldMl <= 0) {
		throw new Error(`Missing smoothie yield: ${recipe.id}`);
	}
	return recipe.estimatedYieldMl / SMOOTHIE_GLASS_ML;
}

/** Total fat follows the same measured ingredient model as energy and macros. */
function fatNutrition(
	recipe: NutritionSubject,
	servings: number,
	scaledAmount: ScaledAmount,
): number | null {
	const rows = recipe.calculation?.rows ?? [];
	const measured = rows.flatMap((row) => {
		const fat = row.nutrients.fat;
		return finite(fat) ? [{ row, fat }] : [];
	});
	if (rows.length === 0 || measured.length < rows.length) return null;
	return (
		measured.reduce(
			(total, { row, fat }) =>
				total +
				((fat * row.grams) / 100) *
					contributionFactor(recipe, row, servings, scaledAmount),
			0,
		) / servings
	);
}

// Four-serving estimates are reconciled from the model at migration/refresh time.
// Only nonlinear ingredients change a per-serving estimate when the batch changes.
export function macroNutrition(
	recipe: NutritionSubject,
	servings: number,
	scaledAmount: ScaledAmount,
): ServingNutrition {
	const result: Mutable<ServingNutrition> = {
		...recipe.nutrition,
		fat_g: fatNutrition(recipe, servings, scaledAmount),
	};
	for (const row of recipe.calculation?.rows ?? []) {
		const adjustment =
			contributionFactor(recipe, row, servings, scaledAmount) -
			servings / BASE_SERVINGS;
		if (Math.abs(adjustment) < 1e-12) continue;
		for (const key of ROW_MACROS) {
			const current = result[key];
			if (!finite(current)) continue;
			const per100g = row.macros[key] ?? (key === "erythritol_g" ? 0 : null);
			result[key] = finite(per100g)
				? current + (((per100g * row.grams) / 100) * adjustment) / servings
				: null;
		}
	}
	const { carbs_g: carbs, fiber_g: fiber, erythritol_g: erythritol } = result;
	result.net_carbs_g =
		finite(carbs) && finite(fiber)
			? Math.max(0, carbs - fiber - (erythritol ?? 0))
			: null;
	return result;
}

/** A selected family starch is one additional diner portion, never batch-scaled. */
export function familyFat(
	recipe: NutritionSubject,
	choiceId: string,
): number | null {
	const row = recipe.calculation?.familyRows?.find(
		(item) => item.ingredientId === choiceId,
	);
	const fat = row?.nutrients.fat;
	return row && finite(fat) ? (fat * row.grams) / 100 : null;
}

export function dailyNutrition(
	recipe: NutritionSubject,
	servings: number,
	scaledAmount: ScaledAmount,
): DailyNutrient[] {
	const rows = recipe.calculation?.rows ?? [];
	return (recipe.calculation?.nutrients ?? []).map((nutrient) => {
		let total = 0;
		let observed = rows.length > 0;
		for (const row of rows) {
			const per100g = row.nutrients[nutrient.key];
			if (!finite(per100g)) {
				observed = false;
				continue;
			}
			const factor = contributionFactor(recipe, row, servings, scaledAmount);
			total += (((per100g * row.grams) / 100) * factor) / servings;
		}
		// Fat repeats the macro model's own sum, so both report the same value.
		if (nutrient.key === "fat" && observed) {
			total = fatNutrition(recipe, servings, scaledAmount) ?? total;
		}
		if (recipe.type === "smoothie") {
			if (!finite(recipe.estimatedYieldMl) || recipe.estimatedYieldMl <= 0) {
				observed = false;
			} else {
				total *= BASE_SERVINGS / glassesPerBatch(recipe);
			}
		}
		return {
			...nutrient,
			amount: observed ? total : null,
			percent: observed
				? Math.round((total / nutrient.dailyValue) * 100)
				: null,
		};
	});
}

export function nutrientAmount(value: number | null): string {
	if (value === null) return "—";
	if (value === 0) return "0";
	if (value < 0.1) return "<0.1";
	return value < 10
		? String(Math.round(value * 10) / 10)
		: String(Math.round(value));
}

// Count recorded omega-3 observations only; unobserved fatty acids cannot qualify a recipe.
export function recordedOmega3(
	recipe: NutritionSubject,
	servings: number,
	scaledAmount: ScaledAmount,
): number {
	let total = 0;
	for (const row of recipe.calculation?.rows ?? []) {
		const factor = contributionFactor(recipe, row, servings, scaledAmount);
		total +=
			((((row.omega3RecordedGramsPer100g || 0) * row.grams) / 100) * factor) /
			servings;
	}
	return recipe.type === "smoothie"
		? (total * BASE_SERVINGS) / glassesPerBatch(recipe)
		: total;
}
