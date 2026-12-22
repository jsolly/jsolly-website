// Pure calculations for the meal library. Recipe ingredient amounts are for
// BASE_SERVINGS (four) adults.
import {
	BASE_SERVINGS,
	type dietaryLabels,
	KETO_NET_CARBS_MAX,
} from "./constants.js";
import { ingredientGrams, type Measurable } from "./ingredient-units.js";
import {
	familyFat,
	glassesPerBatch,
	ingredientAmount,
	macroNutrition,
	type NutritionSubject,
	type ScalableIngredient,
	type ServingNutrition,
} from "./nutrition.js";
import type {
	CanonicalIngredient,
	MacroProfile,
	RecipeType,
	ServingChoice,
} from "./types.js";

/** An optional side's own macros plus its measured fat, for one diner. */
export interface SideNutrition extends MacroProfile {
	readonly fat_g: number | null;
}
/** What sideNutrition reads: the recipe's measured rows and its side choices. */
interface SideSubject extends NutritionSubject {
	readonly familyOptions: readonly {
		readonly id: string;
		readonly nutrition: MacroProfile;
	}[];
}

const finite = (value: number | null | undefined): value is number =>
	typeof value === "number" && Number.isFinite(value);

/** Smoothie volumes are explicit estimates, separate from the canonical per-recipe-portion macros. */
function smoothieGlassNutrition(recipe: NutritionSubject): ServingNutrition {
	const glasses = glassesPerBatch(recipe);
	const batch = macroNutrition(recipe, BASE_SERVINGS);
	const perGlass = (value: number | null | undefined) =>
		finite(value) ? (value * BASE_SERVINGS) / glasses : null;
	return {
		kcal: perGlass(batch.kcal),
		protein_g: perGlass(batch.protein_g),
		fat_g: perGlass(batch.fat_g),
		carbs_g: perGlass(batch.carbs_g),
		fiber_g: perGlass(batch.fiber_g),
		net_carbs_g: perGlass(batch.net_carbs_g),
		...(batch.erythritol_g === undefined
			? {}
			: { erythritol_g: perGlass(batch.erythritol_g) }),
	};
}
/** The nutrition a recipe shows: per serving for a meal, per 8 fl oz glass for a smoothie. */
export function displayNutrition(
	recipe: NutritionSubject,
	servings: ServingChoice = BASE_SERVINGS,
): ServingNutrition {
	return recipe.type === "smoothie"
		? smoothieGlassNutrition(recipe)
		: macroNutrition(recipe, servings);
}
/** Classification always uses the base meal's four-serving portion or smoothie glass. */
export function dietaryClass(
	recipe: NutritionSubject,
): keyof typeof dietaryLabels {
	const netCarbs = displayNutrition(recipe).net_carbs_g;
	if (!finite(netCarbs)) {
		throw new Error(`${recipe.id}: net carbohydrate estimate is required`);
	}
	return netCarbs <= KETO_NET_CARBS_MAX ? "keto" : "nonketo";
}

/** Optional sides are selected explicitly; missing or stale choices mean no side. */
export function selectedSide<Option extends { readonly id: string }>(
	recipe: { readonly familyOptions: readonly Option[] },
	choiceId?: string,
): Option | undefined {
	return recipe.familyOptions.find((option) => option.id === choiceId);
}

export function nutritionHeading(recipe: { readonly type: RecipeType }) {
	return recipe.type === "smoothie"
		? "Nutrition per 8 fl oz (237 mL) glass"
		: "Nutrition per serving";
}
export function nutritionPortionLabel(
	recipe: { readonly type: RecipeType },
	servings: ServingChoice,
): string {
	return recipe.type === "smoothie"
		? "per estimated 8 fl oz (237 mL) glass"
		: `per serving (1/${servings} of prepared batch)`;
}
/** One explicitly chosen side portion, independently of the base meal or diner count. */
export function sideNutrition(
	recipe: SideSubject,
	choiceId?: string,
): SideNutrition | null {
	const option = selectedSide(recipe, choiceId);
	return option
		? { ...option.nutrition, fat_g: familyFat(recipe, option.id) }
		: null;
}

/** Package counts are shopping estimates; recipe weights remain the measured target. */
export function purchaseNote(
	ingredient: Measurable &
		ScalableIngredient &
		Pick<CanonicalIngredient, "package">,
	servings: ServingChoice,
): string {
	const pack = ingredient.package;
	if (!pack || !finite(pack.grams) || pack.grams <= 0) return "";
	const amount = ingredientGrams(
		ingredient,
		ingredientAmount(ingredient, servings),
	);
	const count = Math.ceil(amount / pack.grams - 1e-10);
	return pack.drained
		? `About ${count} × ${pack.label}, assuming ~${pack.grams} g drained per can; check actual yield.`
		: `Buy ${count} × ${pack.label}; measure out the required weight.`;
}

/** Use the upper end of the documented elapsed-time estimate. */
export function totalTimeLabel(
	recipe: { readonly totalMax: number },
	servings: ServingChoice,
): string {
	return `${recipe.totalMax} min${servings > BASE_SERVINGS ? " / base batch" : ""}`;
}
