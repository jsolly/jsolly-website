import {
	applianceNeeds,
	nutritionHighlights,
	proteins,
	starchOptions,
} from "./constants.js";
import {
	type DailyNutrient,
	dailyNutrition,
	type NutritionSubject,
	recordedOmega3,
} from "./nutrition.js";
import type {
	ApplianceInventory,
	ApplianceKey,
	BrowseRecipe,
	MealFilterOptions,
	NutrientFlags,
	NutritionHighlight,
	NutritionPill,
	RecipeType,
	ServingChoice,
	SummaryRecipe,
} from "./types.js";

/** What a recipe must match; an empty selection or an unset check matches every recipe. */
export interface RecipeCriteria {
	readonly protein: readonly string[];
	readonly vegetarian: boolean;
	readonly dumpAndGo: boolean;
	readonly starch: readonly string[];
	readonly immune: boolean;
	readonly iron: boolean;
	readonly omega: boolean;
	readonly ingredients: readonly string[];
	readonly appliances: ApplianceInventory;
}

const IMMUNE_NUTRIENTS: ReadonlySet<string> = new Set([
	"vitamin_a",
	"vitamin_c",
	"vitamin_d",
	"zinc",
	"selenium",
]);
const isHighlight = (key: string): key is NutritionHighlight =>
	Object.hasOwn(nutritionHighlights, key);
const HIGHLIGHTS = Object.keys(nutritionHighlights).filter(isHighlight);

/**
 * The nutrition highlights a recipe earns at a servings choice: a summary
 * carries them precomputed; a published recipe derives them from its measured
 * rows (at least 20% Daily Value, and 0.5 g of recorded omega-3).
 */
export function nutrientFilters(
	recipe: NutritionSubject | SummaryRecipe,
	servings: ServingChoice,
): NutrientFlags {
	if ("browse" in recipe) return recipe.browse.flags[servings];
	const nutrients = dailyNutrition(recipe, servings);
	const rich = (nutrient: DailyNutrient) =>
		nutrient.amount !== null && nutrient.amount / nutrient.dailyValue >= 0.2;
	return {
		immune:
			nutrients.filter(
				(nutrient) => IMMUNE_NUTRIENTS.has(nutrient.key) && rich(nutrient),
			).length >= 2,
		iron: nutrients.some(
			(nutrient) => nutrient.key === "iron" && rich(nutrient),
		),
		omega: recordedOmega3(recipe, servings) >= 0.5,
	};
}

/** The highlight pills for the flags a recipe earns, in the highlights' order. */
export function nutritionPills(flags: NutrientFlags): NutritionPill[] {
	return HIGHLIGHTS.filter((key) => flags[key]).map((key) => ({
		key,
		...nutritionHighlights[key],
	}));
}

/** The protein and carb filter choices at least one meal matches: a choice nothing matches is not offered. */
export function mealFilterOptions(
	recipes: readonly BrowseRecipe[],
): MealFilterOptions {
	const meals = recipes.filter((recipe) => recipe.type === "meal");
	const matched = (
		choices: Readonly<Record<string, string>>,
		has: (meal: BrowseRecipe, value: string) => boolean,
	) =>
		Object.fromEntries(
			Object.entries(choices).filter(([value]) =>
				meals.some((meal) => has(meal, value)),
			),
		);
	return {
		proteins: matched(proteins, (meal, value) => meal.proteinType === value),
		starches: matched(starchOptions, (meal, value) =>
			meal.starches.includes(value),
		),
	};
}

/** Smoothie ingredient choices by id: shared bases such as water and yogurt are omitted. */
export function smoothieIngredientChoices(
	recipes: readonly {
		readonly type: RecipeType;
		readonly ingredients: readonly {
			readonly id: string;
			readonly name: string;
		}[];
	}[],
): Record<string, string> {
	const smoothies = recipes.filter((recipe) => recipe.type === "smoothie");
	const ingredients = new Map<string, { name: string; count: number }>();
	for (const recipe of smoothies)
		for (const { id, name } of recipe.ingredients) {
			const entry = ingredients.get(id) ?? { name, count: 0 };
			ingredients.set(id, { ...entry, count: entry.count + 1 });
		}
	return Object.fromEntries(
		[...ingredients]
			.filter(([, entry]) => entry.count < smoothies.length)
			.sort((first, second) => first[1].name.localeCompare(second[1].name))
			.map(([id, entry]) => [id, entry.name]),
	);
}

/** An empty selection matches every value. */
const selectedMatches = (selection: readonly string[], value: string) =>
	!selection.length || selection.includes(value);

/** Whether the reader has enough of every appliance the recipe needs. */
function hasAppliances(
	recipe: { readonly appliancesNeeded: readonly ApplianceKey[] },
	inventory: ApplianceInventory,
): boolean {
	return recipe.appliancesNeeded.every(
		(key) => inventory[key] >= (applianceNeeds[key] ?? 1),
	);
}

/** OR within a criterion's choices, AND across criteria. */
export function matchesRecipe(
	recipe: BrowseRecipe,
	servings: ServingChoice,
	{
		protein,
		vegetarian,
		dumpAndGo,
		starch,
		immune,
		iron,
		omega,
		ingredients,
		appliances,
	}: RecipeCriteria,
): boolean {
	if (
		!(
			(!ingredients.length ||
				recipe.ingredients.some((ingredient) =>
					ingredients.includes(ingredient.id),
				)) &&
			hasAppliances(recipe, appliances) &&
			selectedMatches(protein, recipe.proteinType) &&
			(!vegetarian || recipe.vegetarian) &&
			(!dumpAndGo || recipe.dumpAndGo === true) &&
			(!starch.length || starch.some((type) => recipe.starches.includes(type)))
		)
	)
		return false;
	if (!(immune || iron || omega)) return true;
	const flags = nutrientFilters(recipe, servings);
	return (
		(!immune || flags.immune) &&
		(!iron || flags.iron) &&
		(!omega || flags.omega)
	);
}
