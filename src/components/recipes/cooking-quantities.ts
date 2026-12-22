import { cookText } from "./display-units.js";
import { ingredientMeasure, type Measurable } from "./ingredient-units.js";
import { ingredientAmount, type ScalableIngredient } from "./nutrition.js";
import type { MeasureUnit, RecipeSettings } from "./types.js";

/** What instruction quantities read: the recipe's measured ingredients. */
interface QuantitySubject {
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
	{ servings, units }: Pick<RecipeSettings, "servings" | "units">,
): string {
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
				).quantity;
			}
			const ingredient = ingredientOf(recipe, key);
			return ingredientMeasure(
				ingredient,
				ingredientAmount(ingredient, servings) * Number(fraction ?? 1),
			).quantity;
		},
	);
	if (text.includes("{{")) {
		throw new Error(`Invalid cooking quantity: ${recipe.id}`);
	}
	return cookText(text, units);
}
