// Canonical registries are server/build inputs. Browser recipes carry only their own context.
import { validateOperationEquipment } from "./flow-equipment.ts";
import weightsJson from "./ingredient-weights.json" with { type: "json" };
import nutritionJson from "./nutrition-data.json" with { type: "json" };
import { requirePublishedRecipe } from "./recipe-publication.ts";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
	parseWeightRegistry,
} from "./recipe-schema.server.ts";
import recipesJson from "./recipes.json" with { type: "json" };
import type {
	Alternative,
	CanonicalFamilyOption,
	CanonicalIngredient,
	CanonicalLibrary,
	FamilyOption,
	Ingredient,
	NutritionRegistry,
	RecipeLibrary,
	WeightReference,
	WeightRegistry,
} from "./types.ts";

/**
 * Attaches each ingredient's, alternative's and side's weight reference from
 * the registry, failing on an unknown weightRef.
 */
function weightContext(weights: WeightRegistry) {
	const references = new Map(
		weights.references.map((reference) => [reference.id, reference]),
	);
	const lookup = (item: {
		readonly weightRef?: string;
	}): { readonly weightReference?: WeightReference } => {
		if (item.weightRef === undefined) return {};
		const weightReference = references.get(item.weightRef);
		if (!weightReference)
			throw new Error(`Unknown ingredient weight reference: ${item.weightRef}`);
		return { weightReference };
	};
	return {
		ingredient: (ingredient: CanonicalIngredient): Ingredient => ({
			...ingredient,
			...lookup(ingredient),
			...(ingredient.alternatives
				? {
						alternatives: ingredient.alternatives.map(
							(alternative): Alternative => ({
								...alternative,
								...lookup(alternative),
							}),
						),
					}
				: {}),
		}),
		familyOption: (option: CanonicalFamilyOption): FamilyOption => ({
			...option,
			...lookup(option),
		}),
	};
}

/**
 * The published library: each canonical recipe with its own weight references
 * and nutrition rows, checked against the publication boundary.
 */
export function contextualizeRecipes(
	library: CanonicalLibrary,
	weights: WeightRegistry,
	nutrition: NutritionRegistry,
): RecipeLibrary {
	const context = weightContext(weights);
	return {
		...library,
		recipes: library.recipes.map((recipe) => {
			validateOperationEquipment(recipe);
			return requirePublishedRecipe({
				...recipe,
				ingredients: recipe.ingredients.map(context.ingredient),
				familyOptions: recipe.familyOptions.map(context.familyOption),
				calculation: {
					nutrients: nutrition.nutrients,
					rows: nutrition.recipes[recipe.id] ?? [],
					familyRows: nutrition.familyOptions[recipe.id] ?? [],
				},
			});
		}),
	};
}

export default contextualizeRecipes(
	parseCanonicalLibrary(recipesJson),
	parseWeightRegistry(weightsJson),
	parseNutritionRegistry(nutritionJson),
);
