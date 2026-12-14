import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import type {
	ModelLibrary,
	ModelRecipe,
	ModelRow,
	NutritionModel,
	RowMacros,
} from "../../src/components/recipes/tools/nutrition-model.ts";
import {
	observedProfile,
	type ReconcileSources,
	main as reconcileMain,
	reconcileNutrition,
} from "../../src/components/recipes/tools/reconcile-nutrition.ts";
import {
	type RefreshFood,
	main as refreshMain,
	refreshModels,
} from "../../src/components/recipes/tools/refresh-nutrition.ts";
import {
	fetchFood,
	loadUsdaKey,
	searchFoods,
	type UsdaDeps,
	type UsdaFetch,
	main as usdaMain,
} from "../../src/components/recipes/tools/usda.ts";
import { memoryCli } from "../support/fake-cli.ts";
import { createFakeTime, messagesAt } from "../support/fake-ports.ts";

// The resolver every plain Node command that reaches src/ preloads.
const TS_SOURCES = fileURLToPath(
	new URL("../../build/ts-sources.ts", import.meta.url),
);
const TOOLS_DIR = new URL(
	"../../src/components/recipes/tools/",
	import.meta.url,
);
const REPOSITORY = new URL("../../", import.meta.url);
const USDA_KEY = "fixture-only-usda-key-not-a-real-key";
const USDA_FOOD = {
	fdcId: 168462,
	description: "Spinach, raw",
	dataType: "SR Legacy",
	foodNutrients: [
		{ nutrient: { id: 1003, name: "Protein", unitName: "g" }, amount: 2.86 },
	],
};

/** A dotted host name or address anywhere in a message, such as the API's. */
const NAMES_A_HOST = /\b[\w-]+(?:\.[\w-]+)+\b/u;

/** Whether `error` is a lookup failure naming `category` and nothing secret-bearing. */
const redacted = (category: RegExp) => (error: unknown) =>
	error instanceof Error &&
	error.message.startsWith("USDA lookup failed. ") &&
	category.test(error.message) &&
	!error.message.includes(USDA_KEY) &&
	!NAMES_A_HOST.test(error.message) &&
	error.cause === undefined;

/** `value`, which the test requires to be present. */
function present<Value>(value: Value | undefined, what: string): Value {
	if (value === undefined) throw new Error(`Missing ${what}`);
	return value;
}
/** The rows a model holds for `recipeId`. */
const rowsOf = (
	model: NutritionModel,
	recipeId: string,
	table: "recipes" | "familyOptions" = "recipes",
): readonly ModelRow[] =>
	present(model[table]?.[recipeId], `${table}.${recipeId} rows`);
const firstRow = (model: NutritionModel, recipeId: string): ModelRow =>
	present(rowsOf(model, recipeId)[0], `first ${recipeId} row`);
const onlyRecipe = (library: ModelLibrary): ModelRecipe =>
	present(library.recipes[0], "recipe");

