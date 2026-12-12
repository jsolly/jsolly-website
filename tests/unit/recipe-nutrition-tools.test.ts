import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import {
	observedProfile,
	reconcileNutrition,
} from "../../src/components/recipes/tools/reconcile-nutrition.mjs";
import { refreshModels } from "../../src/components/recipes/tools/refresh-nutrition.mjs";
import {
	loadUsdaKey,
	lookup,
} from "../../src/components/recipes/tools/usda.mjs";

const TOOLS_DIR = new URL(
	"../../src/components/recipes/tools/",
	import.meta.url,
);
const USDA_KEY = "fixture-only-usda-key-not-a-real-key";
const USDA_FOOD = {
	fdcId: 168462,
	description: "Spinach, raw",
	dataType: "SR Legacy",
	foodNutrients: [
		{ nutrient: { id: 1003, name: "Protein", unitName: "g" }, amount: 2.86 },
	],
};

function readKey<T>(record: Record<string, T>, key: string): T | undefined {
	return record[key];
}

function callLookup(
	args: string[],
	options: {
		readKey?: () => Promise<string> | string;
		fetchImpl?: (url: string | URL, init?: RequestInit) => unknown;
	},
) {
	return Reflect.apply(lookup, undefined, [args, options]);
}

function callLoadUsdaKey(input: unknown): Promise<string> {
	return Reflect.apply(loadUsdaKey, undefined, [input]);
}

function callReconcile(
	modelInput: unknown,
	recipesInput: unknown,
	deps: Record<string, unknown>,
) {
	return Reflect.apply(reconcileNutrition, undefined, [
		modelInput,
		recipesInput,
		deps,
	]);
}

function callRefresh(
	modelInput: unknown,
	recipesInput: unknown,
	foods: Map<number, unknown>,
	date: string,
) {
	return Reflect.apply(refreshModels, undefined, [
		modelInput,
		recipesInput,
		foods,
		date,
	]);
}

