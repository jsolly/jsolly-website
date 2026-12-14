// The production binding of the canonical JSON registries to the pure parse
// and contextualize core. Importing this module runs nothing, so a broken
// registry fails the loadRecipeLibrary call that reads it, with the registry
// named. Tests call contextualizeRecipes with their own registries.
import ingredientWeights from "./ingredient-weights.json" with { type: "json" };
import nutritionData from "./nutrition-data.json" with { type: "json" };
import { contextualizeRecipes } from "./recipe-context.js";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
	parseWeightRegistry,
} from "./recipe-schema.server.js";
import recipes from "./recipes.json" with { type: "json" };
import type { RecipeLibrary } from "./types.js";

/**
 * Parses and links the committed registries. Pure and idempotent: every call
 * returns an equal, freshly built library (about 30 ms), and nothing is
 * cached between calls. Each entry point (page, endpoint, build script, tool)
 * calls it once and passes the library down.
 */
export function loadRecipeLibrary(): RecipeLibrary {
	return contextualizeRecipes(
		parseCanonicalLibrary(recipes),
		parseWeightRegistry(ingredientWeights),
		parseNutritionRegistry(nutritionData),
	);
}
