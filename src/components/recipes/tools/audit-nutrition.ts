// Deterministic audit of every recipe and supported serving count. No network calls.
//
//   node --import ./build/ts-sources.ts src/components/recipes/tools/audit-nutrition.ts            fail on any review trigger
//   node --import ./build/ts-sources.ts src/components/recipes/tools/audit-nutrition.ts --report   print the audit as JSON
import { FLUID_OUNCE_ML, SERVING_CHOICES } from "../constants.js";
import type { ServingNutrition } from "../nutrition.js";
import { loadRecipeLibrary } from "../recipe-data.server.js";
import {
	displayNutrition,
	ingredientAmount,
	nutritionPortionLabel,
} from "../recipe-logic.js";
import type { Recipe, RecipeLibrary } from "../types.js";
import { runCli } from "./cli.js";

const SMOOTHIE_GLASS_ML = 8 * FLUID_OUNCE_ML;
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/audit-nutrition.ts [--report]";

type EnergyInput = Pick<
	ServingNutrition,
	"kcal" | "protein_g" | "carbs_g" | "fat_g" | "fiber_g" | "erythritol_g"
>;
/** A missing observation, or how far energy sits from general 4/4/9 factors. */
type EnergyAudit =
	| { readonly issue: string }
	| {
			readonly generalAtwaterKcal: number;
			readonly differenceKcal: number;
			readonly reviewThresholdKcal: number;
			readonly issue: string | null;
	  };
interface FatAudit {
	readonly ingredientFatGrams: number;
	readonly largestIngredientFatGrams: number;
	readonly issue: string | null;
}
interface PortionAudit {
	readonly servings: number;
	readonly portion: string;
	readonly nutrition: ServingNutrition;
	readonly energy: EnergyAudit;
	readonly fat: FatAudit;
}
interface RecipeNutritionAudit {
	readonly recipeId: string;
	readonly ingredientCount: number;
	readonly fatBasis: string;
	readonly sourceUrls: readonly string[];
	readonly servings: readonly PortionAudit[];
}
interface NutritionAudit {
	readonly recipeCount: number;
	readonly ingredientCount: number;
	readonly policy: string;
	readonly entries: readonly RecipeNutritionAudit[];
}

const observed = (value: number | null | undefined): value is number =>
	value !== null && value !== undefined && Number.isFinite(value) && value >= 0;

/** USDA food-specific energy, fiber, alcohol and label rounding do not equal universal 4/4/9. */
function energyAudit(nutrition: EnergyInput): EnergyAudit {
	const { kcal, protein_g, carbs_g, fat_g, fiber_g } = nutrition;
	if (
		!observed(kcal) ||
		!observed(protein_g) ||
		!observed(carbs_g) ||
		!observed(fat_g) ||
		!observed(fiber_g)
	)
		return { issue: "Missing or invalid energy/macronutrient observation" };
	const generalAtwaterKcal =
		4 * protein_g + 4 * (carbs_g - (nutrition.erythritol_g ?? 0)) + 9 * fat_g;
	const differenceKcal = kcal - generalAtwaterKcal;
	// A review trigger, not an assertion that all foods share universal factors.
	const reviewThresholdKcal = Math.max(25, kcal * 0.1);
	return {
		generalAtwaterKcal,
		differenceKcal,
		reviewThresholdKcal,
		issue:
			Math.abs(differenceKcal) > reviewThresholdKcal
				? "Energy differs from general 4/4/9 by over 10% and 25 kcal; review its source model"
				: null,
	};
}

/** Portions one recipe batch at `servings` divides into: servings, or smoothie glasses. */
function portionsPerBatch(recipe: Recipe, servings: number): number {
	if (recipe.type !== "smoothie") return servings;
	if (recipe.estimatedYieldMl === undefined)
		throw new Error(`Smoothie ${recipe.id} has no estimated yield`);
	return ((recipe.estimatedYieldMl / SMOOTHIE_GLASS_ML) * servings) / 4;
}

