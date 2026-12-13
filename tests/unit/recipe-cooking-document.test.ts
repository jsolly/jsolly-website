import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import { cookingText } from "../../src/components/recipes/cooking-quantities.ts";
import { cookText } from "../../src/components/recipes/display-units.ts";
import { requireOperationEquipment } from "../../src/components/recipes/flow-equipment.ts";
import { ingredientIcon } from "../../src/components/recipes/ingredient-icon.ts";
import {
	ingredientGrams,
	ingredientMeasure,
} from "../../src/components/recipes/ingredient-units.ts";
import weights from "../../src/components/recipes/ingredient-weights.json" with {
	type: "json",
};
import {
	dailyNutrition,
	macroNutrition,
	nutrientAmount,
	recordedOmega3,
} from "../../src/components/recipes/nutrition.ts";
import nutritionData from "../../src/components/recipes/nutrition-data.json" with {
	type: "json",
};
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import {
	documentMarkdown,
	recipeBundle,
	recipeDocument,
} from "../../src/components/recipes/recipe-export.ts";
import { RecipeLibraryError } from "../../src/components/recipes/recipe-library-error.ts";
import {
	capacityNote,
	dietaryClass,
	formatIngredient,
	formatQuantity,
	ingredientAmount,
	purchaseNote,
	selectedSide,
	servingNutrition,
	sideNutrition,
	smoothiePortionNutrition,
	temperature,
	totalTimeLabel,
} from "../../src/components/recipes/recipe-logic.ts";
import { parseWeightRegistry } from "../../src/components/recipes/recipe-schema.server.ts";
import { formatNutrition } from "../../src/components/recipes/recipe-settings.mjs";
import { recipeStructuredData } from "../../src/components/recipes/recipe-structured-data.ts";
import {
	type FlowSubject,
	flowGrid,
	gridHtml,
	validateFlow,
} from "../../src/components/recipes/trn-logic.ts";
import type {
	FlowLeaf,
	FlowNode,
	MeasureUnit,
	ScaleMode,
	WeightReference,
} from "../../src/components/recipes/types.ts";

const { recipes } = loadRecipeLibrary();
const weightRegistry = parseWeightRegistry(weights);
const SITE_URL = new URL("https://www.jsolly.com/");
const SERVING_COUNTS = [2, 4, 6, 8] as const;

// Edible four-portion batch contribution per diner, derived independently from cooking rules.
const PER_DINER: Record<
	(typeof SERVING_COUNTS)[number],
	Record<ScaleMode, number>
> = {
	2: { linear: 1 / 4, fixed: 1 / 2, minimum: 1 / 2, "whole-batch": 1 / 2 },
	4: { linear: 1 / 4, fixed: 1 / 4, minimum: 1 / 4, "whole-batch": 1 / 4 },
	6: { linear: 1 / 4, fixed: 1 / 6, minimum: 1 / 4, "whole-batch": 1 / 3 },
	8: { linear: 1 / 4, fixed: 1 / 8, minimum: 1 / 4, "whole-batch": 1 / 4 },
};

const NUTRITION_RECIPES: Record<
	string,
	(typeof nutritionData.recipes)[keyof typeof nutritionData.recipes]
> = nutritionData.recipes;
const NUTRITION_FAMILY_OPTIONS: Record<
	string,
	(typeof nutritionData.familyOptions)[keyof typeof nutritionData.familyOptions]
> = nutritionData.familyOptions;

interface SyntheticIngredientExtra {
	id?: string;
	name?: string;
	note?: string;
	state?: string;
	category?: string;
	scale?: ScaleMode;
	weightRef?: string;
	displayMeasure?: string;
	pinchGrams?: number;
	package?: { grams: number; label: string; drained?: boolean };
	alternatives?: {
		name: string;
		amount: number;
		unit: MeasureUnit;
		weightRef?: string;
	}[];
}

const isClose = (
	actual: number | null | undefined,
	expected: number | null,
	tolerance = 1e-8,
) => {
	if (expected === null) return actual === null;
	return (
		typeof actual === "number" &&
		Number.isFinite(actual) &&
		Math.abs(actual - expected) < tolerance
	);
};

function readRecordNumber(
	record: Record<string, number | null | undefined>,
	key: string,
): number | null | undefined {
	return record[key];
}

