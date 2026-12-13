// Pure calculations for the meal library. Recipe ingredient amounts are for
// BASE_SERVINGS (four) adults.
import {
	BASE_SERVINGS,
	type dietaryLabels,
	FLUID_OUNCE_ML,
	KETO_NET_CARBS_MAX,
	SERVING_CHOICES,
} from "./constants.ts";
import {
	ingredientGrams,
	ingredientMeasure,
	type Measurable,
} from "./ingredient-units.ts";
import {
	familyFat,
	macroNutrition,
	type NutritionSubject,
	type ScalableIngredient,
	type ServingNutrition,
} from "./nutrition.ts";
import { UNIT_LABELS, validateSettings } from "./recipe-settings.mjs";
import type {
	CanonicalIngredient,
	MacroProfile,
	RecipeSettings,
	RecipeType,
	SettingsInput,
	UnitPreference,
} from "./types.ts";

/** An ingredient that is both measured for display and scaled by servings. */
export type ScaledMeasurable = Measurable & ScalableIngredient;
/** An optional side's own macros plus its measured fat, for one diner. */
export interface SideNutrition extends MacroProfile {
	readonly fat_g: number | null;
}
/** What sideNutrition reads: the recipe's measured rows and its side choices. */
export interface SideSubject extends NutritionSubject {
	readonly familyOptions: readonly {
		readonly id: string;
		readonly nutrition: MacroProfile;
	}[];
}

const finite = (value: number | null | undefined): value is number =>
	typeof value === "number" && Number.isFinite(value);
const isUnitPreference = (value: string): value is UnitPreference =>
	Object.hasOwn(UNIT_LABELS, value);

// Kitchen fractions, each with the glyph formatQuantity shows for it.
const FRACTION_GLYPHS: readonly (readonly [number, string])[] = [
	[0, ""],
	[1 / 8, "⅛"],
	[1 / 6, "⅙"],
	[1 / 4, "¼"],
	[1 / 3, "⅓"],
	[3 / 8, "⅜"],
	[1 / 2, "½"],
	[5 / 8, "⅝"],
	[2 / 3, "⅔"],
	[3 / 4, "¾"],
	[5 / 6, "⅚"],
	[7 / 8, "⅞"],
	[1, ""],
];

/**
 * Normalize reader settings. recipe-settings.mjs validates them as untyped
 * JavaScript; this narrows its result to the domain's serving and unit types.
 */
export function cookingSettings(input: SettingsInput = {}): RecipeSettings {
	const { servings, familyDiners, units } = validateSettings(input);
	const choice = SERVING_CHOICES.find((candidate) => candidate === servings);
	if (choice === undefined || !isUnitPreference(units)) {
		throw new Error(`Unsupported recipe settings: ${servings}, ${units}`);
	}
	return { servings: choice, familyDiners, units };
}

/** Use familiar fractions for kitchen measures; retain two decimals otherwise. */
export function formatQuantity(value: number): string {
	if (!finite(value)) return "—";
	if (value === 0) return "0";
	const sign = value < 0 ? "−" : "";
	const magnitude = Math.abs(value);
	if (magnitude >= 10) return sign + Number(magnitude.toFixed(2)).toString();
	const whole = Math.floor(magnitude + 1e-9);
	const remainder = magnitude - whole;
	const fraction = FRACTION_GLYPHS.find(
		([step]) => Math.abs(remainder - step) < 0.012,
	);
	if (!fraction) return sign + Number(magnitude.toFixed(2)).toString();
	const [decimal, glyph] = fraction;
	const integer = whole + (decimal === 1 ? 1 : 0);
	return (
		sign + (glyph ? `${integer ? `${integer} ` : ""}${glyph}` : String(integer))
	);
}

/** Minimum seasonings retain their baseline amount for smaller batches. */
export function ingredientAmount(
	ingredient: ScalableIngredient,
	servings: number,
): number {
	const { amount, scale } = ingredient;
	const validServings = cookingSettings({ servings }).servings;
	if (scale === "fixed") return amount;
	if (scale === "whole-batch") {
		return amount * Math.ceil(validServings / BASE_SERVINGS);
	}
	const scaled = (amount * validServings) / BASE_SERVINGS;
	return scale === "minimum" ? Math.max(amount, scaled) : scaled;
}