describe("nutrition reconciliation", () => {
	const baseMacros = { kcal: 200, protein_g: 20, carbs_g: 4, fiber_g: 1 };
	const baseModel = {
		nutrients: [],
		recipes: {
			meal: [
				{
					food: "meat",
					ingredientId: "meat",
					grams: 80,
					macros: baseMacros,
					nutrients: { sodium: 50 },
				},
			],
		},
	};
	interface ReconciliationRecipesFixture {
		baseServings: number;
		recipes: {
			id: string;
			ingredients: {
				id: string;
				name: string;
				amount: number;
				unit: string;
				state: string;
				scale: string;
				measurementProvenance?: { massBasis: string };
			}[];
			familyOptions: Record<string, unknown>[];
			nutrition: Record<string, number | null>;
		}[];
	}
	const baseRecipes: ReconciliationRecipesFixture = {
		baseServings: 4,
		recipes: [
			{
				id: "meal",
				ingredients: [
					{
						id: "meat",
						name: "Bone-in meat",
						amount: 100,
						unit: "g",
						state: "raw",
						scale: "linear",
						measurementProvenance: { massBasis: "as-purchased" },
					},
					{
						id: "pepper",
						name: "Black pepper",
						amount: 2,
						unit: "g",
						state: "ground",
						scale: "fixed",
					},
				],
				familyOptions: [],
				nutrition: {
					kcal: 40,
					protein_g: 4,
					carbs_g: 0.8,
					fiber_g: 0.2,
					net_carbs_g: 0.6,
				},
			},
		],
	};
	const dependencies = {
		gramsForIngredient: (ingredient: { amount: number }) => ingredient.amount,
		macroProfile: () => baseMacros,
		profileForIngredient: () => ({
			macros: { kcal: 250, protein_g: 10, carbs_g: 60, fiber_g: 25 },
			nutrients: { sodium: 20 },
		}),
	};

	it("keeps bone refuse out, stays repeatable, clears stale erythritol, and reconciles publisher claims and family additions", () => {
		const before = JSON.stringify({ model: baseModel, recipes: baseRecipes });
		const result = callReconcile(baseModel, baseRecipes, dependencies);
		const rows = result.nutrition.recipes.meal;
		assert.deepEqual(
			rows.map((row: { ingredientId: string; grams: number }) => [
				row.ingredientId,
				row.grams,
			]),
			[
				["meat", 80],
				["pepper", 2],
			],
		);
		assert.equal(rows[0].measurementReconciliation.edibleFraction, 0.8);
		assert.deepEqual(result.recipes.recipes[0].nutrition, {
			kcal: 41.25,
			protein_g: 4.05,
			carbs_g: 1.1,
			fiber_g: 0.325,
			net_carbs_g: 0.7750000000000001,
		});
		assert.deepEqual(
			callReconcile(result.nutrition, result.recipes, dependencies),
			result,
		);
		assert.equal(
			JSON.stringify({ model: baseModel, recipes: baseRecipes }),
			before,
		);

		const stale = structuredClone(result.recipes);
		stale.recipes[0].nutrition.erythritol_g = 99;
		assert.equal(
			Object.hasOwn(
				callReconcile(result.nutrition, stale, dependencies).recipes.recipes[0]
					.nutrition,
				"erythritol_g",
			),
			false,
		);
		const larger = structuredClone(result.recipes);
		larger.recipes[0].ingredients[0].amount = 200;
		assert.equal(
			callReconcile(result.nutrition, larger, dependencies).nutrition.recipes
				.meal[0].grams,
			160,
		);

		const unobservedModel = structuredClone(baseModel);
		Reflect.set(unobservedModel.recipes.meal[0]?.macros ?? {}, "kcal", null);
		const claimedRecipes = structuredClone(baseRecipes);
		Reflect.set(claimedRecipes.recipes[0] ?? {}, "sourceRecipe", {
			sourceNutrition: { calories: "40 kcal" },
			nutritionEstimate: { estimatedMacroFields: [] },
		});
		const claimedResult = callReconcile(
			unobservedModel,
			claimedRecipes,
			dependencies,
		);
		assert.equal(claimedResult.recipes.recipes[0].nutrition.kcal, 41.25);
		assert.deepEqual(
			claimedResult.recipes.recipes[0].sourceRecipe.sourceNutrition,
			{ calories: "40 kcal" },
		);
		assert.deepEqual(
			claimedResult.recipes.recipes[0].sourceRecipe.nutritionEstimate
				.publisherBaselineFields,
			["kcal"],
		);
		const changedMass = structuredClone(claimedResult.recipes);
		changedMass.recipes[0].ingredients[0].amount = 200;
		assert.throws(
			() => callReconcile(claimedResult.nutrition, changedMass, dependencies),
			{ message: "Unobserved kcal changed mass: meal/meat" },
		);

		const orphanModel = structuredClone(baseModel);
		if (orphanModel.recipes.meal[0]) {
			orphanModel.recipes.meal[0].ingredientId = "orphan";
		}
		assert.throws(() => callReconcile(orphanModel, baseRecipes, dependencies), {
			message: "Unlinked nutrition row: meal/orphan",
		});
		assert.throws(
			() =>
				callReconcile(baseModel, baseRecipes, {
					...dependencies,
					profileForIngredient: () => undefined,
				}),
			{
				message:
					"Missing reviewed nutrient profile: meal/pepper (Black pepper)",
			},
		);

		const riceInput = structuredClone(baseRecipes);
		if (riceInput.recipes[0]) {
			riceInput.recipes[0].familyOptions = [
				{ id: "rice", amount: 80, unit: "g" },
			];
		}
		const riceResult = callReconcile(baseModel, riceInput, {
			...dependencies,
			familyProfile: () => ({
				macros: { kcal: 130, protein_g: 2.69, carbs_g: 28.17, fiber_g: 0.4 },
				nutrients: {},
			}),
		});
		assert.equal(
			riceResult.recipes.recipes[0].familyOptions[0].nutrition.kcal,
			104,
		);
		assert.equal(
			riceResult.nutrition.familyOptions.meal[0].ingredientId,
			"rice",
		);
		assert.equal(riceResult.nutrition.familyOptions.meal[0].grams, 80);

		const breadInput = structuredClone(baseRecipes);
		if (breadInput.recipes[0]) {
			breadInput.recipes[0].familyOptions = [
				{ id: "bread", amount: 50, unit: "g" },
			];
		}
		const breadResult = callReconcile(baseModel, breadInput, {
			...dependencies,
			familyProfile: () => ({
				macros: { kcal: 200, protein_g: null, carbs_g: 30, fiber_g: null },
				nutrients: {},
			}),
		});
		assert.deepEqual(
			breadResult.recipes.recipes[0].familyOptions[0].nutrition,
			{
				kcal: 100,
				protein_g: null,
				carbs_g: 15,
				fiber_g: null,
				net_carbs_g: null,
			},
		);
		assert.equal(
			breadResult.nutrition.familyOptions.meal[0].macros.fiber_g,
			null,
		);
	});

	it("extracts USDA observed profiles with omega-3 totals, microgram normalization, and strict validation", () => {
		const omegaRow = observedProfile(
			{
				fdcId: 1,
				description: "Food",
				foodNutrients: [
					{ nutrient: { id: 1008, unitName: "kcal" }, amount: 20 },
					{ nutrient: { id: 1404, unitName: "g" }, amount: 0.1 },
					{ nutrient: { id: 1278, unitName: "g" }, amount: 0.2 },
					{ nutrient: { id: 1272, unitName: "g" }, amount: 0.3 },
					{ nutrient: { id: 1406, unitName: "g" }, amount: 9 },
				],
			},
			[{ key: "sodium", usdaId: 1093, unit: "mg" }],
		);
		assert.deepEqual(omegaRow.nutrients, {});
		assert.equal(readKey(omegaRow.macros, "kcal"), 20);
		assert.equal(readKey(omegaRow.macros, "protein_g"), null);
		assert.ok(Math.abs(omegaRow.omega3RecordedGramsPer100g - 0.6) < 1e-12);

		const nutrients = [{ key: "sodium", usdaId: 1093, unit: "mg" }];
		const nutrientSpecs: [number, string][] = [
			[1093, "mg"],
			[1008, "kcal"],
			[1404, "g"],
		];
		for (const [id, unitName] of nutrientSpecs) {
			const valid = { nutrient: { id, unitName }, amount: 1 };
			const food = {
				fdcId: 123,
				description: "Food",
				foodNutrients: [valid, structuredClone(valid)],
			};
			assert.throws(() => observedProfile(food, nutrients), {
				message: `Duplicate nutrient ${id} in FDC 123`,
			});
			food.foodNutrients = [
				{ nutrient: { id, unitName: "invalid-unit" }, amount: 1 },
			];
			assert.throws(() => observedProfile(food, nutrients), {
				message: `Invalid nutrient ${id} in FDC 123`,
			});
			food.foodNutrients = [{ nutrient: { id, unitName }, amount: -1 }];
			assert.throws(() => observedProfile(food, nutrients), {
				message: `Invalid nutrient ${id} in FDC 123`,
			});
		}

		const zeroVsMissing = observedProfile(
			{
				fdcId: 123,
				description: "Food",
				foodNutrients: [
					{ nutrient: { id: 1008, unitName: "kcal" } },
					{ nutrient: { id: 1003, unitName: "g" }, amount: 0 },
					{ nutrient: { id: 1093, unitName: "mg" } },
					{ nutrient: { id: 1178, unitName: "µg" }, amount: 2 },
				],
			},
			[
				{ key: "sodium", usdaId: 1093, unit: "mg" },
				{ key: "vitamin_b12", usdaId: 1178, unit: "mcg" },
			],
		);
		assert.deepEqual(zeroVsMissing.nutrients, { vitamin_b12: 2 });
		assert.deepEqual(zeroVsMissing.macros, {
			kcal: null,
			protein_g: 0,
			carbs_g: null,
			fiber_g: null,
		});
		assert.equal(zeroVsMissing.omega3RecordedGramsPer100g, 0);
	});
});