function readRecordString(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

/** Replaces a weightRef with its registered reference, as publication does. */
function withWeight<
	const Item extends { readonly amount: number; readonly weightRef?: string },
>(
	record: Item,
): Omit<Item, "weightRef"> & { readonly weightReference?: WeightReference } {
	const { weightRef, ...item } = record;
	if (weightRef === undefined) return item;
	const weightReference = weightRegistry.references.find(
		(reference) => reference.id === weightRef,
	);
	if (!weightReference) throw new Error(`No registered weight ${weightRef}`);
	return { ...item, weightReference };
}

/** A smoothie's recorded batch yield; every published smoothie records one. */
function yieldMl(recipe: {
	readonly id: string;
	readonly estimatedYieldMl?: number;
}): number {
	if (!recipe.estimatedYieldMl) throw new Error(`${recipe.id}: no yield`);
	return recipe.estimatedYieldMl;
}

function syntheticIngredient(
	amount: number,
	unit: MeasureUnit,
	{ alternatives, ...extra }: SyntheticIngredientExtra = {},
) {
	return withWeight({
		id: extra.id ?? "test-ingredient",
		recipeId: "test-recipe",
		name: extra.name ?? "Test ingredient",
		amount,
		unit,
		state: extra.state ?? "raw",
		category: extra.category ?? "produce",
		scale: extra.scale ?? "linear",
		...extra,
		...(alternatives ? { alternatives: alternatives.map(withWeight) } : {}),
	});
}

function createPinchRemainderFixture() {
	const fineSalt = withWeight({
		id: "fine_salt",
		name: "Fine salt",
		state: "",
		amount: 0.75,
		unit: "tsp",
		category: "pantry",
		note: "",
		scale: "linear",
		weightRef: "usda-173468",
		pinchGrams: 0.3,
	});
	const yogurt = withWeight({
		id: "yogurt",
		name: "Greek yogurt",
		state: "",
		amount: 200,
		unit: "g",
		category: "dairy",
		note: "",
		scale: "linear",
	});
	const chicken = withWeight({
		id: "chicken",
		name: "Chicken thighs",
		state: "raw",
		amount: 600,
		unit: "g",
		category: "meat",
		note: "",
		scale: "linear",
	});
	const cauliflower = withWeight({
		id: "cauliflower",
		name: "Cauliflower",
		state: "cut into florets",
		amount: 500,
		unit: "g",
		category: "produce",
		note: "",
		scale: "linear",
	});
	// Mutable on purpose: the invalid-fraction checks rewrite these leaves.
	const chickenSalt: { -readonly [Key in keyof FlowLeaf]: FlowLeaf[Key] } = {
		ingredientId: "fine_salt",
		share: "remainder",
		fraction: 0.6,
	};
	const cauliflowerSalt: { -readonly [Key in keyof FlowLeaf]: FlowLeaf[Key] } =
		{
			ingredientId: "fine_salt",
			share: "remainder",
			fraction: 0.4,
		};
	const fixture: FlowSubject & { readonly title: string } = {
		id: "synthetic-pinch-remainder",
		title: "Synthetic Pinch Remainder Bowl",
		ingredients: [yogurt, fineSalt, chicken, cauliflower],
		familyOptions: [],
		flow: {
			prep: [],
			root: {
				action: "Plate roasted chicken, cauliflower, and yogurt sauce.",
				equipment: ["Serving bowls"],
				children: [
					{
						action: "Mix yogurt sauce.",
						equipment: ["Small bowl"],
						children: [
							{ ingredientId: "yogurt", fraction: 1 },
							{ ingredientId: "fine_salt", share: "pinch" },
						],
					},
					{
						action: "Roast chicken and cauliflower until 165°F.",
						equipment: ["Oven", "Sheet pan"],
						children: [
							{
								action: "Season chicken.",
								equipment: ["Large bowl"],
								children: [
									{ ingredientId: "chicken", fraction: 1 },
									chickenSalt,
								],
							},
							{
								action: "Season cauliflower.",
								equipment: ["Large bowl"],
								children: [
									{ ingredientId: "cauliflower", fraction: 1 },
									cauliflowerSalt,
								],
							},
						],
					},
				],
			},
		},
	};
	return { fixture, chickenSalt, cauliflowerSalt };
}

describe("recipe cooking document, units, nutrition, TRN, export, and JSON-LD", () => {
	it("formats masses, household portions, spoon densities, liquid alternatives, and fails on invalid measurements", () => {
		assert.equal(formatQuantity(1.5), "1 ½");
		assert.equal(formatQuantity(0.3333), "⅓");
		assert.equal(formatQuantity(37.5), "37.5");
		assert.equal(formatNutrition(null, "g"), "Not provided");
		assert.equal(formatNutrition(0, "g"), "0 g");
		assert.equal(totalTimeLabel({ totalMin: 25, totalMax: 25 }), "25 min");
		assert.equal(totalTimeLabel({ totalMin: 25, totalMax: 30 }), "30 min");
		assert.equal(
			totalTimeLabel({ totalMin: 25, totalMax: 25 }, 8),
			"25 min / base batch",
		);

		assert.equal(
			formatIngredient(syntheticIngredient(1, "oz"), 4),
			"28 g / 1 oz",
		);
		assert.equal(
			formatIngredient(syntheticIngredient(1, "lb"), 4),
			"454 g / 1 lb",
		);
		assert.equal(
			formatIngredient(syntheticIngredient(0.001, "g"), 2),
			"A pinch",
		);
		assert.equal(
			formatIngredient(syntheticIngredient(1.49, "g"), 4),
			"1 g / 0.05 oz",
		);
		assert.equal(ingredientGrams(syntheticIngredient(1, "oz")), 28.349523125);
		assert.equal(
			ingredientGrams(syntheticIngredient(0.001, "g"), 0.0005),
			0.0005,
		);

		const chaffle = recipes.find(
			(row) => row.id === "source-basic-keto-chaffle-recipe",
		);
		assert.ok(chaffle);
		const [chaffleEgg, , chaffleFlour, chaffleSalt] = chaffle.ingredients;
		assert.ok(chaffleEgg && chaffleFlour && chaffleSalt);
		assert.equal(
			formatIngredient(chaffleEgg, 2),
			"1 large egg / 50 g / 1.76 oz",
		);
		assert.equal(
			formatIngredient(chaffleEgg, 4),
			"2 large eggs / 100 g / 3.53 oz",
		);
		assert.equal(
			formatIngredient(chaffleEgg, 8),
			"4 large eggs / 200 g / 7.05 oz",
		);
		assert.equal(formatIngredient(chaffleFlour, 2), "1 ⅓ tbsp / 8 g / 0.28 oz");
		assert.equal(formatIngredient(chaffleSalt, 2), "A pinch");

		assert.equal(
			formatIngredient(
				syntheticIngredient(9, "g", { weightRef: "usda-169230" }),
				4,
			),
			"about 3 cloves / 9 g / 0.32 oz",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(882, "g", { weightRef: "usda-169986" }),
				4,
			),
			"about 1 ½ heads / 882 g / 1.94 lb",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(96, "g", { weightRef: "usda-167747" }),
				4,
			),
			"juice of about 2 lemons / 96 g / 93 mL",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(28.25, "g", {
					weightRef: "usda-173430",
					name: "Whipped alternative",
					note: "organic or conventional",
				}),
				4,
			),
			"about ¼ stick / 28 g / 1 oz",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(14, "g", { weightRef: "cheese-slice" }),
				4,
			),
			"about ½ slice / 14 g / 0.49 oz",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(150.5, "g", { weightRef: "usda-168409-large" }),
				4,
			),
			"about ½ large cucumber / 151 g / 5.31 oz",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(205.5, "g", {
					weightRef: "tomato-can-content-411",
				}),
				4,
			),
			"about ½ of a 411 g can / 206 g / 7.25 oz",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(100, "g", { name: "2 cucumbers or half a jar" }),
				4,
			),
			"100 g / 3.53 oz",
		);

		const massOnlyRef = weightRegistry.references.find(
			(ref) =>
				ref.kind === "mass" &&
				!("volumeInterpolationUnit" in ref) &&
				!("fl oz" in ref.measures),
		);
		assert.ok(massOnlyRef);
		assert.throws(
			() =>
				ingredientGrams(
					syntheticIngredient(1, "fl oz", { weightRef: massOnlyRef.id }),
				),
			/no fl oz observation/u,
		);

		assert.equal(
			ingredientGrams(
				syntheticIngredient(1, "tbsp", { weightRef: "usda-171325" }),
			),
			9.7,
		);
		assert.equal(
			ingredientGrams(
				syntheticIngredient(1, "tsp", { weightRef: "usda-171325" }),
			),
			3.1,
		);
		assert.equal(
			ingredientGrams(
				syntheticIngredient(1, "tbsp", { weightRef: "usda-170859" }),
			),
			15,
		);
		assert.equal(
			ingredientGrams(
				syntheticIngredient(1, "cup", { weightRef: "usda-170859" }),
			),
			238,
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(1, "tbsp", { weightRef: "usda-171413" }),
				4,
			),
			"1 tbsp / 14 g / 15 mL",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(1, "tsp", { weightRef: "usda-173468" }),
				4,
			),
			"1 tsp / 6 g / 0.21 oz",
		);
		assert.equal(
			formatIngredient(
				syntheticIngredient(1, "tsp", { weightRef: "morton-kosher" }),
				4,
			),
			"1 tsp / 5 g / 0.17 oz",
		);

		assert.ok(
			Number.isNaN(
				ingredientAmount({ id: "unmeasured", amount: Number.NaN }, 4),
			),
		);
		for (const badAmount of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
			assert.throws(
				() => formatIngredient(syntheticIngredient(badAmount, "g"), 4),
				/test-recipe\/test-ingredient: amount must be finite and positive/u,
			);
		}
		for (const unit of ["cup", "ml", "count", "can"] as const) {
			assert.throws(
				() => formatIngredient(syntheticIngredient(1, unit), 4),
				/missing weight reference for /u,
			);
		}

		const liquids = weightRegistry.references.filter(
			(ref): ref is WeightReference & { gramsPerMl: number } =>
				ref.kind === "liquid" &&
				typeof ref.gramsPerMl === "number" &&
				ref.gramsPerMl > 0,
		);
		const first = liquids[0];
		const second = liquids[1];
		assert.ok(first);
		assert.ok(second);
		const altLiquidRow = syntheticIngredient(first.gramsPerMl * 100, "g", {
			weightRef: first.id,
			alternatives: [
				{
					name: "Alternative liquid",
					amount: second.gramsPerMl * 200,
					unit: "g",
					weightRef: second.id,
				},
			],
		});
		const shown = ingredientMeasure(
			altLiquidRow,
			altLiquidRow.amount * 1.5,
			formatQuantity,
		);
		assert.ok(
			shown.measurements.some((measure) => measure?.quantity === "150 mL"),
		);
		const firstAlt = shown.alternatives?.[0];
		assert.ok(firstAlt);
		assert.ok(
			firstAlt.measurements.some((measure) => measure?.quantity === "300 mL"),
		);
		assert.equal(firstAlt.name, "Alternative liquid");
		assert.ok(isClose(firstAlt.grams, second.gramsPerMl * 300, 1e-9));
	});

	it("scales linear, fixed, minimum, whole-batch, pinch, package, and smoothie quantities accurately", () => {
		const lime = withWeight({
			id: "lime",
			name: "lime juice",
			amount: 30,
			unit: "ml",
			state: "juiced",
			scale: "linear",
			weightRef: "usda-168156",
		});
		const minSalt = withWeight({
			id: "salt",
			name: "salt",
			amount: 1,
			unit: "tsp",
			state: "dry",
			scale: "minimum",
			weightRef: "usda-173468",
		});
		const fixedEgg = withWeight({
			id: "egg",
			name: "beaten egg",
			amount: 1,
			unit: "count",
			state: "beaten",
			scale: "fixed",
			weightRef: "usda-171287",
		});
		assert.equal(
			formatIngredient(lime, 2),
			"juice of about ⅓ lime / 15 g / 15 mL",
		);
		assert.equal(ingredientAmount(minSalt, 2), 1);
		assert.equal(formatIngredient(minSalt, 2), "1 tsp / 6 g / 0.21 oz");
		assert.equal(ingredientAmount(minSalt, 8), 2);
		assert.equal(ingredientAmount(fixedEgg, 8), 1);
		assert.equal(
			formatIngredient({ ...fixedEgg, scale: "linear" }, 2),
			"½ large egg / 25 g / 0.88 oz",
		);

		const allIngredients = recipes.flatMap((recipe) => recipe.ingredients);
		const pressureLiquid = allIngredients.find(
			(item) => item.scale === "minimum" && item.unit === "ml",
		);
		assert.ok(pressureLiquid);
		assert.equal(ingredientAmount(pressureLiquid, 2), pressureLiquid.amount);
		const pressureDisplay = ingredientMeasure(
			pressureLiquid,
			ingredientAmount(pressureLiquid, 2),
			formatQuantity,
		);
		assert.ok(
			pressureDisplay.measurements.some(
				(measure) => measure?.quantity === `${pressureLiquid.amount} mL`,
			),
		);
		assert.equal(
			ingredientGrams(pressureLiquid, ingredientAmount(pressureLiquid, 8)),
			2 * ingredientGrams(pressureLiquid),
		);

		const wholeBatch = allIngredients.find(
			(item) => item.scale === "whole-batch",
		);
		assert.ok(wholeBatch);
		for (const [servings, batches] of [
			[2, 1],
			[4, 1],
			[6, 2],
			[8, 2],
		] as const) {
			assert.equal(
				ingredientAmount(wholeBatch, servings),
				wholeBatch.amount * batches,
			);
		}
		assert.equal(
			ingredientGrams(wholeBatch, ingredientAmount(wholeBatch, 6)),
			2 * ingredientGrams(wholeBatch),
		);

		// Inline synthetic fixtures replace archived chickpea/gnocchi package fixtures.
		const cannedChickpeas = withWeight({
			id: "chickpeas_canned",
			name: "Canned chickpeas",
			amount: 480,
			unit: "g",
			scale: "linear",
			package: { grams: 240, label: "15 oz (425 g) cans", drained: true },
		});
		const shelfGnocchi = withWeight({
			id: "shelf_stable_gnocchi",
			name: "Shelf-stable gnocchi",
			amount: 454,
			unit: "g",
			scale: "linear",
			package: { grams: 454, label: "16 oz (454 g) packages" },
		});
		assert.match(purchaseNote(cannedChickpeas, 2), /About 1 ×/u);
		assert.match(purchaseNote(cannedChickpeas, 8), /About 4 ×/u);
		assert.match(purchaseNote(shelfGnocchi, 8), /Buy 2 ×/u);
		const frittata = recipes.find((recipe) => recipe.key === "frittata");
		assert.ok(frittata);
		const spinach = frittata.ingredients.find(
			(item) => item.id === "spinach_frozen",
		);
		assert.ok(spinach);
		assert.match(purchaseNote(spinach, 8), /Buy 2 ×/u);

		for (const recipe of recipes) {
			assert.ok(recipe.appliancesNeeded.length > 0);
			assert.equal(
				new Set(recipe.appliancesNeeded).size,
				recipe.appliancesNeeded.length,
			);
			assert.ok(
				!recipe.equipment.some((item: string) => /microwave/iu.test(item)) ||
					recipe.appliancesNeeded.includes("Microwave"),
				recipe.id,
			);
			for (const item of recipe.ingredients.filter(
				(candidate) => candidate.displayMeasure === "spoon",
			)) {
				for (const count of SERVING_COUNTS) {
					assert.match(formatIngredient(item, count), /(?:\d+ g|^A pinch$)/u);
				}
			}
		}

		const salmon = recipes.find((recipe) => recipe.key === "salmon");
		assert.ok(salmon);
		const zest = salmon.ingredients.find((item) => item.id === "lemon_zest");
		assert.ok(zest);
		assert.equal(zest.amount, 2);
		assert.equal(formatIngredient(zest, 2), "½ tsp / 1 g / 0.04 oz");

		const spice = syntheticIngredient(1, "g", { displayMeasure: "spoon" });
		assert.equal(formatIngredient(spice, 4), "1 g / 0.04 oz");
		assert.equal(formatIngredient(spice, 2), "A pinch");

		const paprika = syntheticIngredient(2.3, "g");
		for (const [count, expected] of [
			[2, "1 g / 0.04 oz"],
			[4, "2 g / 0.08 oz"],
			[6, "3 g / 0.12 oz"],
			[8, "5 g / 0.16 oz"],
		] as const) {
			assert.equal(formatIngredient(paprika, count), expected);
		}
		assert.ok(isClose(ingredientAmount(paprika, 6), 3.45, 1e-10));

		const water = withWeight({
			id: "water",
			name: "Cold water",
			weightRef: "water",
			amount: 400,
			unit: "ml",
			scale: "linear",
		});
		assert.equal(formatIngredient(water, 4), "about 1 ⅔ cup / 400 g / 400 mL");
		assert.equal(formatIngredient(water, 2), "about ⅚ cup / 200 g / 200 mL");
		assert.equal(water.amount, 400);

		const smoothie = {
			id: "smoothie-fixture",
			type: "smoothie" as const,
			ingredients: [],
			estimatedYieldMl: 800,
			nutrition: {
				kcal: 200,
				protein_g: 10,
				carbs_g: 12,
				fiber_g: 4,
				net_carbs_g: 8,
			},
		};
		const glassNetCarbs = smoothiePortionNutrition(smoothie).net_carbs_g;
		assert.ok(typeof glassNetCarbs === "number");
		assert.ok(isClose(glassNetCarbs, 9.46352946, 1e-7));
		assert.ok(
			isClose(
				smoothiePortionNutrition(smoothie, 4).net_carbs_g,
				glassNetCarbs / 2,
				1e-9,
			),
		);
		const { estimatedYieldMl: _recordedYield, ...unmeasuredSmoothie } =
			smoothie;
		assert.throws(() => smoothiePortionNutrition(unmeasuredSmoothie), /yield/u);
		assert.throws(
			() => smoothiePortionNutrition(smoothie, 0),
			/positive glass/u,
		);

		assert.match(capacityNote(8), /extra pan or basket batches/u);
		assert.match(capacityNote(2), /do not shorten a pressure minimum/u);

		const boundaryMeal = {
			id: "dietary-fixture",
			type: "meal" as const,
			ingredients: [],
			nutrition: {
				kcal: 400,
				protein_g: 35,
				carbs_g: 15.5,
				fiber_g: 3,
				net_carbs_g: 12.5,
			},
			familyOptions: [
				{
					id: "rice",
					nutrition: {
						kcal: 166,
						protein_g: 4,
						carbs_g: 36,
						fiber_g: 0.6,
						net_carbs_g: 35.4,
					},
				},
			],
		};
		assert.equal(dietaryClass(boundaryMeal), "keto");
		assert.equal(
			dietaryClass({
				...boundaryMeal,
				nutrition: {
					...boundaryMeal.nutrition,
					carbs_g: 15.5001,
					net_carbs_g: 12.5001,
				},
			}),
			"nonketo",
		);
		assert.equal(selectedSide(boundaryMeal), undefined);
		assert.equal(selectedSide(boundaryMeal, "stale"), undefined);
		assert.equal(selectedSide(boundaryMeal, ""), undefined);
		assert.equal(
			selectedSide(boundaryMeal, "rice"),
			boundaryMeal.familyOptions[0],
		);
		assert.equal(sideNutrition(boundaryMeal), null);
	});

	it("renders temperatures, cooking geometry, identified quantity templates, ingredient icons, and nested equipment checks", () => {
		assert.equal(temperature(425, "metric"), "220°C (425°F)");
		assert.equal(temperature(165, "metric", true), "74°C (165°F)");
		assert.equal(temperature(145, "metric", true), "63°C (145°F)");
		assert.equal(temperature(165, "us", true), "165°F");

		assert.equal(
			cookText("425°F then 165°F", "metric"),
			"220°C (425°F) then 74°C (165°F)",
		);
		assert.equal(
			cookText("145°F / 160°F", "metric"),
			"63°C (145°F) / 72°C (160°F)",
		);
		assert.equal(
			cookText("½-inch and 1½-inch pieces", "metric"),
			"1.27 cm (½-inch) and 3.81 cm (1½-inch) pieces",
		);
		assert.equal(
			cookText("18×13-inch pan", "metric"),
			"45.72×33.02 cm (18×13-inch) pan",
		);
		assert.equal(
			cookText("3¼ inches across", "metric"),
			"8.26 cm (3¼ inches) across",
		);
		assert.equal(
			cookText("Duo 6QT, 425°F, ½-inch", "us"),
			"Duo 6QT, 425°F, ½-inch",
		);
		assert.equal(
			cookText("¼–½-inch pieces, 1-2 inches, 18×13-inch pan", "metric"),
			"0.64–1.27 cm (¼–½-inch) pieces, 2.54-5.08 cm (1-2 inches), 45.72×33.02 cm (18×13-inch) pan",
		);
		assert.equal(
			cookText("¼–½-inch pieces", "grams"),
			"0.64–1.27 cm (¼–½-inch) pieces",
		);

		const templateRecipe = {
			id: "cooking-example",
			ingredients: [
				{ id: "food", amount: 680, unit: "g", scale: "linear" },
				{ id: "fixed", amount: 2, unit: "g", scale: "fixed" },
				withWeight({
					id: "seasoning",
					amount: 1,
					unit: "packet",
					weightRef: "fajita-packet",
					scale: "linear",
				}),
			] as const,
		};
		assert.equal(
			cookingText(templateRecipe, "Use {{quantity:food:0.5}}.", {
				servings: 2,
				units: "grams",
			}),
			"Use 170 g / 6 oz.",
		);
		assert.equal(
			cookingText(templateRecipe, "Use {{quantity:food:0.5}}.", {
				servings: 2,
				units: "us",
			}),
			"Use 170 g / 6 oz.",
		);
		assert.equal(
			cookingText(templateRecipe, "Use {{quantity:fixed}}.", {
				servings: 8,
				units: "metric",
			}),
			"Use 2 g / 0.07 oz.",
		);
		assert.equal(
			cookingText(templateRecipe, "Season with {{portion:seasoning:tsp:1}}.", {
				servings: 2,
				units: "us",
			}),
			"Season with ½ tsp / 2 g / 0.05 oz.",
		);
		assert.equal(
			cookingText(templateRecipe, "Form {{mass:100}} patties.", {
				servings: 8,
				units: "us",
			}),
			"Form 100 g / 3.53 oz patties.",
		);
		assert.equal(
			cookingText(
				templateRecipe,
				"9 g protein per 100 g; buy a 32-ounce carton.",
				{ units: "us" },
			),
			"9 g protein per 100 g; buy a 32-ounce carton.",
		);
		assert.throws(
			() => cookingText(templateRecipe, "{{quantity:missing}}"),
			/Unknown cooking quantity: cooking-example\/missing/u,
		);
		assert.throws(
			() => cookingText(templateRecipe, "{{quantity:food:bad}}"),
			/Invalid cooking quantity: cooking-example/u,
		);

		assert.equal(ingredientIcon("green beans"), "🫛");
		assert.equal(ingredientIcon("feta cheese"), "🧀");
		assert.equal(ingredientIcon("WATER"), "💧");
		assert.equal(ingredientIcon("unknown ingredient"), "");

		const baked = {
			id: "example",
			flow: {
				root: {
					action: "Bake.",
					equipment: ["Oven"],
					children: [{ ingredientId: "food" }],
				},
			},
		};
		assert.equal(requireOperationEquipment(baked), baked);
		for (const badEquipment of [["Toaster"], ["Oven", "Oven"], []]) {
			assert.throws(
				() =>
					requireOperationEquipment({
						id: "example",
						flow: {
							root: {
								action: "Serve.",
								equipment: ["Oven"],
								children: [
									{
										action: "Bake.",
										equipment: badEquipment,
										children: [{ ingredientId: "food" }],
									},
								],
							},
						},
					}),
				(error: unknown) => {
					assert.ok(error instanceof RecipeLibraryError, String(error));
					assert.deepEqual(error.fault, {
						kind: "invalid-operation-equipment",
						recipeId: "example",
					});
					return true;
				},
			);
		}
	});

	it("keeps all published recipes invariant across the serving matrix in documents, flow grids, and lettuce-wrap HTML", () => {
		const badDisplay =
			/unavailable|unspecified|to taste|NaN|Infinity|undefined|~|^0(?: |g)/u;
		const wholeGrams = /^\d+ g$/u;
		const before = JSON.stringify(recipes);

		for (const recipe of recipes) {
			for (const servings of SERVING_COUNTS) {
				const document = recipeDocument(recipe, {
					servings,
					units: "us",
					familyDiners: servings,
				});
				const grid = flowGrid(recipe, { servings, units: "us" });
				for (const [index, row] of recipe.ingredients.entries()) {
					const amount = ingredientAmount(row, servings);
					const shown = ingredientMeasure(row, amount, formatQuantity);
					assert.equal(shown.grams, ingredientGrams(row, amount));
					assert.equal(document.ingredients[index]?.quantity, shown.quantity);
					assert.ok(
						shown.measurements.length >= 1 && shown.measurements.length <= 3,
					);
					for (const measure of shown.measurements) {
						assert.ok(measure);
						assert.doesNotMatch(measure.quantity, badDisplay);
						assert.ok(
							measure.status !== "mass" ||
								!measure.quantity.endsWith(" g") ||
								wholeGrams.test(measure.quantity),
						);
					}
					const shownAlts = shown.alternatives ?? [];
					for (const [choiceIndex, choice] of (
						row.alternatives || []
					).entries()) {
						const displayed = shownAlts[choiceIndex];
						assert.ok(displayed);
						assert.equal(displayed.name, choice.name);
						assert.ok(displayed.grams > 0);
						const leaves = grid.rows.filter(
							(leaf) => leaf.ingredient.ingredientId === row.id,
						);
						const allocated = leaves.map((leaf) => {
							const cell = leaf.cells.find(
								(item) => item.kind === "ingredient",
							);
							return cell?.kind === "ingredient"
								? cell.alternatives?.[choiceIndex]
								: undefined;
						});
						const sumGrams = allocated.reduce(
							(sum, part) => sum + (part?.grams ?? 0),
							0,
						);
						assert.ok(isClose(sumGrams, displayed.grams));
					}
				}
				for (const option of recipe.familyOptions) {
					for (let diners = 1; diners <= servings; diners++) {
						const shown = ingredientMeasure(
							option,
							option.amount * diners,
							formatQuantity,
						);
						assert.ok(isClose(shown.grams, ingredientGrams(option) * diners));
						assert.ok(shown.measurements.length <= 3);
					}
				}
			}
		}
		assert.equal(JSON.stringify(recipes), before);

		const wraps = recipes.find(
			(recipe) => recipe.id === "source-keto-asian-chicken-lettuce-wraps",
		);
		assert.ok(wraps);
		const expectedMasses = [249 / 4, 236.5882365 / 4, 29.4 * 2] as const;
		for (const servings of SERVING_COUNTS) {
			const document = recipeDocument(wraps, { servings, units: "us" });
			const broth = document.ingredients.find(
				(item: { name: string }) => item.name === "chicken broth",
			);
			assert.ok(broth?.alternatives);
			const choices = [broth, ...broth.alternatives];
			for (const [index, choice] of choices.entries()) {
				const baseMass = expectedMasses[index];
				assert.ok(baseMass !== undefined);
				assert.ok(isClose(choice.grams, (baseMass * servings) / 4, 1e-9));
			}
			const markdown = documentMarkdown(document);
			const html = gridHtml(
				wraps.title,
				flowGrid(wraps, { servings, units: "metric" }),
			);
			const dom = new JSDOM(html);
			try {
				const cell = [
					...dom.window.document.querySelectorAll("th.trn-ingredient"),
				].find((candidate) => candidate.textContent?.includes("chicken broth"));
				assert.ok(cell);
				assert.deepEqual(
					[...cell.querySelectorAll("strong")].map((node) => node.textContent),
					choices.map((choice) => choice.quantity),
				);
				for (const choice of choices) {
					assert.ok(markdown.includes(choice.quantity));
				}
			} finally {
				dom.window.close();
			}
		}
	});

	it("validates every TRN grid for complete non-overlapping spans, HTML escaping, and synthetic pinch/remainder conservation", () => {
		for (const recipe of recipes) {
			assert.equal(validateFlow(recipe), true, recipe.id);
			for (const servings of SERVING_COUNTS) {
				const grid = flowGrid(recipe, { servings, units: "metric" });
				const occupied: boolean[][] = grid.rows.map(() =>
					new Array<boolean>(grid.columns).fill(false),
				);
				for (let rowIndex = 0; rowIndex < grid.rows.length; rowIndex++) {
					const gridRow = grid.rows[rowIndex];
					assert.ok(gridRow);
					for (const cell of gridRow.cells) {
						assert.ok(cell.colspan > 0 && cell.rowspan > 0);
						for (let y = rowIndex; y < rowIndex + cell.rowspan; y++) {
							for (let x = cell.col; x < cell.col + cell.colspan; x++) {
								assert.ok(y < grid.rows.length && x < grid.columns, recipe.id);
								const occupiedRow = occupied[y];
								assert.ok(occupiedRow);
								assert.equal(
									occupiedRow[x],
									false,
									`${recipe.id} overlap ${y},${x}`,
								);
								occupiedRow[x] = true;
							}
						}
					}
				}
				assert.ok(
					occupied.every((row) => row.every(Boolean)),
					recipe.id,
				);
				assert.ok(grid.columns <= 6, `${recipe.id} excessively wide`);
				const last = grid.rows[0]?.cells.at(-1);
				assert.ok(last);
				assert.equal(last.rowspan, grid.rows.length);
				assert.equal(last.col, grid.columns - 1);
			}
		}

		const firstRecipe = recipes[0];
		assert.ok(firstRecipe);
		const withRootChildren = (children: readonly FlowNode[]) => ({
			...firstRecipe,
			flow: {
				...firstRecipe.flow,
				root: { ...firstRecipe.flow.root, children },
			},
		});
		const rootChildren = firstRecipe.flow.root.children;
		const missingLeaf = withRootChildren(rootChildren.slice(0, -1));
		assert.throws(() => validateFlow(missingLeaf), /Unallocated/u);

		const duplicateLeaf = withRootChildren([
			...rootChildren,
			{ ingredientId: "hemp_hearts" },
		]);
		assert.throws(() => validateFlow(duplicateLeaf), /Unbalanced/u);

		const salmon = recipes.find((recipe) => recipe.key === "salmon");
		assert.ok(salmon);
		const salmonHtml = gridHtml(
			salmon.title,
			flowGrid(salmon, { servings: 2, units: "metric" }),
		);
		assert.match(salmonHtml, /A pinch<\/strong> Garlic powder/u);
		assert.match(salmonHtml, /63°C \(145°F\)/u);
		assert.match(salmonHtml, /½ tsp \/ 1 g \/ 0.04 oz<\/strong> Lemon zest/u);

		const special = `Fish & chips <b>"crispy"</b> 'n' salt`;
		const escapedRecipe = {
			...firstRecipe,
			title: special,
			ingredients: firstRecipe.ingredients.map((ingredient, index) =>
				index === 0 ? { ...ingredient, name: special } : ingredient,
			),
		};
		const escapedHtml = gridHtml(
			escapedRecipe.title,
			flowGrid(escapedRecipe, { servings: 4, units: "us" }),
		);
		const expectedEscaped =
			"Fish &amp; chips &lt;b&gt;&quot;crispy&quot;&lt;/b&gt; &#39;n&#39; salt";
		assert.ok(
			escapedHtml.includes(`aria-label="${expectedEscaped} cooking flow`),
		);
		assert.ok(escapedHtml.includes(`</strong> ${expectedEscaped}<small`));
		assert.ok(!escapedHtml.includes(special));
		assert.ok(!escapedHtml.includes("<b>"));

		// Synthetic pinch + remainder fixture replaces archived shawarma fixture.
		const { fixture: pinchFixture } = createPinchRemainderFixture();
		assert.equal(validateFlow(pinchFixture), true);
		const salt = pinchFixture.ingredients.find(
			(item) => item.id === "fine_salt",
		);
		assert.ok(salt);
		const pinchHtml = gridHtml(
			pinchFixture.title,
			flowGrid(pinchFixture, { servings: 4, units: "metric" }),
		);
		assert.match(pinchHtml, /A pinch<\/strong> Fine salt/u);
		assert.match(pinchHtml, /rowspan=/u);
		for (const row of flowGrid(pinchFixture, { servings: 4, units: "grams" })
			.rows) {
			assert.doesNotMatch(
				row.ingredient.quantity,
				/pinch of|remaining|to taste|unavailable/u,
			);
		}
		for (const servings of SERVING_COUNTS) {
			const saltRows = flowGrid(pinchFixture, {
				servings,
				units: "grams",
			}).rows.filter((row) => row.ingredient.ingredientId === "fine_salt");
			assert.equal(saltRows.length, 3);
			const pinchRow = saltRows.find((row) => row.ingredient.share === "pinch");
			assert.ok(pinchRow);
			assert.equal(pinchRow.ingredient.quantity, "A pinch");
			assert.ok(
				isClose(ingredientGrams(salt, pinchRow.ingredient.amount), 0.3, 1e-9),
			);
			const totalGrams: number = saltRows.reduce(
				(sum: number, row) =>
					sum + ingredientGrams(salt, row.ingredient.amount),
				0,
			);
			assert.ok(
				isClose(
					totalGrams,
					ingredientGrams(salt, ingredientAmount(salt, servings)),
					1e-9,
				),
			);
			assert.ok(saltRows.every((row) => row.ingredient.amount > 0));
		}

		const {
			fixture: invalidFraction,
			chickenSalt: firstBranchSalt,
			cauliflowerSalt: secondBranchSalt,
		} = createPinchRemainderFixture();
		firstBranchSalt.fraction = -1;
		secondBranchSalt.fraction = 2;
		assert.throws(
			() => validateFlow(invalidFraction),
			/Invalid ingredient fraction/u,
		);
		firstBranchSalt.fraction = 0.25;
		secondBranchSalt.fraction = 0.5;
		assert.throws(
			() => validateFlow(invalidFraction),
			/Unbalanced symbolic allocation/u,
		);
	});

	it("computes linked daily nutrients, omega-3, nonlinear macros, bone-in yield, and per-diner side nutrition across every serving count", () => {
		for (const recipe of recipes) {
			const rows = NUTRITION_RECIPES[recipe.id];
			assert.ok(rows, recipe.id);
			for (const ingredient of recipe.ingredients) {
				assert.ok(
					rows.some((row) => row.ingredientId === ingredient.id),
					`${recipe.id}/${ingredient.id}`,
				);
			}
			for (const row of rows) {
				const ingredient = recipe.ingredients.find(
					(item) => item.id === row.ingredientId,
				);
				assert.ok(ingredient, `${recipe.id}/${row.ingredientId}`);
				assert.ok(ingredient.amount > 0);
				assert.ok(row.grams > 0);
				assert.ok(
					row.measurementReconciliation.edibleFraction > 0 &&
						row.measurementReconciliation.edibleFraction <= 1,
				);
				assert.ok(
					isClose(
						row.grams,
						row.measurementReconciliation.cookingGrams *
							row.measurementReconciliation.edibleFraction,
					),
					recipe.id,
				);
			}

			const glassFactor =
				recipe.type === "smoothie"
					? (4 * 8 * 29.5735295625) / yieldMl(recipe)
					: 1;

			for (const count of SERVING_COUNTS) {
				const values = dailyNutrition(recipe, count, ingredientAmount);
				const ratioOf = (row: (typeof rows)[number]) => {
					const matched = recipe.ingredients.find(
						(item) => item.id === row.ingredientId,
					);
					const scale: ScaleMode = matched?.scale ?? "linear";
					return PER_DINER[count][scale];
				};
				for (const nutrient of values) {
					const observed: boolean = rows.every((row) =>
						Number.isFinite(readRecordNumber(row.nutrients, nutrient.key)),
					);
					const expected: number | null = observed
						? rows.reduce(
								(sum, row) =>
									sum +
									(((readRecordNumber(row.nutrients, nutrient.key) ?? 0) *
										row.grams) /
										100) *
										ratioOf(row),
								0,
							) * glassFactor
						: null;
					assert.ok(
						isClose(nutrient.amount, expected),
						`${recipe.id}/${count}/${nutrient.key}`,
					);
					assert.equal(
						nutrient.percent,
						expected === null
							? null
							: Math.round((expected / nutrient.dailyValue) * 100),
					);
				}

				const expectedOmega: number =
					rows.reduce(
						(sum, row) =>
							sum +
							(((row.omega3RecordedGramsPer100g ?? 0) * row.grams) / 100) *
								ratioOf(row),
						0,
					) * glassFactor;
				assert.ok(
					isClose(
						recordedOmega3(recipe, count, ingredientAmount),
						expectedOmega,
					),
					`${recipe.id}/${count}/omega3`,
				);

				const actualMacros = macroNutrition(recipe, count, ingredientAmount);
				for (const key of [
					"kcal",
					"protein_g",
					"carbs_g",
					"fiber_g",
				] as const) {
					const nonlinearRows = rows.filter((row) => {
						const matched = recipe.ingredients.find(
							(item) => item.id === row.ingredientId,
						);
						return matched?.scale !== "linear";
					});
					const expectedMacro: number =
						recipe.nutrition[key] +
						nonlinearRows.reduce(
							(sum, row) =>
								sum +
								(((readRecordNumber(row.macros, key) ?? 0) * row.grams) / 100) *
									(ratioOf(row) - 1 / 4),
							0,
						);
					assert.ok(
						isClose(actualMacros[key], expectedMacro),
						`${recipe.id}/${count}/${key}`,
					);
				}
				const { carbs_g: carbs, fiber_g: fiber } = actualMacros;
				assert.ok(carbs !== null && fiber !== null, recipe.id);
				assert.ok(
					isClose(
						actualMacros.net_carbs_g,
						Math.max(0, carbs - fiber - (actualMacros.erythritol_g ?? 0)),
					),
					`${recipe.id}/net carbs`,
				);
			}

			for (const option of recipe.familyOptions) {
				const before = structuredClone(recipe);
				const familyRows = NUTRITION_FAMILY_OPTIONS[recipe.id];
				assert.ok(familyRows, recipe.id);
				const row = familyRows.find((item) => item.ingredientId === option.id);
				assert.ok(row, `${recipe.id}/${option.id}`);
				const actualSide = sideNutrition(recipe, option.id);
				assert.ok(actualSide);
				for (const key of [
					"kcal",
					"protein_g",
					"carbs_g",
					"fiber_g",
				] as const) {
					assert.ok(
						isClose(
							actualSide[key],
							((readRecordNumber(row.macros, key) ?? 0) * row.grams) / 100,
						),
						`${recipe.id}/${option.id}/${key}`,
					);
				}
				const fat = row.nutrients.fat;
				assert.ok(typeof fat === "number", `${recipe.id}/${option.id}/fat`);
				assert.ok(
					isClose(actualSide.fat_g, (fat * row.grams) / 100),
					`${recipe.id}/${option.id}/fat`,
				);
				assert.deepEqual(recipe, before);
				assert.equal(sideNutrition(recipe, "missing"), null);
			}
		}

		for (const smoothie of recipes.filter(
			(recipe) => recipe.type === "smoothie",
		)) {
			assert.ok(
				isClose(
					smoothiePortionNutrition(smoothie).kcal,
					(smoothie.nutrition.kcal * 4 * 8 * 29.5735295625) / yieldMl(smoothie),
				),
				smoothie.id,
			);
		}

		const smokyChicken = recipes.find(
			(recipe) => recipe.key === "smoky_chicken",
		);
		assert.ok(smokyChicken);
		const pepperRow = NUTRITION_RECIPES[smokyChicken.id]?.find(
			(row) => row.ingredientId === "black_pepper",
		);
		assert.ok(pepperRow);
		assert.ok(isClose(pepperRow.grams, 0.575));
		assert.equal(pepperRow.macros.kcal, 251);
		assert.equal(pepperRow.nutrients.sodium, 20);
		assert.equal(pepperRow.omega3RecordedGramsPer100g, 0.152);
		const kcalAt = (count: number) => {
			const { kcal } = macroNutrition(smokyChicken, count, ingredientAmount);
			assert.ok(kcal !== null);
			return kcal;
		};
		assert.ok(
			isClose(kcalAt(2) - kcalAt(8), ((251 * 0.575) / 100) * (1 / 2 - 1 / 8)),
		);
		assert.ok(
			isClose(
				recordedOmega3(smokyChicken, 2, ingredientAmount) -
					recordedOmega3(smokyChicken, 8, ingredientAmount),
				((0.152 * 0.575) / 100) * (1 / 2 - 1 / 8),
			),
		);
		const sodiumAt = (count: number) =>
			dailyNutrition(smokyChicken, count, ingredientAmount).find(
				(nutrient: { key: string }) => nutrient.key === "sodium",
			)?.amount ?? 0;
		assert.ok(
			isClose(
				sodiumAt(2) - sodiumAt(8),
				((20 * 0.575) / 100) * (1 / 2 - 1 / 8),
			),
		);

		// Deduplicated bone-in pork 80% edible yield check (32 oz * 0.8 = 725.747792 g).
		const porkRows =
			NUTRITION_RECIPES[
				"source-pan-seared-pork-chops-with-creamy-pan-gravy-and-garlicky-green-beans"
			];
		assert.ok(porkRows);
		const porkChop = porkRows.find(
			(row) => row.ingredientId === "ingredient-1",
		);
		assert.ok(porkChop);
		assert.ok(isClose(porkChop.grams, 32 * 28.349523125 * 0.8));
		assert.ok(isClose(porkChop.measurementReconciliation.edibleFraction, 0.8));

		assert.equal(nutrientAmount(0.03), "<0.1");
		assert.equal(nutrientAmount(null), "—");
		assert.equal(nutrientAmount(0), "0");

		const linkedRecipe = recipes[0];
		assert.ok(linkedRecipe);
		const brokenLink = { ...linkedRecipe, ingredients: [] };
		assert.throws(
			() => dailyNutrition(brokenLink, 4, ingredientAmount),
			/Invalid nutrition ingredient link/u,
		);
		assert.throws(
			() => recordedOmega3(brokenLink, 4, ingredientAmount),
			/Invalid nutrition ingredient link/u,
		);
		assert.throws(
			() => macroNutrition(brokenLink, 4, ingredientAmount),
			/Invalid nutrition ingredient link/u,
		);
	});

	it("exports consistent JSON bundles, Markdown documents, pressure-liquid scaling, optional sides, and smoothie cold prep", () => {
		// Deduplicated pressure-liquid broth formula check across servingNutrition and recipeDocument.
		const salsaChicken = recipes.find(
			(recipe) => recipe.key === "salsa_chicken",
		);
		assert.ok(salsaChicken);
		const brothExtra = (375 * 240) / 236.5882365 / 400;
		const twoServingMacros = servingNutrition(salsaChicken, 2);
		assert.ok(
			isClose(
				twoServingMacros.kcal,
				salsaChicken.nutrition.kcal + brothExtra * 7,
				1e-10,
			),
		);
		assert.ok(
			isClose(
				twoServingMacros.protein_g,
				salsaChicken.nutrition.protein_g + brothExtra * 1.36,
				1e-10,
			),
		);
		assert.ok(
			isClose(
				twoServingMacros.carbs_g,
				salsaChicken.nutrition.carbs_g + brothExtra * 0.38,
				1e-10,
			),
		);
		assert.deepEqual(servingNutrition(salsaChicken, 4), {
			...salsaChicken.nutrition,
			fat_g: 13.30389625,
		});
		assert.deepEqual(servingNutrition(salsaChicken, 8), {
			...salsaChicken.nutrition,
			fat_g: 13.30389625,
		});

		const firstOption = salsaChicken.familyOptions[0];
		assert.ok(firstOption);
		const salsaDoc = recipeDocument(salsaChicken, {
			servings: 2,
			units: "metric",
			familyDiners: 1,
			familyChoice: { [salsaChicken.id]: firstOption.id },
		});
		const brothIngredient = salsaDoc.ingredients.find(
			(item: { name: string }) => /broth/iu.test(item.name),
		);
		assert.ok(brothIngredient);
		assert.equal(brothIngredient.quantity, "about 1 ⅝ cup / 380 g / 375 mL");
		assert.ok(
			salsaDoc.cookingFlow.prep.some((step: string) =>
				step.includes("at least 375 mL"),
			),
		);
		assert.ok(isClose(salsaDoc.nutrition.kcal, twoServingMacros.kcal, 1e-9));
		assert.equal(salsaDoc.sideDiners, 1);
		assert.ok(
			salsaDoc.cookingFlow.prep.some((step: string) =>
				step.includes("Heat ready-cooked rice."),
			),
		);
		assert.ok(salsaDoc.sideIngredient);
		assert.equal(salsaDoc.steps.length, salsaChicken.steps.length);
		assert.equal(salsaDoc.sharedTable, salsaChicken.sharedTable);
		assert.ok(
			documentMarkdown(salsaDoc).includes(
				`## For a shared table\n\n${salsaChicken.sharedTable}`,
			),
		);
		assert.match(
			documentMarkdown(
				recipeDocument(salsaChicken, { servings: 2, units: "metric" }),
			),
			/74°C \(165°F\)/u,
		);
		assert.ok(
			salsaDoc.sources.every((source: { url: string }) =>
				source.url.startsWith("https://"),
			),
		);

		const beforeSalsa = structuredClone(salsaChicken);
		const expectedSide = sideNutrition(salsaChicken, firstOption.id);
		assert.ok(expectedSide);
		for (const servings of SERVING_COUNTS) {
			const baseOnly = recipeDocument(salsaChicken, { servings });
			for (const diners of [1, servings]) {
				const bundle = recipeBundle([salsaChicken], {
					servings,
					familyDiners: diners,
					familyChoice: { [salsaChicken.id]: firstOption.id },
				});
				assert.equal(bundle.schemaVersion, 2);
				const document = JSON.parse(JSON.stringify(bundle)).recipes[0];
				assert.deepEqual(document.sideNutritionPerDiner, expectedSide);
				assert.deepEqual(document.nutrition, baseOnly.nutrition);
				assert.equal(document.sideDiners, diners);
				assert.equal(document.sideIngredient.choiceId, firstOption.id);
				assert.ok(
					documentMarkdown(document).includes(
						`Selected optional side only, per diner: Calories: ${firstOption.nutrition.kcal.toFixed(0)} kcal; protein: ${firstOption.nutrition.protein_g.toFixed(1)} g; fat: ${(expectedSide.fat_g ?? 0).toFixed(1)} g`,
					),
				);
			}
			for (const choice of [undefined, "", "stale"]) {
				const none = recipeDocument(salsaChicken, {
					servings,
					familyDiners: servings,
					familyChoice: { [salsaChicken.id]: choice },
				});
				assert.equal(none.sideNutritionPerDiner, null);
				assert.equal(none.sideIngredient, null);
				assert.equal(none.sideDiners, 0);
				assert.deepEqual(none.nutrition, baseOnly.nutrition);
				assert.ok(
					!documentMarkdown(none).includes(
						"Selected optional side only, per diner:",
					),
				);
			}
		}
		const disabled = recipeDocument(salsaChicken, {
			familyDiners: 0,
			familyChoice: { [salsaChicken.id]: firstOption.id },
		});
		assert.equal(disabled.sideNutritionPerDiner, null);
		assert.equal(disabled.sideIngredient, null);
		assert.deepEqual(salsaChicken, beforeSalsa);

		const turkey = recipes.find((recipe) => recipe.key === "turkey");
		assert.ok(turkey);
		const pita = turkey.familyOptions.find(
			(option: { id: string }) => option.id === "pita_one",
		);
		assert.ok(pita);
		const turkeyDoc = recipeDocument(turkey, {
			servings: 8,
			units: "metric",
			familyDiners: 3,
			familyChoice: { [turkey.id]: pita.id },
		});
		assert.ok(turkeyDoc.sideIngredient);
		assert.equal(turkeyDoc.sideIngredient.choiceId, pita.id);
		assert.equal(turkeyDoc.sideIngredient.quantity, "180 g / 6.35 oz");
		assert.ok(turkeyDoc.allergens.includes("wheat"));
		assert.ok(
			turkeyDoc.ingredients.every(
				(item: { state: unknown }) => typeof item.state === "string",
			),
		);
		assert.match(turkeyDoc.capacity, /extra pan or basket batches/u);
		assert.match(turkeyDoc.disclaimer, /not been kitchen-tested/u);
		const oliveOil = turkeyDoc.ingredients.find(
			(item: { name: string }) => item.name === "Olive oil",
		);
		assert.ok(oliveOil);
		assert.match(oliveOil.quantity, /mL$/u);
		const noFamilyTurkey = recipeDocument(turkey, { familyDiners: 0 });
		assert.equal(noFamilyTurkey.sideIngredient, null);
		assert.ok(!noFamilyTurkey.allergens.includes("wheat"));

		const fullBundle = JSON.parse(
			JSON.stringify(
				recipeBundle(recipes, { servings: 4, units: "us", familyDiners: 0 }),
			),
		);
		assert.equal(fullBundle.schemaVersion, 2);
		assert.equal(fullBundle.recipes.length, recipes.length);
		assert.equal(
			new Set(
				fullBundle.recipes.map((doc: { recipeId: string }) => doc.recipeId),
			).size,
			recipes.length,
		);
		assert.ok(
			fullBundle.recipes.every(
				(doc: {
					sources: unknown[];
					steps: unknown[];
					ingredients: unknown[];
					image: unknown;
				}) =>
					doc.sources.length > 0 &&
					doc.steps.length > 0 &&
					doc.ingredients.length > 0 &&
					Boolean(doc.image),
			),
		);

		for (const [id, instruction] of [
			[
				"lemon-chicken-potatoes-and-green-beans",
				"Roast separately on a lined tray",
			],
			[
				"source-grilled-bruschetta-chicken",
				"Simmer separately for 5–8 minutes",
			],
		] as const) {
			const meal = recipes.find((recipe) => recipe.id === id);
			assert.ok(meal, id);
			const selected = recipeDocument(meal, {
				servings: 4,
				familyDiners: 2,
				familyChoice: { [id]: meal.familyOptions[0]?.id },
			});
			assert.equal(selected.sideDiners, 2);
			assert.ok(
				selected.cookingFlow.prep.some((step: string) =>
					step.includes(instruction),
				),
			);
			assert.ok(
				selected.cookingFlow.prep.every(
					(step: string) =>
						!step.includes("Warm the optional side per package"),
				),
			);
			assert.deepEqual(selected.nutrition, recipeDocument(meal).nutrition);
		}

		for (const [id, netCarbs] of [
			["strawberry-hemp-smoothie", 8.282],
			["cucumber-spinach-lime-smoothie", 6.8546],
		] as const) {
			const smoothie = recipes.find((recipe) => recipe.id === id);
			assert.ok(smoothie, id);
			assert.equal(smoothie.type, "smoothie");
			assert.equal(recipeDocument(smoothie).dietaryClassification, "keto");
			assert.ok(isClose(smoothie.nutrition.net_carbs_g, netCarbs, 1e-9));
			for (const servings of SERVING_COUNTS) {
				const doc = recipeDocument(smoothie, { servings, units: "metric" });
				const yogurt = doc.ingredients.find(
					(item: { name: string }) => item.name === "Plain lowfat Greek yogurt",
				);
				assert.ok(yogurt);
				assert.ok(
					yogurt.measurements.some(
						(measure: { quantity: string }) =>
							measure.quantity === `${100 * servings} g`,
					),
				);
				assert.ok(
					isClose(
						doc.nutrition.net_carbs_g,
						(netCarbs * 4 * 236.5882365) / yieldMl(smoothie),
						1e-9,
					),
				);
				assert.equal(
					doc.nutritionHeading,
					"Nutrition per 8 fl oz (237 mL) glass",
				);
				assert.match(doc.capacity, /two servings/u);
				assert.match(doc.safety, /chilled/u);
				assert.doesNotMatch(doc.safety, /poultry|thermometer/u);
				assert.doesNotMatch(doc.leftovers, /reheat/u);
				assert.equal(
					doc.cookingFlow.rows
						.flat()
						.filter((cell: { kind: string }) => cell.kind === "ingredient")
						.length,
					smoothie.ingredients.length,
				);
			}
		}
	});

	it("emits accurate Recipe JSON-LD with canonical images, instructions, nutrition portions, and source citations", () => {
		const isoDuration = /^PT[0-9]+(?:\.[0-9]+)?M$/u;
		for (const recipe of recipes) {
			const structured = recipeStructuredData(recipe, SITE_URL);
			const document = recipeDocument(recipe);
			assert.equal(structured["@type"], "Recipe");
			assert.equal(structured.name, recipe.title);
			assert.equal(
				structured.image.url,
				new URL(recipe.image.src, SITE_URL).href,
			);
			assert.equal(
				structured.recipeIngredient.length,
				recipe.ingredients.length,
			);
			assert.ok(
				structured.recipeIngredient.every((line: string, index: number) =>
					line.startsWith(`${document.ingredients[index]?.quantity} `),
				),
			);
			assert.deepEqual(
				structured.recipeInstructions.map(
					(step: { text: string }) => step.text,
				),
				[
					...document.cookingFlow.prep,
					...document.steps.map((step: { text: string }) => step.text),
				],
			);
			assert.equal(
				readRecordString(structured.nutrition, "calories"),
				`${document.nutrition.kcal?.toFixed(0)} kcal`,
			);
			assert.equal(
				readRecordString(structured.nutrition, "carbohydrateContent"),
				`${document.nutrition.carbs_g?.toFixed(1)} g`,
			);
			assert.equal(
				structured.publisher["@id"],
				"https://www.jsolly.com/#organization",
			);
			assert.ok(!("suitableForDiet" in structured));
			assert.ok(!("prepTime" in structured));
			assert.ok(!("cookTime" in structured));
			const expectedTime =
				recipe.totalMin !== null &&
				recipe.totalMin > 0 &&
				recipe.totalMin === recipe.totalMax
					? `PT${recipe.totalMin}M`
					: undefined;
			assert.equal(structured.totalTime, expectedTime);
			const expectedYield =
				recipe.type === "smoothie"
					? `${(yieldMl(recipe) / (8 * 29.5735295625)).toFixed(1)} estimated 8 fl oz (237 mL) glasses`
					: "4 servings";
			assert.equal(structured.recipeYield, expectedYield);
			assert.equal(
				structured.nutrition.servingSize,
				recipe.type === "smoothie"
					? "1 estimated 8 fl oz (237 mL) glass"
					: "1 serving",
			);
		}
		assert.ok(
			recipes
				.map((recipe) => recipeStructuredData(recipe, SITE_URL).totalTime)
				.filter((time): time is string => typeof time === "string")
				.every((time) => isoDuration.test(time)),
		);

		const adaptedMissingTime = recipes.find(
			(item) => item.sourceRecipe && item.totalMax === null,
		);
		assert.ok(adaptedMissingTime?.sourceRecipe);
		const structuredMissing = recipeStructuredData(
			adaptedMissingTime,
			SITE_URL,
		);
		assert.equal(
			structuredMissing.isBasedOn,
			adaptedMissingTime.sourceRecipe.resolvedUrl ??
				adaptedMissingTime.sourceRecipe.url,
		);
		assert.deepEqual(
			structuredMissing.citation,
			adaptedMissingTime.sources.map((source: { url: string }) => source.url),
		);
		assert.ok(!("author" in structuredMissing));
		assert.ok(!("totalTime" in structuredMissing));
	});
});