describe("nutrition reconciliation", () => {
	const baseMacros: RowMacros = {
		kcal: 200,
		protein_g: 20,
		carbs_g: 4,
		fiber_g: 1,
	};
	const baseModel: NutritionModel = {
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
	const baseRecipe: ModelRecipe = {
		id: "meal",
		ingredients: [
			{
				id: "meat",
				name: "Bone-in meat",
				amount: 100,
				unit: "g",
				state: "raw",
				measurementProvenance: { massBasis: "as-purchased" },
			},
			{
				id: "pepper",
				name: "Black pepper",
				amount: 2,
				unit: "g",
				state: "ground",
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
	};
	const baseRecipes: ModelLibrary = { baseServings: 4, recipes: [baseRecipe] };
	const dependencies: ReconcileSources = {
		gramsForIngredient: (ingredient) => ingredient.amount,
		profileForIngredient: () => ({
			macros: { kcal: 250, protein_g: 10, carbs_g: 60, fiber_g: 25 },
			nutrients: { sodium: 20 },
		}),
	};
	const withMeatAmount = (
		library: ModelLibrary,
		amount: number,
	): ModelLibrary => ({
		...library,
		recipes: library.recipes.map((recipe) => ({
			...recipe,
			ingredients: recipe.ingredients.map((ingredient) =>
				ingredient.id === "meat" ? { ...ingredient, amount } : ingredient,
			),
		})),
	});
	const withRecipe = (changes: Partial<ModelRecipe>): ModelLibrary => ({
		...baseRecipes,
		recipes: [{ ...baseRecipe, ...changes }],
	});

	it("keeps bone refuse out, stays repeatable, clears stale erythritol, and reconciles publisher claims and family additions", () => {
		const before = JSON.stringify({ model: baseModel, recipes: baseRecipes });
		const result = reconcileNutrition(baseModel, baseRecipes, dependencies);
		const rows = rowsOf(result.nutrition, "meal");
		assert.deepEqual(
			rows.map((row) => [row.ingredientId, row.grams]),
			[
				["meat", 80],
				["pepper", 2],
			],
		);
		assert.equal(rows[0]?.measurementReconciliation?.edibleFraction, 0.8);
		assert.deepEqual(onlyRecipe(result.recipes).nutrition, {
			kcal: 41.25,
			protein_g: 4.05,
			carbs_g: 1.1,
			fiber_g: 0.325,
			net_carbs_g: 0.7750000000000001,
		});
		assert.deepEqual(
			reconcileNutrition(result.nutrition, result.recipes, dependencies),
			result,
		);
		assert.equal(
			JSON.stringify({ model: baseModel, recipes: baseRecipes }),
			before,
		);

		const stale = structuredClone(result.recipes);
		onlyRecipe(stale).nutrition.erythritol_g = 99;
		assert.equal(
			Object.hasOwn(
				onlyRecipe(
					reconcileNutrition(result.nutrition, stale, dependencies).recipes,
				).nutrition,
				"erythritol_g",
			),
			false,
		);
		assert.equal(
			firstRow(
				reconcileNutrition(
					result.nutrition,
					withMeatAmount(result.recipes, 200),
					dependencies,
				).nutrition,
				"meal",
			).grams,
			160,
		);

		const unobservedModel = structuredClone(baseModel);
		firstRow(unobservedModel, "meal").macros.kcal = null;
		const sourceRecipe = {
			sourceNutrition: { calories: "40 kcal" },
			nutritionEstimate: { estimatedMacroFields: [] },
		};
		const claimedResult = reconcileNutrition(
			unobservedModel,
			withRecipe({ sourceRecipe }),
			dependencies,
		);
		const claimed = onlyRecipe(claimedResult.recipes);
		assert.equal(claimed.nutrition.kcal, 41.25);
		assert.partialDeepStrictEqual(claimed.sourceRecipe, {
			sourceNutrition: { calories: "40 kcal" },
			nutritionEstimate: { publisherBaselineFields: ["kcal"] },
		});
		assert.throws(
			() =>
				reconcileNutrition(
					claimedResult.nutrition,
					withMeatAmount(claimedResult.recipes, 200),
					dependencies,
				),
			{ message: "Unobserved kcal changed mass: meal/meat" },
		);

		const orphanModel = structuredClone(baseModel);
		firstRow(orphanModel, "meal").ingredientId = "orphan";
		assert.throws(
			() => reconcileNutrition(orphanModel, baseRecipes, dependencies),
			{ message: "Unlinked nutrition row: meal/orphan" },
		);
		assert.throws(
			() =>
				reconcileNutrition(baseModel, baseRecipes, {
					...dependencies,
					profileForIngredient: () => undefined,
				}),
			{
				message:
					"Missing reviewed nutrient profile: meal/pepper (Black pepper)",
			},
		);

		const riceResult = reconcileNutrition(
			baseModel,
			withRecipe({ familyOptions: [{ id: "rice", amount: 80, unit: "g" }] }),
			{
				...dependencies,
				familyProfile: () => ({
					macros: { kcal: 130, protein_g: 2.69, carbs_g: 28.17, fiber_g: 0.4 },
					nutrients: {},
				}),
			},
		);
		assert.equal(
			onlyRecipe(riceResult.recipes).familyOptions[0]?.nutrition?.kcal,
			104,
		);
		const [riceRow] = rowsOf(riceResult.nutrition, "meal", "familyOptions");
		assert.equal(riceRow?.ingredientId, "rice");
		assert.equal(riceRow.grams, 80);

		const breadResult = reconcileNutrition(
			baseModel,
			withRecipe({ familyOptions: [{ id: "bread", amount: 50, unit: "g" }] }),
			{
				...dependencies,
				familyProfile: () => ({
					macros: { kcal: 200, protein_g: null, carbs_g: 30, fiber_g: null },
					nutrients: {},
				}),
			},
		);
		assert.deepEqual(
			onlyRecipe(breadResult.recipes).familyOptions[0]?.nutrition,
			{
				kcal: 100,
				protein_g: null,
				carbs_g: 15,
				fiber_g: null,
				net_carbs_g: null,
			},
		);
		assert.equal(
			rowsOf(breadResult.nutrition, "meal", "familyOptions")[0]?.macros.fiber_g,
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
		assert.equal(omegaRow.macros.kcal, 20);
		assert.equal(omegaRow.macros.protein_g, null);
		assert.ok(
			Math.abs((omegaRow.omega3RecordedGramsPer100g ?? Number.NaN) - 0.6) <
				1e-12,
		);

		const nutrients = [{ key: "sodium", usdaId: 1093, unit: "mg" }];
		const nutrientSpecs: [number, string][] = [
			[1093, "mg"],
			[1008, "kcal"],
			[1404, "g"],
		];
		for (const [id, unitName] of nutrientSpecs) {
			const valid = { nutrient: { id, unitName }, amount: 1 };
			const food = { fdcId: 123, description: "Food" };
			assert.throws(
				() =>
					observedProfile(
						{ ...food, foodNutrients: [valid, structuredClone(valid)] },
						nutrients,
					),
				{ message: `Duplicate nutrient ${id} in FDC 123` },
			);
			assert.throws(
				() =>
					observedProfile(
						{
							...food,
							foodNutrients: [
								{ nutrient: { id, unitName: "invalid-unit" }, amount: 1 },
							],
						},
						nutrients,
					),
				{ message: `Invalid nutrient ${id} in FDC 123` },
			);
			assert.throws(
				() =>
					observedProfile(
						{
							...food,
							foodNutrients: [{ nutrient: { id, unitName }, amount: -1 }],
						},
						nutrients,
					),
				{ message: `Invalid nutrient ${id} in FDC 123` },
			);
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
	const row: ModelRow = {
		food: "ingredient-1",
		ingredientId: "ingredient-1",
		source,
		grams: 400,
		nutrients: { iron: 1, fat: 2, vitamin_b12: null, vitamin_d: null },
		macros: { kcal: 10, protein_g: 1, carbs_g: 2, fiber_g: 0 },
		assumedMacroFields: ["fiber_g"],
	};
	const model: NutritionModel = {
		nutrients: [
			{ key: "iron", usdaId: 1089, unit: "mg" },
			{ key: "fat", usdaId: 1004, unit: "g" },
			{ key: "vitamin_b12", usdaId: 1178, unit: "mcg" },
			{ key: "vitamin_d", usdaId: 1114, unit: "mcg" },
		],
		recipes: { one: [row] },
	};
	const recipe: ModelRecipe = {
		id: "one",
		ingredients: [],
		familyOptions: [],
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
	};
	const recipes: ModelLibrary = { baseServings: 4, recipes: [recipe] };
	const noRecipes: ModelLibrary = { baseServings: 4, recipes: [] };
	const food: RefreshFood = {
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
	/** `food` with these observations added. */
	const observing = (...added: RefreshFood["foodNutrients"]): RefreshFood => ({
		...food,
		foodNutrients: [...food.foodNutrients, ...added],
	});
	const withRows = (...rows: ModelRow[]): NutritionModel => ({
		...model,
		recipes: { one: rows },
	});

	it("recomputes macros, preserves assumed/brand/label/erythritol overrides, and rejects invalid USDA food records", () => {
		const firstFood = observing(
			{ nutrient: { id: 1003, unitName: "g" }, amount: 9 },
			{ nutrient: { id: 1005, unitName: "g" }, amount: 12 },
		);
		const secondFood: RefreshFood = {
			...firstFood,
			fdcId: 456,
			foodNutrients: firstFood.foodNutrients.map((entry) => {
				if (entry.nutrient.id === 1008) return { ...entry, amount: 40 };
				if (entry.nutrient.id === 1079) return { ...entry, amount: 8 };
				return entry;
			}),
		};

		const refreshed = refreshModels(
			withRows(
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
			),
			{
				...recipes,
				recipes: [
					{ ...recipe, nutrition: { ...recipe.nutrition, carbs_g: 12 } },
				],
			},
			new Map([
				[123, firstFood],
				[456, secondFood],
			]),
			"2026-10-13",
		);
		const refreshedRow = firstRow(refreshed.nutrition, "one");
		assert.deepEqual(refreshedRow.nutrients, {
			iron: 3,
			vitamin_b12: 0.4,
			vitamin_d: null,
		});
		assert.equal(refreshedRow.macros.fiber_g, 0);
		const refreshedRecipe = onlyRecipe(refreshed.recipes);
		assert.equal(refreshedRecipe.nutrition.kcal, 32.5);
		assert.equal(refreshedRecipe.nutrition.fiber_g, 5);
		assert.equal(refreshedRecipe.nutrition.net_carbs_g, 7);
		assert.equal(refreshedRecipe.nutrition.protein_g, 9);
		assert.deepEqual(row.nutrients, {
			iron: 1,
			fat: 2,
			vitamin_b12: null,
			vitamin_d: null,
		});

		const hybrid = { ...row, food: "yeast" };
		const brand = { ...row, source: "https://example.com/label" };
		const skipped = refreshModels(
			withRows(hybrid, brand),
			noRecipes,
			new Map(),
			"2026-10-13",
		);
		assert.deepEqual(rowsOf(skipped.nutrition, "one"), [hybrid, brand]);
		assert.equal(skipped.receipt.skippedRows.length, 2);

		assert.throws(
			() =>
				refreshModels(
					model,
					recipes,
					new Map([[123, { ...food, dataType: "Branded" }]]),
					"today",
				),
			{ message: "Missing reviewed SR Legacy/FNDDS record 123" },
		);
		assert.throws(
			() =>
				refreshModels(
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
				refreshModels(
					model,
					recipes,
					new Map([[123, { ...food, foodNutrients: [] }]]),
					"today",
				),
			{ message: "Missing kcal observation for one" },
		);

		const labelResult = refreshModels(
			withRows({
				...structuredClone(row),
				macroSource: "https://example.com/reviewed-label",
			}),
			noRecipes,
			new Map([[123, food]]),
			"today",
		);
		assert.deepEqual(firstRow(labelResult.nutrition, "one").macros, row.macros);
		assert.partialDeepStrictEqual(
			firstRow(labelResult.nutrition, "one").nutrients,
			{ iron: 3 },
		);

		const observed = observing(
			{ nutrient: { id: 1003, unitName: "g" }, amount: 2 },
			{ nutrient: { id: 1005, unitName: "g" }, amount: 3 },
		);
		const baseline = structuredClone(recipe.nutrition);
		const measuredResult = refreshModels(
			{
				...withRows({
					...structuredClone(row),
					measurementBaseline: {
						grams: 400,
						macros: structuredClone(row.macros),
					},
				}),
				familyOptions: {
					one: [{ ...structuredClone(row), ingredientId: "bread", grams: 80 }],
				},
			},
			{
				...recipes,
				recipes: [
					{
						...recipe,
						measurementNutritionBaseline: baseline,
						familyOptions: [
							{
								id: "bread",
								amount: 1,
								unit: "slice",
								nutrition: {
									kcal: 8,
									protein_g: 0.8,
									carbs_g: 1.6,
									fiber_g: 0,
									net_carbs_g: 1.6,
								},
							},
						],
					},
				],
			},
			new Map([[123, observed]]),
			"today",
		);
		const measured = onlyRecipe(measuredResult.recipes);
		assert.equal(measured.nutrition.kcal, 20);
		assert.equal(measured.nutrition.protein_g, 2);
		assert.equal(measured.nutrition.net_carbs_g, 3);
		assert.equal(measured.familyOptions[0]?.nutrition?.kcal, 16);
		assert.equal(measured.familyOptions[0]?.nutrition?.protein_g, 1.6);
		assert.partialDeepStrictEqual(
			rowsOf(measuredResult.nutrition, "one", "familyOptions")[0]?.nutrients,
			{ iron: 3 },
		);
		assert.deepEqual(measured.measurementNutritionBaseline, baseline);

		const brandFatResult = refreshModels(
			withRows({
				...structuredClone(row),
				nutrientSources: { fat: "https://example.com/brand-label" },
			}),
			noRecipes,
			new Map([[123, food]]),
			"2026-10-15",
		);
		assert.partialDeepStrictEqual(
			firstRow(brandFatResult.nutrition, "one").nutrients,
			{ fat: 2, iron: 3 },
		);

		const brandedResult = refreshModels(
			withRows({
				...structuredClone(row),
				reviewedDataType: "Branded",
				macros: { ...row.macros, erythritol_g: 1 },
				measurementBaseline: { grams: row.grams, macros: { ...row.macros } },
			}),
			{
				...recipes,
				recipes: [
					{ ...recipe, measurementNutritionBaseline: { ...recipe.nutrition } },
				],
			},
			new Map([[123, { ...observed, dataType: "Branded" }]]),
			"2026-10-15",
		);
		const branded = onlyRecipe(brandedResult.recipes);
		assert.equal(branded.nutrition.kcal, 20);
		assert.equal(branded.nutrition.erythritol_g, 1);
		assert.equal(branded.nutrition.net_carbs_g, 2);
	});

	it("refuses unsafe refresh and reconcile arguments before reading a registry, a cache or the key", async () => {
		const cases: [string[], RegExp][] = [
			[[], /^Usage:/u],
			[["--cache"], /^Usage:/u],
			[["--cache", "/tmp/cache", "--delay", "1"], /^Usage:/u],
			[["--cache", "relative/cache"], /absolute cache path/u],
			[
				["--cache", "/tmp/cache", "--delay-ms", "-1"],
				/integer from 0 to 60000/u,
			],
			[
				["--cache", "/tmp/cache", "--delay-ms", "60001"],
				/integer from 0 to 60000/u,
			],
			[
				["--cache", "/tmp/cache", "--delay-ms", "1.5"],
				/integer from 0 to 60000/u,
			],
			[
				["--cache", fileURLToPath(new URL("usda-cache", REPOSITORY))],
				/must be outside the repository/u,
			],
		];
		for (const [argv, message] of cases) {
			const cli = memoryCli();
			const time = createFakeTime();
			// biome-ignore lint/performance/noAwaitInLoops: each case runs against its own fresh IO.
			await assert.rejects(
				refreshMain(argv, {
					...cli.deps,
					readKey: () => Promise.reject(new Error("credentials touched")),
					fetch: () => Promise.reject(new Error("network touched")),
					deadline: time.deadline,
					clock: time,
					timers: time,
				}),
				{ message },
			);
			assert.deepEqual([...cli.written.keys()], []);
			assert.deepEqual(cli.lines, []);
		}
		for (const argv of [
			[],
			["/tmp/cache"],
			["relative/cache", "/tmp/out.json"],
			["/tmp/cache", "relative/out.json"],
			["/tmp/cache", "/tmp/out.json", "extra"],
		]) {
			const cli = memoryCli();
			// biome-ignore lint/performance/noAwaitInLoops: each case runs against its own fresh IO.
			await assert.rejects(reconcileMain(argv, cli.deps), {
				message: /^Usage:/u,
			});
			assert.deepEqual([...cli.written.keys()], []);
		}
	});
});

describe("USDA CLI client and read-only recipe CLI tool smoke", () => {
	/** Lookup IO with the fixture key, `fetch` and deadlines on `time`. */
	const lookupIO = (fetch: UsdaFetch, time = createFakeTime()): UsdaDeps => ({
		...memoryCli().deps,
		readKey: () => Promise.resolve(USDA_KEY),
		fetch,
		deadline: time.deadline,
	});
	/** A 200 response whose JSON body is `food`, or a one-hit search holding it. */
	const answering =
		(food: Readonly<Record<string, unknown>>): UsdaFetch =>
		(_url, init) =>
			Promise.resolve({
				ok: true,
				status: 200,
				json: () =>
					Promise.resolve(
						init.method === "POST" ? { totalHits: 1, foods: [food] } : food,
					),
			});
	/** Rejects as fetch does once `signal` aborts, with the key in the error. */
	const abortedBy = (signal: AbortSignal | null | undefined) =>
		new Promise<never>((_resolve, reject) => {
			if (!signal) {
				reject(new Error("The request has no deadline."));
				return;
			}
			signal.addEventListener("abort", () => {
				reject(new Error(`aborted ${USDA_KEY}`, { cause: signal.reason }));
			});
		});

	it("reads one protected API key from stdin, refuses terminals and oversized streams, and never leaks the key", async () => {
		const inputError = /requires one protected API key on stdin/u;
		for (const text of [USDA_KEY, `${USDA_KEY}\n`, `${USDA_KEY}\r\n`]) {
			// biome-ignore lint/performance/noAwaitInLoops: sequential stdin stream verification
			const loaded = await loadUsdaKey(
				Readable.from([text.slice(0, 9), text.slice(9)]),
			);
			assert.equal(loaded, USDA_KEY);
		}
		assert.equal(
			await loadUsdaKey(Readable.from([new TextEncoder().encode(USDA_KEY)])),
			USDA_KEY,
		);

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
					loadUsdaKey(Readable.from([badText])),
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
			loadUsdaKey({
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
		await assert.rejects(loadUsdaKey(failingStream), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, inputError);
			assert.ok(!error.message.includes(USDA_KEY));
			assert.equal(error.cause, undefined);
			return true;
		});

		let reads = 0;
		const oversized = (async function* () {
			reads += 1;
			yield "x".repeat(259);
			reads += 1;
			await Promise.resolve();
			throw new Error("must not continue");
		})();
		await assert.rejects(loadUsdaKey(oversized), inputError);
		assert.equal(reads, 1);
	});

	it("rejects malformed lookups before reading the key, starting a deadline or opening a connection", async () => {
		const untouched: UsdaDeps = {
			...memoryCli().deps,
			readKey: () => Promise.reject(new Error("credentials touched")),
			fetch: () => Promise.reject(new Error("network touched")),
			deadline: () => {
				throw new Error("deadline started");
			},
		};
		const usage = { message: /^Usage:/u };
		await Promise.all([
			...[
				[],
				["food"],
				["food", "../secret"],
				["food", "0168462"],
				["food", "1e5"],
				["food", "0x10"],
				["food", "NaN"],
				["food", "-1"],
				["food", "12345678901"],
				["food", "168462", "extra"],
				["search"],
				["search", " "],
				["search", "x".repeat(201)],
				["recipe", "168462"],
			].map((args) => assert.rejects(usdaMain(args, untouched), usage)),
			...[
				0,
				-168462,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				1.5,
				12_345_678_901,
				1e21,
			].map((fdcId) => assert.rejects(fetchFood(fdcId, untouched), usage)),
			...["", " \t\n", "x".repeat(201), ` ${"x".repeat(201)} `].map((query) =>
				assert.rejects(searchFoods(query, untouched), usage),
			),
		]);
	});

	it("sends food and search lookups to the fixed origin with header-only auth, no redirects and a live deadline", async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const respond = answering(USDA_FOOD);
		const recording: UsdaFetch = (url, init) => {
			calls.push({ url: url.href, init });
			return respond(url, init);
		};
		const food = await fetchFood(168462, lookupIO(recording));
		assert.deepEqual(food.foodNutrients, [
			{
				nutrient: { id: 1003, name: "Protein", unitName: "g" },
				amount: 2.86,
				dataPoints: undefined,
				derivationCode: undefined,
			},
		]);
		assert.equal(
			food.sourceUrl,
			"https://fdc.nal.usda.gov/food-details/168462/nutrients",
		);

		const longestQuery = "x".repeat(200);
		for (const query of ["  raw spinach  ", longestQuery]) {
			// biome-ignore lint/performance/noAwaitInLoops: calls are recorded in order.
			const search = await searchFoods(query, lookupIO(recording));
			assert.equal(search.totalHits, 1);
			assert.deepEqual(search.foods, [
				{
					fdcId: 168462,
					description: "Spinach, raw",
					dataType: "SR Legacy",
					brandOwner: undefined,
					brandName: undefined,
					gtinUpc: undefined,
					sourceUrl: "https://fdc.nal.usda.gov/food-details/168462/nutrients",
				},
			]);
		}

		assert.deepEqual(
			calls.map(({ url, init }) => [url, init.method, init.body]),
			[
				["https://api.nal.usda.gov/fdc/v1/food/168462", "GET", undefined],
				[
					"https://api.nal.usda.gov/fdc/v1/foods/search",
					"POST",
					JSON.stringify({ query: "raw spinach", pageSize: 25 }),
				],
				[
					"https://api.nal.usda.gov/fdc/v1/foods/search",
					"POST",
					JSON.stringify({ query: longestQuery, pageSize: 25 }),
				],
			],
		);
		for (const { init } of calls) {
			assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
				"content-type": "application/json",
				"x-api-key": USDA_KEY,
			});
			assert.equal(init.redirect, "error");
			assert.ok(init.signal instanceof AbortSignal);
			assert.equal(init.signal.aborted, false);
		}

		for (const [argv, printed] of [
			[["food", "168462"], { fdcId: 168462, description: "Spinach, raw" }],
			[["search", "raw", "spinach"], { totalHits: 1 }],
		] as const) {
			const cli = memoryCli();
			// biome-ignore lint/performance/noAwaitInLoops: each command prints to its own IO.
			const exitCode = await usdaMain(argv, {
				...cli.deps,
				readKey: () => Promise.resolve(USDA_KEY),
				fetch: respond,
				deadline: createFakeTime().deadline,
			});
			assert.equal(exitCode, 0);
			assert.partialDeepStrictEqual(
				JSON.parse(messagesAt(cli.lines, "info").join("\n")),
				printed,
			);
			assert.deepEqual(messagesAt(cli.lines, "error"), []);
		}
	});

	it("abandons a lookup that outlasts its documented 30-second deadline, while connecting or reading the body", async () => {
		const stalls: [UsdaFetch, RegExp][] = [
			[(_url, { signal }) => abortedBy(signal), /did not complete/u],
			[
				(_url, { signal }) =>
					Promise.resolve({
						ok: true,
						status: 200,
						json: () => abortedBy(signal),
					}),
				/not complete JSON/u,
			],
		];
		for (const [stall, category] of stalls) {
			const time = createFakeTime();
			let failure: unknown;
			const lookup = fetchFood(168462, lookupIO(stall, time)).catch(
				(error: unknown) => {
					failure = error;
				},
			);
			// biome-ignore lint/performance/noAwaitInLoops: each stall runs on its own fake clock.
			await time.advance(29_999);
			assert.equal(failure, undefined);
			await time.advance(1);
			await lookup;
			assert.ok(redacted(category)(failure), String(failure));
		}
	});

	it("reports each failed lookup by category, never with the key, the URL or a cause", async () => {
		const failures: [UsdaFetch, RegExp][] = [
			[
				() => {
					throw new Error(`network failure ${USDA_KEY}`);
				},
				/did not complete/u,
			],
			[
				() =>
					Promise.reject(
						new TypeError(`fetch failed ${USDA_KEY}`, {
							cause: new Error(USDA_KEY),
						}),
					),
				/did not complete/u,
			],
			// A refused request fails on its status even when its body is a valid record.
			[
				(url, init) =>
					answering(USDA_FOOD)(url, init).then((response) => ({
						...response,
						ok: false,
						status: 403,
					})),
				/HTTP 403/u,
			],
			[
				() =>
					Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.reject(new SyntaxError(`Unexpected token ${USDA_KEY}`)),
					}),
				/not complete JSON/u,
			],
			[answering({ ...USDA_FOOD, fdcId: USDA_KEY }), /record shape/u],
			[
				answering({ ...USDA_FOOD, description: `Echo ${USDA_KEY}` }),
				/repeated the credential/u,
			],
		];
		await Promise.all(
			failures.flatMap(([fetch, category]) => [
				assert.rejects(fetchFood(168462, lookupIO(fetch)), redacted(category)),
				assert.rejects(
					searchFoods("raw spinach", lookupIO(fetch)),
					redacted(category),
				),
			]),
		);
	});

	it("runs the safe read-only recipe CLI tools against real repo paths and exits cleanly", () => {
		const readOnlyTools: [string, string[]][] = [
			["sync-assistant-data.ts", ["--check"]],
			["audit-units.ts", []],
			["audit-nutrition.ts", []],
			["order-ingredients.ts", []],
		];
		for (const [script, args] of readOnlyTools) {
			const scriptPath = fileURLToPath(new URL(script, TOOLS_DIR));
			const result = spawnSync(
				process.execPath,
				["--import", TS_SOURCES, scriptPath, ...args],
				{ encoding: "utf8" },
			);
			assert.equal(
				result.status,
				0,
				`${script} exited with ${String(result.status)}: ${result.stderr}`,
			);
		}
	});
});
