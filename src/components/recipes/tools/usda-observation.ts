// Validates one USDA observation before it enters a nutrient model.
import type { UsdaFoodNutrient } from "./usda.js";

/** The parts of a FoodData Central record a nutrient observation reads. */
export interface ObservedFood {
	readonly fdcId: number;
	readonly foodNutrients: readonly UsdaFoodNutrient[];
}

/**
 * The food's amount of nutrient `id` per 100 g in `unit` (USDA spells
 * micrograms "µg" or "ug"; models spell them "mcg"), or undefined when USDA
 * records no amount. A repeated nutrient, another unit, or a negative or
 * non-finite amount is an invalid record.
 */
export function observation(
	food: ObservedFood,
	id: number,
	unit: string,
): number | undefined {
	const matches = food.foodNutrients.filter(
		({ nutrient }) => nutrient.id === id,
	);
	if (matches.length > 1)
		throw new Error(`Duplicate nutrient ${id} in FDC ${food.fdcId}`);
	const [value] = matches;
	if (value?.amount === undefined) return undefined;
	const expected = unit.startsWith("mcg") ? "ug" : unit;
	if (
		value.nutrient.unitName.toLowerCase().replace("µg", "ug") !==
			expected.toLowerCase() ||
		!Number.isFinite(value.amount) ||
		value.amount < 0
	)
		throw new Error(`Invalid nutrient ${id} in FDC ${food.fdcId}`);
	return value.amount;
}
