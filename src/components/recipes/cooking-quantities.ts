import { cookText } from "./display-units.ts";
import { ingredientMeasure, type Measurable } from "./ingredient-units.ts";
import type { ScalableIngredient } from "./nutrition.ts";
import { formatQuantity, ingredientAmount } from "./recipe-logic.ts";
import { validateSettings } from "./recipe-settings.ts";
import type { MeasureUnit, SettingsInput } from "./types.ts";

/** What instruction quantities read: the recipe's measured ingredients. */
export interface QuantitySubject {
	readonly id: string;
	readonly ingredients: readonly (Measurable & ScalableIngredient)[];
}

// {{quantity:<ingredient>[:<fraction>]}} scales an ingredient's amount;
// {{mass:<grams>}} shows a fixed cooking portion.
const QUANTITY =
	/\{\{(?<kind>mass|quantity):(?<value>[\w.-]+)(?::(?<fraction>[\d.]+))?\}\}/gu;
// {{portion:<ingredient>:<unit>:<amount>}} shows part of an ingredient in a
// stated unit, scaled with that ingredient.
const PORTION =
	/\{\{portion:(?<id>[\w-]+):(?<unit>tsp|tbsp|cup|g|oz|lb|ml):(?<amount>[\d.]+)\}\}/gu;
const PORTION_UNITS: readonly MeasureUnit[] = [
	"tsp",
	"tbsp",
	"cup",
	"g",
	"oz",
	"lb",
	"ml",
];

function ingredientOf(recipe: QuantitySubject, key: string) {
	const ingredient = recipe.ingredients.find((item) => item.id === key);
	if (!ingredient) {
		throw new Error(`Unknown cooking quantity: ${recipe.id}/${key}`);
	}
	return ingredient;
}

/** Resolve explicitly identified cooking amounts without rewriting nutrition or package prose. */
export function cookingText(
	recipe: QuantitySubject,
	value: string,
	settings: SettingsInput = {},
): string {
	const { servings, units } = validateSettings(settings);
	const portionText = value.replace(
		PORTION,
		(_token, key: string, unitName: string, amountText: string) => {
			const ingredient = ingredientOf(recipe, key);
			const unit = PORTION_UNITS.find((candidate) => candidate === unitName);
			if (!unit) {
				throw new Error(`Unknown cooking unit: ${recipe.id}/${unitName}`);
			}
			const amount = Number(amountText);
			const { alternatives: _alternatives, ...measured } = ingredient;
			return ingredientMeasure(
				{ ...measured, unit, amount },
				(amount * ingredientAmount(ingredient, servings)) / ingredient.amount,
				formatQuantity,
			).quantity;
		},
	);
	const text = portionText.replace(
		QUANTITY,
		(_token, kind: string, key: string, fraction: string | undefined) => {
			if (kind === "mass") {
				const grams = Number(key);
				return ingredientMeasure(
					{ id: "cooking-portion", amount: grams, unit: "g" },
					grams,
					formatQuantity,
				).quantity;
			}
			const ingredient = ingredientOf(recipe, key);
			return ingredientMeasure(
				ingredient,
				ingredientAmount(ingredient, servings) * Number(fraction ?? 1),
				formatQuantity,
			).quantity;
		},
	);
	if (text.includes("{{")) {
		throw new Error(`Invalid cooking quantity: ${recipe.id}`);
	}
	return cookText(text, units);
}