describe("USDA nutrition refresh", () => {
	const source = "https://fdc.nal.usda.gov/food-details/123/nutrients";
	const row = {
		food: "ingredient-1",
		source,
		grams: 400,
		nutrients: { iron: 1, fat: 2, vitamin_b12: null, vitamin_d: null },
		macros: { kcal: 10, protein_g: 1, carbs_g: 2, fiber_g: 0 },
		assumedMacroFields: ["fiber_g"],
	};
	const model = {
		nutrients: [
			{ key: "iron", usdaId: 1089, unit: "mg" },
			{ key: "fat", usdaId: 1004, unit: "g" },
			{ key: "vitamin_b12", usdaId: 1178, unit: "mcg" },
			{ key: "vitamin_d", usdaId: 1114, unit: "mcg" },
		],
		recipes: { one: [row] },
	};
	const recipes = {
		baseServings: 4,
		recipes: [
			{
				id: "one",
				nutrition: {
					kcal: 10,
					protein_g: 9,
					carbs_g: 2,
					fiber_g: 0,
					net_carbs_g: 2,
				},
				sourceRecipe: {
					nutritionEstimate: { estimatedMacroFields: ["kcal"] },
				},
			},
		],
	};
	const food = {
		fdcId: 123,
		dataType: "SR Legacy",
		foodNutrients: [
			{ nutrient: { id: 1089, unitName: "mg" }, amount: 3 },
			{ nutrient: { id: 1178, unitName: "µg" }, amount: 0.4 },
			{ nutrient: { id: 1087, unitName: "mg" }, amount: 50 },
			{ nutrient: { id: 1008, unitName: "kcal" }, amount: 20 },
			{ nutrient: { id: 1079, unitName: "g" }, amount: 4 },
		],
	};

	it("recomputes macros, preserves assumed/brand/label/erythritol overrides, and rejects invalid USDA food records", () => {
		const inputs = structuredClone(recipes);
		if (inputs.recipes[0]) {
			inputs.recipes[0].nutrition.carbs_g = 12;
		}
		const firstFood = structuredClone(food);
		firstFood.foodNutrients.push(
			{ nutrient: { id: 1003, unitName: "g" }, amount: 9 },
			{ nutrient: { id: 1005, unitName: "g" }, amount: 12 },
		);
		const secondFood = structuredClone(firstFood);
		secondFood.fdcId = 456;
		const secondKcal = secondFood.foodNutrients.find(
			(entry) => entry.nutrient.id === 1008,
		);
		const secondFiber = secondFood.foodNutrients.find(
			(entry) => entry.nutrient.id === 1079,
		);
		assert.ok(secondKcal);
		assert.ok(secondFiber);
		secondKcal.amount = 40;
		secondFiber.amount = 8;

		const refreshed = callRefresh(
			{
				...model,
				recipes: {
					one: [
						{
							...structuredClone(row),
							grams: 150,
							macros: { kcal: 10, protein_g: 9, carbs_g: 12, fiber_g: 0 },
						},
						{
							...structuredClone(row),
							source: "https://fdc.nal.usda.gov/food-details/456/nutrients",
							grams: 250,
							macros: { kcal: 10, protein_g: 9, carbs_g: 12, fiber_g: 0 },
							assumedMacroFields: [],
						},
					],
				},
			},
			inputs,
			new Map([
				[123, firstFood],
				[456, secondFood],
			]),
			"2026-10-13",
		);
		assert.deepEqual(refreshed.nutrition.recipes.one[0].nutrients, {
			iron: 3,
			vitamin_b12: 0.4,
			vitamin_d: null,
		});
		assert.equal(
			refreshed.nutrition.recipes.one[0].nutrients.calcium,
			undefined,
		);
		assert.equal(refreshed.nutrition.recipes.one[0].macros.fiber_g, 0);
		assert.equal(refreshed.recipes.recipes[0].nutrition.kcal, 32.5);
		assert.equal(refreshed.recipes.recipes[0].nutrition.fiber_g, 5);
		assert.equal(refreshed.recipes.recipes[0].nutrition.net_carbs_g, 7);
		assert.equal(refreshed.recipes.recipes[0].nutrition.protein_g, 9);
		assert.equal(row.nutrients.iron, 1);

		const hybrid = { ...row, food: "yeast" };
		const brand = { ...row, source: "https://example.com/label" };
		const skipped = callRefresh(
			{ ...model, recipes: { one: [hybrid, brand] } },
			{ ...recipes, recipes: [] },
			new Map(),
			"2026-10-13",
		);
		assert.deepEqual(skipped.nutrition.recipes.one, [hybrid, brand]);
		assert.equal(skipped.receipt.skippedRows.length, 2);

		assert.throws(
			() =>
				callRefresh(
					model,
					recipes,
					new Map([[123, { ...food, dataType: "Branded" }]]),
					"today",
				),
			{ message: "Missing reviewed SR Legacy/FNDDS record 123" },
		);
		assert.throws(
			() =>
				callRefresh(
					model,
					recipes,
					new Map([
						[
							123,
							{
								...food,
								foodNutrients: [
									{ nutrient: { id: 1089, unitName: "g" }, amount: 1 },
								],
							},
						],
					]),
					"today",
				),
			{ message: "Invalid nutrient 1089 in FDC 123" },
		);
		assert.throws(
			() =>
				callRefresh(
					model,
					recipes,
					new Map([[123, { ...food, foodNutrients: [] }]]),
					"today",
				),
			{ message: "Missing kcal observation for one" },
		);

		const labelResult = callRefresh(
			{
				...model,
				recipes: {
					one: [
						{
							...structuredClone(row),
							macroSource: "https://example.com/reviewed-label",
						},
					],
				},
			},
			{ ...recipes, recipes: [] },
			new Map([[123, food]]),
			"today",
		);
		assert.deepEqual(labelResult.nutrition.recipes.one[0].macros, row.macros);
		assert.equal(labelResult.nutrition.recipes.one[0].nutrients.iron, 3);

		const measured = structuredClone(recipes);
		const firstMeasured = measured.recipes[0];
		assert.ok(firstMeasured);
		const baseline = structuredClone(firstMeasured.nutrition);
		Reflect.set(firstMeasured, "measurementNutritionBaseline", baseline);
		Reflect.set(firstMeasured, "familyOptions", [
			{
				id: "bread",
				nutrition: {
					kcal: 8,
					protein_g: 0.8,
					carbs_g: 1.6,
					fiber_g: 0,
					net_carbs_g: 1.6,
				},
			},
		]);
		const observed = structuredClone(food);
		observed.foodNutrients.push(
			{ nutrient: { id: 1003, unitName: "g" }, amount: 2 },
			{ nutrient: { id: 1005, unitName: "g" }, amount: 3 },
		);
		const measuredResult = callRefresh(
			{
				...model,
				recipes: {
					one: [
						{
							...structuredClone(row),
							measurementBaseline: {
								grams: 400,
								macros: structuredClone(row.macros),
							},
						},
					],
				},
				familyOptions: {
					one: [{ ...structuredClone(row), ingredientId: "bread", grams: 80 }],
				},
			},
			measured,
			new Map([[123, observed]]),
			"today",
		);
		assert.equal(measuredResult.recipes.recipes[0].nutrition.kcal, 20);
		assert.equal(measuredResult.recipes.recipes[0].nutrition.protein_g, 2);
		assert.equal(measuredResult.recipes.recipes[0].nutrition.net_carbs_g, 3);
		assert.equal(
			measuredResult.recipes.recipes[0].familyOptions[0].nutrition.kcal,
			16,
		);
		assert.equal(
			measuredResult.recipes.recipes[0].familyOptions[0].nutrition.protein_g,
			1.6,
		);
		assert.equal(
			measuredResult.nutrition.familyOptions.one[0].nutrients.iron,
			3,
		);
		assert.deepEqual(
			measuredResult.recipes.recipes[0].measurementNutritionBaseline,
			baseline,
		);

		const brandFatResult = callRefresh(
			{
				...model,
				recipes: {
					one: [
						{
							...structuredClone(row),
							nutrientSources: { fat: "https://example.com/brand-label" },
						},
					],
				},
			},
			{ ...recipes, recipes: [] },
			new Map([[123, food]]),
			"2026-10-15",
		);
		assert.equal(brandFatResult.nutrition.recipes.one[0].nutrients.fat, 2);
		assert.equal(brandFatResult.nutrition.recipes.one[0].nutrients.iron, 3);

		const brandedRecipe = structuredClone(recipes.recipes[0]);
		assert.ok(brandedRecipe);
		Reflect.set(brandedRecipe, "measurementNutritionBaseline", {
			...brandedRecipe.nutrition,
		});
		Reflect.set(brandedRecipe, "familyOptions", []);
		const brandedFood = structuredClone(observed);
		brandedFood.dataType = "Branded";
		const brandedResult = callRefresh(
			{
				...model,
				recipes: {
					one: [
						{
							...structuredClone(row),
							reviewedDataType: "Branded",
							macros: { ...row.macros, erythritol_g: 1 },
							measurementBaseline: {
								grams: row.grams,
								macros: { ...row.macros },
							},
						},
					],
				},
			},
			{ ...recipes, recipes: [brandedRecipe] },
			new Map([[123, brandedFood]]),
			"2026-10-15",
		);
		assert.equal(brandedResult.recipes.recipes[0].nutrition.kcal, 20);
		assert.equal(brandedResult.recipes.recipes[0].nutrition.erythritol_g, 1);
		assert.equal(brandedResult.recipes.recipes[0].nutrition.net_carbs_g, 2);
	});
});