/** An independent ingredient sum and largest-contribution bound reject mixed publisher fat. */
function ingredientFatAudit(
	recipe: Recipe,
	servings: number,
	displayedFat: number | null,
): FatAudit {
	const portions = portionsPerBatch(recipe, servings);
	const contributions = recipe.calculation.rows.map((row) => {
		const ingredient = recipe.ingredients.find(
			(item) => item.id === row.ingredientId,
		);
		if (ingredient === undefined)
			throw new Error(
				`Unlinked nutrition row: ${recipe.id}/${row.ingredientId}`,
			);
		const fatPer100g = row.nutrients.fat;
		if (fatPer100g === undefined || fatPer100g === null)
			throw new Error(`Unobserved fat: ${recipe.id}/${row.ingredientId}`);
		return (
			(((row.grams * fatPer100g) / 100) *
				ingredientAmount(ingredient, servings)) /
			ingredient.amount /
			portions
		);
	});
	const ingredientFatGrams = contributions.reduce(
		(sum, amount) => sum + amount,
		0,
	);
	const largestIngredientFatGrams = Math.max(...contributions);
	return {
		ingredientFatGrams,
		largestIngredientFatGrams,
		issue:
			displayedFat === null ||
			!Number.isFinite(displayedFat) ||
			displayedFat + 1e-8 < largestIngredientFatGrams ||
			Math.abs(displayedFat - ingredientFatGrams) > 1e-8
				? "Displayed fat must equal all measured ingredient contributions and cannot be below a single ingredient's fat"
				: null,
	};
}

function auditNutrition(library: RecipeLibrary): NutritionAudit {
	const entries = library.recipes.map((recipe) => ({
		recipeId: recipe.id,
		ingredientCount: recipe.ingredients.length,
		fatBasis:
			"Sum of reviewed ingredient total fat observations at measured edible weights; no calorie residual inference.",
		sourceUrls: [
			...new Set(
				recipe.calculation.rows.map(
					(row) => row.nutrientSources?.fat ?? row.source,
				),
			),
		],
		servings: SERVING_CHOICES.map((servings) => {
			const nutrition = displayNutrition(recipe, servings);
			return {
				servings,
				portion: nutritionPortionLabel(recipe, servings),
				nutrition,
				energy: energyAudit(nutrition),
				fat: ingredientFatAudit(recipe, servings, nutrition.fat_g),
			};
		}),
	}));
	return {
		recipeCount: entries.length,
		ingredientCount: entries.reduce(
			(sum, recipe) => sum + recipe.ingredientCount,
			0,
		),
		policy:
			"Fat is observed or explicitly estimated from food identity, never inferred from calorie residuals. General 4/4/9 is a discrepancy screen: USDA specific Atwater factors, fiber, alcohol, organic acids, sugar alcohols and rounded labels can differ. Review triggers require a recorded correction or explanation.",
		entries,
	};
}

/** One line per recipe portion that fails the fat or energy screen, or cites no source. */
function auditIssues(audit: NutritionAudit): string[] {
	return audit.entries.flatMap((entry) => [
		...(entry.sourceUrls.length === 0
			? [`${entry.recipeId}: no nutrition source`]
			: []),
		...entry.servings.flatMap((portion) =>
			[portion.fat.issue, portion.energy.issue]
				.filter((issue): issue is string => issue !== null)
				.map((issue) => `${entry.recipeId} at ${portion.servings}: ${issue}`),
		),
	]);
}

await runCli((argv) => {
	const [mode, ...extra] = argv;
	if ((mode !== undefined && mode !== "--report") || extra.length > 0)
		throw new Error(USAGE);
	const audit = auditNutrition(loadRecipeLibrary());
	if (mode === "--report") {
		console.info(JSON.stringify(audit, null, "\t"));
		return 0;
	}
	const issues = auditIssues(audit);
	for (const issue of issues) console.error(issue);
	if (issues.length > 0) return 1;
	console.info(
		`✓ ${audit.recipeCount} recipes pass the fat and 4/4/9 energy screens at every serving count.`,
	);
	return 0;
});