/** Scale once from the canonical amount, then show useful simultaneous measures. */
export function formatIngredient(
	ingredient: ScaledMeasurable,
	servings: number,
): string {
	return ingredientMeasure(
		ingredient,
		ingredientAmount(ingredient, servings),
		formatQuantity,
	).quantity;
}

/** Safe endpoints round upward; appliance settings round to the nearest 5°C. */
export function temperature(
	fahrenheit: number,
	units: UnitPreference = "us",
	safety = false,
): string {
	if (!finite(fahrenheit)) return "—";
	const original = `${formatQuantity(fahrenheit)}°F`;
	if (units === "us") return original;
	const celsius = ((fahrenheit - 32) * 5) / 9;
	const shown = safety
		? Math.ceil(celsius - 1e-10)
		: Math.round(celsius / 5) * 5;
	return `${shown}°C (${original})`;
}

export function servingNutrition(
	recipe: NutritionSubject,
	servings: number = BASE_SERVINGS,
): ServingNutrition {
	return macroNutrition(
		recipe,
		cookingSettings({ servings }).servings,
		ingredientAmount,
	);
}

/** Smoothie volumes are explicit estimates, separate from the canonical per-recipe-portion macros. */
export function smoothieGlassesPerBatch(
	recipe: NutritionSubject,
	fluidOunces = 8,
): number {
	if (recipe.type !== "smoothie" || !finite(fluidOunces) || fluidOunces <= 0) {
		throw new Error("A smoothie and positive glass size are required.");
	}
	if (!finite(recipe.estimatedYieldMl) || recipe.estimatedYieldMl <= 0) {
		throw new Error("Estimated smoothie yield is required.");
	}
	return recipe.estimatedYieldMl / (fluidOunces * FLUID_OUNCE_ML);
}
export function smoothiePortionNutrition(
	recipe: NutritionSubject,
	fluidOunces = 8,
): ServingNutrition {
	const glassesPerBatch = smoothieGlassesPerBatch(recipe, fluidOunces);
	const batch = servingNutrition(recipe);
	const perGlass = (value: number | null | undefined) =>
		finite(value) ? (value * BASE_SERVINGS) / glassesPerBatch : null;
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
export function displayNutrition(
	recipe: NutritionSubject,
	servings: number = BASE_SERVINGS,
): ServingNutrition {
	return recipe.type === "smoothie"
		? smoothiePortionNutrition(recipe)
		: servingNutrition(recipe, servings);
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
	servings: number = BASE_SERVINGS,
): string {
	return recipe.type === "smoothie"
		? "per estimated 8 fl oz (237 mL) glass"
		: `per serving (1/${cookingSettings({ servings }).servings} of prepared batch)`;
}
export function smoothieYieldNote(
	recipe: NutritionSubject,
	servings: number = BASE_SERVINGS,
): string {
	const glasses =
		(smoothieGlassesPerBatch(recipe) * cookingSettings({ servings }).servings) /
		BASE_SERVINGS;
	return `This batch makes about ${glasses.toFixed(1)} eight-fluid-ounce glasses. Yield is estimated; added liquid and blending affect actual volume.`;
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

export function capacityNote(servings: number) {
	const count = cookingSettings({ servings }).servings;
	if (count > BASE_SERVINGS) {
		return "More than four servings may need extra pan or basket batches. Keep the stated food thickness and thermometer endpoint; total time can increase.";
	}
	if (count < BASE_SERVINGS) {
		return "Use the stated cook times as a starting point for this smaller batch. Check the thermometer endpoint; do not shorten a pressure minimum.";
	}
	return "The listed pan and basket capacity, cook times, and thermometer endpoint are for four servings.";
}

/** Package counts are shopping estimates; recipe weights remain the measured target. */
export function purchaseNote(
	ingredient: ScaledMeasurable & Pick<CanonicalIngredient, "package">,
	servings: number = BASE_SERVINGS,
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

/** Use the upper end of the documented elapsed-time estimate; absent times stay absent. */
export function totalTimeLabel(
	recipe: {
		readonly totalMin: number | null;
		readonly totalMax: number | null;
	},
	servings: number = BASE_SERVINGS,
): string {
	if (!finite(recipe.totalMin) || !finite(recipe.totalMax)) {
		return "Not provided";
	}
	return `${recipe.totalMax} min${servings > BASE_SERVINGS ? " / base batch" : ""}`;
}