describe("USDA CLI client and read-only recipe CLI tool smoke", () => {
	it("reads one protected API key from stdin, refuses terminals and oversized streams, and never leaks the key", async () => {
		const inputError = /requires one protected API key on stdin/u;
		for (const text of [USDA_KEY, `${USDA_KEY}\n`, `${USDA_KEY}\r\n`]) {
			// biome-ignore lint/performance/noAwaitInLoops: sequential stdin stream verification
			const loaded = await callLoadUsdaKey(
				Readable.from([text.slice(0, 9), text.slice(9)]),
			);
			assert.equal(loaded, USDA_KEY);
		}

		await Promise.all(
			[
				"",
				"short",
				`${USDA_KEY}\n${USDA_KEY}`,
				` ${USDA_KEY}`,
				`${USDA_KEY} `,
				"a".repeat(257),
			].map((badText) =>
				assert.rejects(
					callLoadUsdaKey(Readable.from([badText])),
					(error: unknown) => {
						assert.ok(error instanceof Error);
						assert.match(error.message, inputError);
						assert.ok(!error.message.includes(USDA_KEY));
						assert.equal(error.cause, undefined);
						return true;
					},
				),
			),
		);

		await assert.rejects(
			callLoadUsdaKey({
				isTTY: true,
				[Symbol.asyncIterator]() {
					throw new Error("must not read");
				},
			}),
			inputError,
		);

		const failingStream = Readable.from(
			(function* () {
				yield USDA_KEY;
				throw new Error(`input failed ${USDA_KEY}`, {
					cause: new Error(USDA_KEY),
				});
			})(),
		);
		await assert.rejects(callLoadUsdaKey(failingStream), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, inputError);
			assert.ok(!error.message.includes(USDA_KEY));
			assert.equal(error.cause, undefined);
			return true;
		});

		let reads = 0;
		const oversized = (function* () {
			reads += 1;
			yield "x".repeat(259);
			reads += 1;
			throw new Error("must not continue");
		})();
		await assert.rejects(callLoadUsdaKey(oversized), inputError);
		assert.equal(reads, 1);
	});

	it("validates lookup arguments before reading credentials, sends header-only auth, and sanitizes all failures", async () => {
		await Promise.all(
			[
				[],
				["food", "../secret"],
				["food", "168462", "extra"],
				["search", " "],
			].map((args) =>
				assert.rejects(
					callLookup(args, {
						readKey: () => {
							throw new Error("credentials touched");
						},
					}),
					/Usage:/u,
				),
			),
		);

		const calls: { url: string; init: RequestInit | undefined }[] = [];
		const fetchImpl = (url: string | URL, init?: RequestInit) => {
			calls.push({ url: String(url), init });
			return {
				ok: true,
				json: () =>
					Promise.resolve(
						init?.method === "POST"
							? { totalHits: 1, foods: [USDA_FOOD] }
							: USDA_FOOD,
					),
			};
		};
		const foodResult = await callLookup(["food", "168462"], {
			readKey: () => Promise.resolve(USDA_KEY),
			fetchImpl,
		});
		assert.equal(foodResult.foodNutrients[0].amount, 2.86);
		assert.equal(foodResult.foodNutrients[0].nutrient.unitName, "g");
		assert.equal(
			foodResult.sourceUrl,
			"https://fdc.nal.usda.gov/food-details/168462/nutrients",
		);

		const searchResult = await callLookup(["search", "raw", "spinach"], {
			readKey: () => Promise.resolve(USDA_KEY),
			fetchImpl,
		});
		assert.equal(searchResult.foods[0].fdcId, 168462);
		assert.equal(searchResult.foods[0].foodNutrients, undefined);
		const postBody = calls[1]?.init?.body;
		assert.equal(typeof postBody, "string");
		assert.deepEqual(JSON.parse(String(postBody)), {
			query: "raw spinach",
			pageSize: 25,
		});
		for (const { url, init } of calls) {
			assert.ok(url.startsWith("https://api.nal.usda.gov/fdc/v1/"));
			assert.ok(!url.includes(USDA_KEY));
			const headers = init?.headers;
			assert.ok(
				headers && typeof headers === "object" && !Array.isArray(headers),
			);
			const keyHeader = "X-Api-Key";
			assert.equal(Reflect.get(headers, keyHeader), USDA_KEY);
			assert.equal(init?.redirect, "error");
			assert.ok(init?.signal instanceof AbortSignal);
		}

		await Promise.all(
			[
				() => {
					throw new Error(`network failure ${USDA_KEY}`);
				},
				() =>
					Promise.resolve({
						ok: false,
						status: 403,
						json: () => {
							throw new Error(USDA_KEY);
						},
					}),
				() =>
					Promise.resolve({
						ok: true,
						json: () => {
							throw new Error(USDA_KEY);
						},
					}),
				() =>
					Promise.resolve({
						ok: true,
						json: () =>
							Promise.resolve({ ...USDA_FOOD, description: USDA_KEY }),
					}),
				() =>
					Promise.resolve({
						ok: true,
						json: () => Promise.resolve({ ...USDA_FOOD, foodNutrients: null }),
					}),
			].map((failingFetch) =>
				assert.rejects(
					callLookup(["food", "168462"], {
						readKey: () => Promise.resolve(USDA_KEY),
						fetchImpl: failingFetch,
					}),
					(error: unknown) =>
						error instanceof Error &&
						error.message.startsWith("USDA lookup failed.") &&
						!error.message.includes(USDA_KEY) &&
						!error.cause,
				),
			),
		);
	});

	it("runs the safe read-only recipe CLI tools against real repo paths and exits cleanly", () => {
		const readOnlyTools: [string, string[]][] = [
			["sync-assistant-data.mjs", ["--check"]],
			["audit-units.mjs", []],
			["audit-nutrition.mjs", []],
		];
		for (const [script, args] of readOnlyTools) {
			const scriptPath = fileURLToPath(new URL(script, TOOLS_DIR));
			const result = spawnSync(process.execPath, [scriptPath, ...args], {
				encoding: "utf8",
			});
			assert.equal(
				result.status,
				0,
				`${script} exited with ${String(result.status)}: ${result.stderr}`,
			);
		}
	});
});
