// The production binding of the canonical JSON registries to the pure parse
// and contextualize core. Importing this module runs nothing: each entry point
// (page, endpoint, build script, tool) calls loadRecipeLibrary once, so a
// broken registry fails that call by name. Tests call contextualizeRecipes
// with their own registries.
import ingredientWeights from "./ingredient-weights.json" with { type: "json" };
import nutritionData from "./nutrition-data.json" with { type: "json" };
import { contextualizeRecipes } from "./recipe-context.ts";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
	parseWeightRegistry,
} from "./recipe-schema.server.ts";
import recipes from "./recipes.json" with { type: "json" };
import type { RecipeLibrary } from "./types.ts";

export function loadRecipeLibrary(): RecipeLibrary {
	return contextualizeRecipes(
		parseCanonicalLibrary(recipes),
		parseWeightRegistry(ingredientWeights),
		parseNutritionRegistry(nutritionData),
	);
}
