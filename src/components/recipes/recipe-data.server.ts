// Composition root for the published recipe library: the one place the
// canonical JSON registries are parsed and bound to the pure core. Pages,
// endpoints, build scripts and tools import this default; tests call
// contextualizeRecipes with their own registries instead.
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

const library: RecipeLibrary = contextualizeRecipes(
	parseCanonicalLibrary(recipes),
	parseWeightRegistry(ingredientWeights),
	parseNutritionRegistry(nutritionData),
);
export default library;
