import assert from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import archivedCanonical from "../../docs/recipes-archive/keto-2026-10-23/recipes.json" with {
	type: "json",
};
import {
	cookingNotes,
	ingredientText,
} from "../../src/components/recipes/cooking-notes.ts";
import { requireOperationEquipment } from "../../src/components/recipes/flow-equipment.ts";
import { ingredientGrams } from "../../src/components/recipes/ingredient-units.ts";
import weightsData from "../../src/components/recipes/ingredient-weights.json" with {
	type: "json",
};
import type { NutritionSubject } from "../../src/components/recipes/nutrition.ts";
import nutritionData from "../../src/components/recipes/nutrition-data.json" with {
	type: "json",
};
import { contextualizeRecipes } from "../../src/components/recipes/recipe-context.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import {
	documentMarkdown,
	recipeDocument,
} from "../../src/components/recipes/recipe-export.ts";
import type { RecipeLibraryFault } from "../../src/components/recipes/recipe-library-error.ts";
import {
	dietaryClass,
	displayNutrition,
	nutritionPortionLabel,
} from "../../src/components/recipes/recipe-logic.ts";
import {
	isKetoSavedRecipe,
	requirePublishedRecipe,
	retirementMarkdown,
} from "../../src/components/recipes/recipe-publication.ts";
import {
	parseCanonicalLibrary,
	parseNutritionRegistry,
	parseWeightRegistry,
} from "../../src/components/recipes/recipe-schema.server.ts";
import { retiredRecipePath } from "../../src/components/recipes/recipe-url.ts";
import canonicalData from "../../src/components/recipes/recipes.json" with {
	type: "json",
};
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import {
	auditNutrition,
	energyAudit,
	ingredientFatAudit,
} from "../../src/components/recipes/tools/audit-nutrition.ts";
import { main as unitAuditMain } from "../../src/components/recipes/tools/audit-units.ts";
import {
	validateRecipeImage,
	webpDimensions,
} from "../../src/components/recipes/tools/image-contract.ts";
import {
	flowGrid,
	gridHtml,
	validateFlow,
} from "../../src/components/recipes/trn-logic.ts";
import type {
	CanonicalRecipe,
	FlowNode,
	FlowOperation,
	Recipe,
	RecipeLibrary,
	SourceRecipe,
} from "../../src/components/recipes/types.ts";
import { memoryCli } from "../support/fake-cli.ts";
import { messagesAt } from "../support/fake-ports.ts";

const data = loadRecipeLibrary();
const PUBLIC_ROOT = fileURLToPath(new URL("../../public/", import.meta.url));
/** The bytes at a site path in `public/`. */
const readPublicAsset = (sitePath: string) =>
	readFileSync(resolve(PUBLIC_ROOT, sitePath.slice(1)));
const RETIRED_IDS = new Set(retired.map(({ id }) => id));
const NUTRITION_RECIPES: Record<
	string,
	(typeof nutritionData.recipes)[keyof typeof nutritionData.recipes]
> = nutritionData.recipes;

const isClose = (actual: number | null, expected: number, tolerance = 1e-8) =>
	actual !== null && Math.abs(actual - expected) < tolerance;

/** Base-portion net carbs; every published or archived recipe records them. */
function baseNetCarbs(recipe: NutritionSubject): number {
	const value = displayNutrition(recipe).net_carbs_g;
	if (value === null) throw new Error(`${recipe.id}: no net carbs`);
	return value;
}

/** An archived canonical record, classified from its own recorded nutrition. */
function archivedNetCarbs(
	original: (typeof archivedCanonical.recipes)[number],
): number {
	const { id, type, nutrition } = original;
	if (type !== "meal" && type !== "smoothie") {
		throw new Error(`${id}: unknown recipe type ${type}`);
	}
	return baseNetCarbs({
		id,
		type,
		nutrition,
		ingredients: [],
		...("estimatedYieldMl" in original
			? { estimatedYieldMl: original.estimatedYieldMl }
			: {}),
	});
}

const leafId = (node: FlowNode) =>
	"ingredientId" in node ? node.ingredientId : undefined;

function operation(node: FlowNode | undefined): FlowOperation {
	if (!node || !("children" in node)) throw new Error("Expected an operation");
	return node;
}

function readNumericMacro(
	macros: Record<string, number | null | undefined>,
	key: string,
): number | null | undefined {
	return macros[key];
}

function syntheticMeal(netCarbs: number) {
	return {
		id: "synthetic-meal",
		type: "meal" as const,
		sharedTable: "Offer rice separately.",
		ingredients: [],
		nutrition: {
			kcal: 420,
			protein_g: 32,
			carbs_g: netCarbs + 2,
			fiber_g: 2,
			net_carbs_g: netCarbs,
		},
	};
}

function referenceImageRecipe() {
	const found = data.recipes.find(
		(candidate) => candidate.id === "lemon-chicken-potatoes-and-green-beans",
	);
	if (!found) {
		throw new Error(
			"The approved lemon-chicken style reference must remain available",
		);
	}
	return {
		...found,
		image: { ...found.image, styleVersion: "warm-overhead-v1" },
	};
}

const canonical = parseCanonicalLibrary(canonicalData);
const weights = parseWeightRegistry(weightsData);
const nutrition = parseNutritionRegistry(nutritionData);

function canonicalRecipe(id: string): CanonicalRecipe {
	const recipe = canonical.recipes.find((candidate) => candidate.id === id);
	if (!recipe) throw new Error(`recipes.json has no recipe ${id}`);
	return recipe;
}

/** The registry entry for one recipe id, as a registry of that one recipe. */
function ownEntry<Rows>(
	registry: Readonly<Record<string, Rows>>,
	id: string,
): Record<string, Rows> {
	return Object.fromEntries(
		Object.entries(registry).filter(([key]) => key === id),
	);
}

/** Publishes a library of one recipe with exactly that recipe's nutrition rows. */
function publishOnly(recipe: CanonicalRecipe): RecipeLibrary {
	return contextualizeRecipes({ ...canonical, recipes: [recipe] }, weights, {
		...nutrition,
		recipes: ownEntry(nutrition.recipes, recipe.id),
		familyOptions: ownEntry(nutrition.familyOptions, recipe.id),
	});
}

/**
 * The RecipeLibraryError assert.throws expects: it compares the error's name,
 * fault and message, each strictly and deeply.
 */
const libraryError = (expected: {
	readonly fault: RecipeLibraryFault;
	readonly message: string;
}) => ({ name: "RecipeLibraryError", ...expected });

describe("published recipe library", () => {
	it("publishes every archived recipe that was not retired, and no retired id", () => {
		const publishedIds = new Set(data.recipes.map((recipe) => recipe.id));
		assert.equal(publishedIds.size, data.recipes.length);
		for (const retiredId of RETIRED_IDS) {
			assert.equal(publishedIds.has(retiredId), false, retiredId);
		}
		for (const archived of archivedCanonical.recipes.filter(
			(recipe) => !RETIRED_IDS.has(recipe.id),
		)) {
			assert.ok(publishedIds.has(archived.id), archived.id);
		}
	});

	it("publishes only keto recipes whose documents carry their shared-table guidance", () => {
		for (const recipe of data.recipes) {
			assert.equal(dietaryClass(recipe), "keto", recipe.id);
			assert.ok(baseNetCarbs(recipe) <= 12.5, recipe.id);
			assert.ok(recipe.sharedTable.trim().length > 30, recipe.id);
			const document = recipeDocument(recipe);
			assert.equal(document.sharedTable, recipe.sharedTable, recipe.id);
			assert.ok(
				documentMarkdown(document).includes(document.sharedTable),
				recipe.id,
			);
			assert.equal(document.sideIngredient, null, recipe.id);
			assert.equal(document.sideDiners, 0, recipe.id);
		}
	});

	it("loads shawarma chicken bowls with the weights and nutrition rows its registries record", () => {
		const recipe = data.recipes.find(
			(candidate) => candidate.id === "shawarma-chicken-bowls",
		);
		assert.ok(recipe);
		const ingredient = (ingredientId: string) =>
			recipe.ingredients.find((candidate) => candidate.id === ingredientId);

		const cucumber = ingredient("cucumber");
		assert.equal(cucumber?.weightRef, "usda-168409-large");
		assert.deepEqual(cucumber.weightReference, {
			id: "usda-168409-large",
			kind: "mass",
			description: "Cucumber with peel, raw; large 8¼-inch cucumber",
			state: "Raw cucumber with peel",
			basis: "edible",
			source: "https://fdc.nal.usda.gov/food-details/168409/nutrients",
			fdcId: 168409,
			measures: {
				count: {
					amount: 1,
					grams: 301,
					portion: "cucumber (8-1/4 inch), USDA SR Legacy",
				},
			},
			displayPortion: {
				unit: "count",
				singular: "large cucumber",
				plural: "large cucumbers",
			},
			provenance: {
				reviewedOn: "2026-10-28",
				decision:
					"Household display estimate from USDA SR Legacy whole raw cucumber with peel portion. Canonical edible cooking grams remain authoritative; produce size varies.",
				evidence:
					"USDA SR Legacy, cucumber with peel raw (FDC 168409): one 8¼-inch cucumber weighs 301 g.",
			},
		});
		const greens = ingredient("salad_greens");
		assert.ok(greens);
		assert.equal("weightRef" in greens, false);
		assert.equal("weightReference" in greens, false);

		const [rice, pita] = recipe.familyOptions;
		assert.equal(rice?.id, "rice_half_cup");
		assert.equal(rice.weightRef, "usda-168878");
		assert.ok(rice.weightReference);
		const { id, kind, fdcId, description, measures } = rice.weightReference;
		assert.deepEqual(
			{ id, kind, fdcId, description, measures },
			{
				id: "usda-168878",
				kind: "mass",
				fdcId: 168878,
				description: "Rice, white, long-grain, regular, enriched, cooked",
				measures: { cup: { amount: 1, grams: 158, portion: "cup" } },
			},
		);
		assert.equal(pita?.id, "pita_one");
		assert.equal("weightReference" in pita, false);

		const { nutrients, rows, familyRows } = recipe.calculation;
		assert.deepEqual(
			nutrients.map((nutrient) => nutrient.key),
			[
				"fat",
				"saturated_fat",
				"cholesterol",
				"sodium",
				"vitamin_a",
				"vitamin_c",
				"vitamin_d",
				"vitamin_e",
				"vitamin_k",
				"thiamin",
				"riboflavin",
				"niacin",
				"vitamin_b6",
				"folate",
				"vitamin_b12",
				"pantothenic_acid",
				"choline",
				"calcium",
				"iron",
				"magnesium",
				"phosphorus",
				"potassium",
				"zinc",
				"copper",
				"manganese",
				"selenium",
			],
		);
		assert.deepEqual(
			rows.map((row) => row.ingredientId),
			[
				"chicken_thigh",
				"cauliflower",
				"olive_oil",
				"ground_cumin",
				"smoked_paprika",
				"garlic_powder",
				"turmeric",
				"cinnamon",
				"strained_greek_yogurt",
				"lemon_juice",
				"cucumber",
				"salad_greens",
				"black_pepper",
			],
		);
		assert.deepEqual(rows[0], {
			food: "chicken_thigh",
			grams: 680,
			source: "https://fdc.nal.usda.gov/food-details/173627/nutrients",
			nutrients: {
				calcium: 7,
				potassium: 242,
				zinc: 1.58,
				selenium: 22.9,
				fat: 4.12,
				niacin: 5.557,
				vitamin_b6: 0.451,
				phosphorus: 185,
				sodium: 95,
				copper: 0.062,
				manganese: 0.013,
				iron: 0.81,
				thiamin: 0.088,
				riboflavin: 0.196,
				cholesterol: 94,
				saturated_fat: 1.097,
				vitamin_b12: 0.61,
				magnesium: 23,
				vitamin_a: 7,
				vitamin_d: 0,
				choline: 53.6,
				vitamin_e: 0.18,
				folate: 4,
				vitamin_k: 2.9,
				vitamin_c: 0,
			},
			omega3RecordedGramsPer100g: 0.039,
			ingredientId: "chicken_thigh",
			macroSource: "https://fdc.nal.usda.gov/food-details/173627/nutrients",
			macros: { kcal: 121, protein_g: 19.66, carbs_g: 0, fiber_g: 0 },
			measurementBaseline: {
				grams: 680,
				macros: { kcal: 121, protein_g: 19.66, carbs_g: 0, fiber_g: 0 },
			},
			measurementReconciliation: {
				edibleFraction: 1,
				basis: "edible cooking mass",
				cookingGrams: 680,
			},
			ingredientSnapshot: {
				name: "Boneless skinless chicken thighs",
				amount: 680,
				unit: "g",
				state: "raw, thawed, cut into 1-inch pieces",
			},
		});
		assert.deepEqual(
			familyRows.map((row) => row.ingredientId),
			["rice_half_cup", "pita_one"],
		);

		const withoutSides = data.recipes.find(
			(candidate) => candidate.id === "lemon-salmon-and-asparagus",
		);
		assert.deepEqual(withoutSides?.calculation.familyRows, []);
	});

	it("publishes every canonical recipe with exactly the weights and rows its registries record", () => {
		const references = new Map(
			weightsData.references.map((reference) => [reference.id, reference]),
		);
		const ingredientRows = new Map(Object.entries(nutritionData.recipes));
		const familyRows = new Map(Object.entries(nutritionData.familyOptions));
		/** The registry reference a canonical record links, read from the fixture. */
		const linked = (record: { readonly weightRef?: string }) =>
			record.weightRef === undefined
				? undefined
				: references.get(record.weightRef);

		assert.deepEqual(
			data.recipes.map((recipe) => recipe.id),
			canonical.recipes.map((recipe) => recipe.id),
		);
		for (const [index, source] of canonical.recipes.entries()) {
			const recipe = data.recipes[index];
			assert.ok(recipe, source.id);
			const records = [
				...source.ingredients.flatMap((ingredient, position) => {
					const published = recipe.ingredients[position];
					assert.ok(published, `${source.id}/${ingredient.id}`);
					return [
						[ingredient, published] as const,
						...(ingredient.alternatives ?? []).map(
							(alternative, choice) =>
								[alternative, published.alternatives?.[choice]] as const,
						),
					];
				}),
				...source.familyOptions.map(
					(option, position) =>
						[option, recipe.familyOptions[position]] as const,
				),
			];
			for (const [canonicalRecord, published] of records) {
				assert.ok(published, source.id);
				assert.equal(published.weightRef, canonicalRecord.weightRef, source.id);
				assert.deepEqual(
					published.weightReference,
					linked(canonicalRecord),
					source.id,
				);
			}
			assert.deepEqual(recipe.calculation.nutrients, nutritionData.nutrients);
			assert.deepEqual(
				recipe.calculation.rows,
				ingredientRows.get(source.id),
				source.id,
			);
			assert.deepEqual(
				recipe.calculation.familyRows,
				familyRows.get(source.id) ?? [],
				source.id,
			);
		}
	});

	const withSides = canonicalRecipe("shawarma-chicken-bowls");
	const withoutSides = canonicalRecipe("lemon-salmon-and-asparagus");
	const withAlternatives = canonicalRecipe("keto-zuppa-toscana");

	it.each([
		{
			record: "an ingredient",
			recipe: {
				...withSides,
				ingredients: withSides.ingredients.map((ingredient, index) =>
					index === 0
						? { ...ingredient, weightRef: "missing-reference" }
						: ingredient,
				),
			},
			recipeId: "shawarma-chicken-bowls",
		},
		{
			record: "an alternative",
			recipe: {
				...withAlternatives,
				ingredients: withAlternatives.ingredients.map((ingredient) =>
					ingredient.alternatives
						? {
								...ingredient,
								alternatives: ingredient.alternatives.map((alternative) => ({
									...alternative,
									weightRef: "missing-reference",
								})),
							}
						: ingredient,
				),
			},
			recipeId: "keto-zuppa-toscana",
		},
		{
			record: "a side",
			recipe: {
				...withSides,
				familyOptions: withSides.familyOptions.map((option) => ({
					...option,
					weightRef: "missing-reference",
				})),
			},
			recipeId: "shawarma-chicken-bowls",
		},
	])(
		"rejects $record whose weightRef is not in the registry",
		({ recipe, recipeId }) => {
			assert.throws(
				() => publishOnly(recipe),
				libraryError({
					fault: {
						kind: "unknown-weight-reference",
						recipeId,
						weightRef: "missing-reference",
					},
					message: `Recipe ${recipeId} names a weight reference the registry does not hold: missing-reference`,
				}),
			);
		},
	);

	it("rejects a recipe with no ingredient rows", () => {
		assert.throws(
			() =>
				contextualizeRecipes(
					{ ...canonical, recipes: [withoutSides] },
					weights,
					{
						...nutrition,
						recipes: {},
						familyOptions: {},
					},
				),
			libraryError({
				fault: {
					kind: "missing-ingredient-rows",
					recipeId: "lemon-salmon-and-asparagus",
				},
				message:
					"Recipe lemon-salmon-and-asparagus has no ingredient nutrition rows",
			}),
		);
	});

	it("rejects a recipe with optional sides but no side rows", () => {
		assert.throws(
			() =>
				contextualizeRecipes({ ...canonical, recipes: [withSides] }, weights, {
					...nutrition,
					recipes: ownEntry(nutrition.recipes, withSides.id),
					familyOptions: {},
				}),
			libraryError({
				fault: {
					kind: "missing-family-option-rows",
					recipeId: "shawarma-chicken-bowls",
				},
				message:
					"Recipe shawarma-chicken-bowls has optional sides but no family-option nutrition rows",
			}),
		);
	});

	const [keptIngredient, droppedIngredient] = withoutSides.ingredients;
	const [keptSide, droppedSide] = withSides.familyOptions;
	if (!keptIngredient || !droppedIngredient || !keptSide || !droppedSide) {
		throw new Error("The row fixtures need two ingredients and two sides");
	}
	const withoutSidesRows = nutrition.recipes[withoutSides.id];
	const sideRows = nutrition.familyOptions[withSides.id];
	if (!withoutSidesRows || !sideRows) {
		throw new Error("nutrition-data.json needs rows for the row fixtures");
	}
	const mismatchedIngredientRows = libraryError({
		fault: {
			kind: "mismatched-ingredient-rows",
			recipeId: "lemon-salmon-and-asparagus",
		},
		message:
			"Recipe lemon-salmon-and-asparagus has ingredient nutrition rows that do not match its ingredients one to one",
	});
	const mismatchedSideRows = libraryError({
		fault: {
			kind: "mismatched-family-option-rows",
			recipeId: "shawarma-chicken-bowls",
		},
		message:
			"Recipe shawarma-chicken-bowls has family-option nutrition rows that do not match its optional sides one to one",
	});

	it.each([
		{
			mismatch: "an ingredient without a row",
			recipe: {
				...withoutSides,
				ingredients: withoutSides.ingredients.filter(
					(ingredient) => ingredient !== droppedIngredient,
				),
			},
		},
		{
			mismatch: "an ingredient row without an ingredient",
			recipe: {
				...withoutSides,
				ingredients: [
					...withoutSides.ingredients,
					{ ...keptIngredient, id: "unmeasured-extra" },
				],
			},
		},
	])(
		"rejects ingredient rows that do not match the ingredients one to one: $mismatch",
		({ recipe }) => {
			assert.throws(() => publishOnly(recipe), mismatchedIngredientRows);
		},
	);

	it("rejects an ingredient measured by two rows", () => {
		const [firstRow, , ...laterRows] = withoutSidesRows;
		assert.ok(firstRow);
		assert.throws(
			() =>
				contextualizeRecipes(
					{ ...canonical, recipes: [withoutSides] },
					weights,
					{
						...nutrition,
						recipes: { [withoutSides.id]: [firstRow, firstRow, ...laterRows] },
						familyOptions: {},
					},
				),
			mismatchedIngredientRows,
		);
	});

	it("reports mismatched ingredient rows before missing side rows", () => {
		const [firstRow, , ...laterRows] = nutrition.recipes[withSides.id] ?? [];
		assert.ok(firstRow);
		assert.throws(
			() =>
				contextualizeRecipes({ ...canonical, recipes: [withSides] }, weights, {
					...nutrition,
					recipes: { [withSides.id]: [firstRow, firstRow, ...laterRows] },
					familyOptions: {},
				}),
			libraryError({
				fault: {
					kind: "mismatched-ingredient-rows",
					recipeId: "shawarma-chicken-bowls",
				},
				message:
					"Recipe shawarma-chicken-bowls has ingredient nutrition rows that do not match its ingredients one to one",
			}),
		);
	});

	it.each([
		{
			mismatch: "a side without a row",
			recipe: {
				...withSides,
				familyOptions: withSides.familyOptions.filter(
					(option) => option !== droppedSide,
				),
			},
		},
		{
			mismatch: "a side row without a side",
			recipe: {
				...withSides,
				familyOptions: [
					...withSides.familyOptions,
					{ ...keptSide, id: "unmeasured-side" },
				],
			},
		},
		{
			mismatch: "side rows for a recipe without sides",
			recipe: { ...withSides, familyOptions: [] },
		},
	])(
		"rejects family-option rows that do not match the sides one to one: $mismatch",
		({ recipe }) => {
			assert.throws(() => publishOnly(recipe), mismatchedSideRows);
		},
	);

	it("rejects a side measured by two rows", () => {
		const [firstRow, , ...laterRows] = sideRows;
		assert.ok(firstRow);
		assert.throws(
			() =>
				contextualizeRecipes({ ...canonical, recipes: [withSides] }, weights, {
					...nutrition,
					recipes: ownEntry(nutrition.recipes, withSides.id),
					familyOptions: { [withSides.id]: [firstRow, firstRow, ...laterRows] },
				}),
			mismatchedSideRows,
		);
	});

	it.each([{ table: "recipes" as const }, { table: "familyOptions" as const }])(
		"rejects $table rows for a recipe the library does not hold",
		({ table }) => {
			assert.throws(
				() =>
					contextualizeRecipes(
						{ ...canonical, recipes: [withoutSides] },
						weights,
						{
							...nutrition,
							recipes: ownEntry(nutrition.recipes, withoutSides.id),
							familyOptions: {},
							[table]: {
								...ownEntry(nutrition[table], withoutSides.id),
								...ownEntry(nutrition[table], withSides.id),
							},
						},
					),
				libraryError({
					fault: {
						kind: "rows-for-unknown-recipe",
						recipeId: "shawarma-chicken-bowls",
					},
					message:
						"Recipe shawarma-chicken-bowls has nutrition rows but is not in the library",
				}),
			);
		},
	);

	it("rejects a recipe that no longer qualifies as keto", () => {
		assert.throws(
			() =>
				publishOnly({
					...withoutSides,
					nutrition: {
						...withoutSides.nutrition,
						carbs_g: 40,
						net_carbs_g: 30,
					},
				}),
			libraryError({
				fault: { kind: "not-keto", recipeId: "lemon-salmon-and-asparagus" },
				message: "Recipe lemon-salmon-and-asparagus does not qualify as keto",
			}),
		);
	});

	it("rejects a recipe without shared-table guidance", () => {
		assert.throws(
			() => publishOnly({ ...withoutSides, sharedTable: " " }),
			libraryError({
				fault: {
					kind: "missing-shared-table",
					recipeId: "lemon-salmon-and-asparagus",
				},
				message:
					"Recipe lemon-salmon-and-asparagus has no shared-table guidance",
			}),
		);
	});

	it("rejects a recipe whose id was retired", () => {
		const retiredId = "chicken-posole";
		assert.ok(RETIRED_IDS.has(retiredId));
		assert.throws(
			() =>
				contextualizeRecipes(
					{ ...canonical, recipes: [{ ...withoutSides, id: retiredId }] },
					weights,
					{
						...nutrition,
						recipes: { [retiredId]: withoutSidesRows },
						familyOptions: {},
					},
				),
			libraryError({
				fault: { kind: "retired", recipeId: retiredId },
				message: `Recipe ${retiredId} is retired and cannot be published`,
			}),
		);
	});

	it("rejects an operation with non-canonical equipment", () => {
		assert.throws(
			() =>
				publishOnly({
					...withoutSides,
					flow: {
						...withoutSides.flow,
						root: { ...withoutSides.flow.root, equipment: ["Toaster"] },
					},
				}),
			libraryError({
				fault: {
					kind: "invalid-operation-equipment",
					recipeId: "lemon-salmon-and-asparagus",
				},
				message:
					"Recipe lemon-salmon-and-asparagus has an operation with missing, repeated or non-canonical equipment",
			}),
		);
	});
});

describe("registry schemas", () => {
	const parsers = {
		"recipes.json": parseCanonicalLibrary,
		"ingredient-weights.json": parseWeightRegistry,
		"nutrition-data.json": parseNutritionRegistry,
	};

	// Each recipes.json case keeps its first recipe alone, one field broken.
	const firstRecipe = canonicalData.recipes[0];
	const firstIngredient = firstRecipe?.ingredients[0];
	if (!firstRecipe || !firstIngredient) {
		throw new Error("recipes.json needs a recipe with ingredients");
	}
	const otherIngredients = firstRecipe.ingredients.slice(1);
	const libraryWith = (recipe: object) => ({
		...canonicalData,
		recipes: [recipe],
	});
	const withIngredient = (ingredient: object) =>
		libraryWith({
			...firstRecipe,
			ingredients: [ingredient, ...otherIngredients],
		});
	const withRootEquipment = (equipment: readonly unknown[]) =>
		libraryWith({
			...firstRecipe,
			flow: {
				...firstRecipe.flow,
				root: { ...firstRecipe.flow.root, equipment },
			},
		});
	const { amount: _amount, ...unmeasured } = firstIngredient;
	const { equipment: _equipment, ...toolless } = firstRecipe.flow.root;

	it.each([
		{
			rejected: "an unreviewed top-level field",
			registry: "recipes.json" as const,
			value: { ...canonicalData, unreviewed: true },
			fields: ["unreviewed"],
		},
		{
			rejected: "two unreviewed ingredient fields",
			registry: "recipes.json" as const,
			value: withIngredient({ ...firstIngredient, unreviewed: true, draft: 1 }),
			fields: [
				"recipes[0].ingredients[0].unreviewed",
				"recipes[0].ingredients[0].draft",
			],
		},
		{
			rejected: "a null ingredient amount",
			registry: "recipes.json" as const,
			value: withIngredient({ ...firstIngredient, amount: null }),
			fields: ["recipes[0].ingredients[0].amount"],
		},
		{
			rejected: "an ingredient without an amount",
			registry: "recipes.json" as const,
			value: withIngredient(unmeasured),
			fields: ["recipes[0].ingredients[0].amount"],
		},
		...["package", "pinch", ""].map((unit) => ({
			rejected: `the ingredient unit "${unit}"`,
			registry: "recipes.json" as const,
			value: withIngredient({ ...firstIngredient, unit }),
			fields: ["recipes[0].ingredients[0].unit"],
		})),
		{
			rejected: "an operation without equipment",
			registry: "recipes.json" as const,
			value: libraryWith({
				...firstRecipe,
				flow: { ...firstRecipe.flow, root: toolless },
			}),
			fields: ["recipes[0].flow.root.equipment"],
		},
		{
			rejected: "numeric operation equipment",
			registry: "recipes.json" as const,
			value: withRootEquipment([42]),
			fields: ["recipes[0].flow.root.equipment[0]"],
		},
		{
			rejected: "null operation equipment",
			registry: "recipes.json" as const,
			value: withRootEquipment([null]),
			fields: ["recipes[0].flow.root.equipment[0]"],
		},
		{
			rejected: "an unreviewed top-level field",
			registry: "ingredient-weights.json" as const,
			value: { ...weightsData, unreviewed: true },
			fields: ["unreviewed"],
		},
		{
			rejected: "an unreviewed top-level field",
			registry: "nutrition-data.json" as const,
			value: { ...nutritionData, unreviewed: true },
			fields: ["unreviewed"],
		},
	])(
		"rejects $rejected in $registry, naming the registry and the field",
		({ registry, value, fields }) => {
			assert.throws(
				() => parsers[registry](value),
				(error: unknown) => {
					assert.ok(
						error instanceof Error && "registry" in error && "fields" in error,
					);
					assert.deepEqual(
						{
							name: error.name,
							registry: error.registry,
							fields: error.fields,
						},
						{ name: "RegistryShapeError", registry, fields },
					);
					// The first line is this repository's; zod words the lines after it.
					assert.equal(
						error.message.split("\n")[0],
						`${registry}: ${fields.join(", ")}`,
					);
					return true;
				},
			);
		},
	);
});

describe("recipe data contracts", () => {
	it("every previously non-keto archived recipe that remains published now qualifies from complete ingredient sums while preserving publisher source nutrition", () => {
		const adaptedFromArchive = archivedCanonical.recipes.filter(
			(original) =>
				!RETIRED_IDS.has(original.id) && archivedNetCarbs(original) > 12.5,
		);
		assert.ok(adaptedFromArchive.length > 0);
		for (const original of adaptedFromArchive) {
			const recipe = data.recipes.find(
				(candidate) => candidate.id === original.id,
			);
			assert.ok(recipe, original.id);
			const rows = NUTRITION_RECIPES[recipe.id];
			assert.ok(rows, recipe.id);
			for (const key of ["kcal", "protein_g", "carbs_g", "fiber_g"] as const) {
				assert.ok(
					rows.every((row) =>
						Number.isFinite(readNumericMacro(row.macros, key)),
					),
					`${recipe.id}/${key}`,
				);
				const expected: number =
					rows.reduce(
						(sum, row) =>
							sum +
							((readNumericMacro(row.macros, key) ?? 0) * row.grams) / 100,
						0,
					) / 4;
				assert.ok(
					isClose(recipe.nutrition[key], expected),
					`${recipe.id}/${key}`,
				);
			}
			const totalNetCarbs: number =
				rows.reduce(
					(sum, row) =>
						sum +
						((row.macros.carbs_g -
							(row.macros.fiber_g ?? 0) -
							(readNumericMacro(row.macros, "erythritol_g") ?? 0)) *
							row.grams) /
							100,
					0,
				) / 4;
			assert.ok(
				isClose(baseNetCarbs(recipe), Math.max(0, totalNetCarbs)),
				`${recipe.id}/net carbs`,
			);
			assert.ok(totalNetCarbs <= 12.5, recipe.id);
			assert.deepEqual(
				recipe.sourceRecipe?.sourceNutrition,
				original.sourceRecipe?.sourceNutrition,
				recipe.id,
			);
		}
	});

	it("enforces publication boundary, saved keto eligibility, and retirement notices without active ingredient sections", () => {
		const meal = syntheticMeal(12.5);
		assert.equal(requirePublishedRecipe(meal), meal);
		assert.throws(
			() => requirePublishedRecipe(syntheticMeal(12.5001)),
			libraryError({
				fault: { kind: "not-keto", recipeId: meal.id },
				message: `Recipe ${meal.id} does not qualify as keto`,
			}),
		);
		assert.throws(
			() => requirePublishedRecipe({ ...meal, sharedTable: " " }),
			libraryError({
				fault: { kind: "missing-shared-table", recipeId: meal.id },
				message: `Recipe ${meal.id} has no shared-table guidance`,
			}),
		);
		const firstRetired = retired[0];
		assert.ok(firstRetired);
		assert.throws(
			() => requirePublishedRecipe({ ...meal, id: firstRetired.id }),
			libraryError({
				fault: { kind: "retired", recipeId: firstRetired.id },
				message: `Recipe ${firstRetired.id} is retired and cannot be published`,
			}),
		);

		assert.equal(isKetoSavedRecipe({ recipe: syntheticMeal(12.5) }), true);
		assert.equal(isKetoSavedRecipe({ recipe: syntheticMeal(12.6) }), false);
		assert.equal(
			isKetoSavedRecipe({
				recipe: { ...syntheticMeal(4), id: firstRetired.id },
			}),
			false,
		);
		assert.equal(
			isKetoSavedRecipe({
				recipe: { ...syntheticMeal(4), sharedTable: undefined },
			}),
			true,
		);
		const smoothie = {
			...syntheticMeal(20),
			type: "smoothie" as const,
			estimatedYieldMl: 8 * 29.5735295625 * 8,
		};
		assert.equal(isKetoSavedRecipe({ recipe: smoothie }), true);
		assert.equal(
			isKetoSavedRecipe({
				recipe: { ...smoothie, estimatedYieldMl: 8 * 29.5735295625 * 4 },
			}),
			false,
		);
		for (const record of [
			null,
			{},
			{ recipe: {} },
			{ recipe: { type: "smoothie" } },
		]) {
			assert.equal(isKetoSavedRecipe(record), false);
		}

		assert.equal(retired.length, 8);
		assert.equal(new Set(retired.map(({ id }) => id)).size, retired.length);
		for (const recipe of retired) {
			assert.equal(retiredRecipePath(recipe.id), `/recipes/${recipe.id}/`);
			const { type } = recipe;
			assert.ok(type === "meal" || type === "smoothie", recipe.id);
			const markdown = retirementMarkdown({ ...recipe, type });
			assert.ok(markdown.includes(recipe.title));
			assert.ok(markdown.includes("no longer in the keto collection"));
			assert.ok(
				markdown.includes(
					`/recipes/${recipe.type === "smoothie" ? "smoothies" : "meals"}/`,
				),
			);
			assert.ok(!markdown.includes("## Ingredients"));
		}
		for (const id of ["missing", "../carrot-cake", "CARROT-CAKE"]) {
			assert.equal(retiredRecipePath(id), null);
		}
	});

	it("preserves publisher provenance, reactive proxy compatibility, fresh ingredient snapshots, and complete ingredient measurements", () => {
		const adapted = data.recipes.filter(
			(recipe): recipe is Recipe & { readonly sourceRecipe: SourceRecipe } =>
				recipe.sourceRecipe !== undefined,
		);
		assert.ok(adapted.length > 0);
		for (const recipe of data.recipes) {
			for (const ingredient of [
				...recipe.ingredients,
				...recipe.familyOptions,
			]) {
				assert.ok(
					Number.isFinite(ingredient.amount) && ingredient.amount > 0,
					`${recipe.id}/${ingredient.id}`,
				);
			}
			for (const value of Object.values(recipe.nutrition)) {
				assert.ok(Number.isFinite(value), recipe.id);
			}
			const expectedNetCarbs = Math.max(
				0,
				recipe.nutrition.carbs_g -
					recipe.nutrition.fiber_g -
					(recipe.nutrition.erythritol_g ?? 0),
			);
			assert.ok(
				isClose(recipe.nutrition.net_carbs_g, expectedNetCarbs, 1e-6),
				recipe.id,
			);
		}

		for (const recipe of adapted) {
			const sourceRecipe = new Proxy(recipe.sourceRecipe, {});
			const document = recipeDocument({ ...recipe, sourceRecipe });
			const parsed: unknown = JSON.parse(JSON.stringify(document));
			assert.ok(typeof parsed === "object" && parsed !== null);
			const roundTripped = new Map<string, unknown>(Object.entries(parsed));
			assert.deepEqual(document.sourceRecipe, recipe.sourceRecipe, recipe.id);
			assert.deepEqual(
				roundTripped.get("sourceRecipe"),
				recipe.sourceRecipe,
				recipe.id,
			);
			assert.deepEqual(roundTripped.get("sources"), recipe.sources, recipe.id);
			assert.equal(
				roundTripped.get("nutritionNote"),
				recipe.sourceRecipe.nutritionBasis,
				recipe.id,
			);

			const markdown = documentMarkdown(document);
			for (const source of recipe.sources) {
				assert.ok(markdown.includes(source.url), recipe.id);
			}
			assert.match(markdown, /Nutrition assumptions:/u);

			const estimate = recipe.sourceRecipe.nutritionEstimate;
			const rows = NUTRITION_RECIPES[recipe.id];
			assert.ok(rows && rows.length > 0, recipe.id);
			assert.ok(estimate.assumptions.length > 0, recipe.id);
			assert.deepEqual(
				estimate.ingredientSnapshot,
				recipe.ingredients.map(({ id, name, amount, unit, state }) => ({
					id,
					name,
					amount,
					unit,
					state,
				})),
				recipe.id,
			);
			for (const row of rows) {
				const ingredient = recipe.ingredients.find(
					(candidate) => candidate.id === row.ingredientId,
				);
				assert.ok(ingredient, recipe.id);
				const { name, amount, unit, state } = ingredient;
				assert.deepEqual(
					row.ingredientSnapshot,
					{ name, amount, unit, state },
					recipe.id,
				);
				assert.ok(row.grams > 0, recipe.id);
				assert.ok(row.source.startsWith("https://"), recipe.id);
			}
			for (const key of estimate.estimatedMacroFields.filter(
				(field) =>
					field !== "net_carbs_g" &&
					!estimate.publisherBaselineFields?.includes(field),
			)) {
				const total: number =
					rows.reduce((sum, row) => {
						const value = readNumericMacro(row.macros, key);
						assert.ok(Number.isFinite(value), `${recipe.id}/${key}`);
						return sum + ((value ?? 0) * row.grams) / 100;
					}, 0) / 4;
				const recorded = recipe.nutrition[key];
				assert.ok(recorded !== undefined, `${recipe.id}/${key}`);
				assert.ok(isClose(total, recorded, 1e-6), `${recipe.id}/${key}`);
			}
			assert.equal(
				dietaryClass(recipe),
				baseNetCarbs(recipe) <= 12.5 ? "keto" : "nonketo",
				recipe.id,
			);
		}

		for (const recipe of adapted) {
			const { resolvedUrl } = recipe.sourceRecipe;
			if (resolvedUrl === undefined) continue;
			assert.ok(
				documentMarkdown(recipeDocument(recipe)).includes(resolvedUrl),
				recipe.id,
			);
		}

		const missingTimes = data.recipes.filter(
			(recipe) =>
				recipe.activeMinutes === null ||
				recipe.totalMin === null ||
				recipe.totalMax === null,
		);
		assert.ok(missingTimes.length > 0);
		for (const recipe of missingTimes.filter(
			(candidate) => candidate.totalMin === null || candidate.totalMax === null,
		)) {
			assert.equal(recipeDocument(recipe).totalTime, "Not provided");
		}
		for (const recipe of missingTimes.filter(
			(candidate) => candidate.activeMinutes === null,
		)) {
			assert.match(
				documentMarkdown(recipeDocument(recipe)),
				/Preparation time not provided/u,
			);
		}
	});

	it("models calamari frying oil/squid carbs, lemon-chicken side separation, and pork vs ground meat endpoints accurately", () => {
		const calamari = data.recipes.find(
			(candidate) => candidate.id === "keto-fried-calamari",
		);
		assert.ok(calamari);
		const calamariRows = NUTRITION_RECIPES[calamari.id];
		assert.ok(calamariRows);
		const squid = calamari.ingredients.find((ingredient) =>
			/squid|calamari/iu.test(ingredient.name),
		);
		const oil = calamari.ingredients.find((ingredient) =>
			/oil/iu.test(ingredient.name),
		);
		assert.ok(squid);
		assert.ok(oil);
		const squidRow = calamariRows.find((row) => row.ingredientId === squid.id);
		const oilRow = calamariRows.find((row) => row.ingredientId === oil.id);
		assert.ok(squidRow);
		assert.ok(oilRow);
		assert.equal(squidRow.macros.carbs_g, 3.08);
		assert.ok(oilRow.nutrients.fat > 90);
		assert.ok(isClose(oilRow.grams, ingredientGrams(oil)));
		const expectedFat =
			calamariRows.reduce(
				(sum, row) => sum + (row.nutrients.fat * row.grams) / 100,
				0,
			) / 4;
		assert.ok(isClose(displayNutrition(calamari).fat_g, expectedFat));
		assert.ok(
			calamari.allergens.some((allergen: string) =>
				/mollusc|mollusk|squid/iu.test(allergen),
			),
		);
		assert.ok(
			calamari.allergens.some((allergen: string) =>
				/almond|tree nut/iu.test(allergen),
			),
		);
		assert.ok(
			calamari.allergens.some((allergen: string) => /egg/iu.test(allergen)),
		);

		const lemonChicken = data.recipes.find(
			(candidate) => candidate.id === "lemon-chicken-potatoes-and-green-beans",
		);
		const archivedLemonChicken = archivedCanonical.recipes.find(
			(candidate) => candidate.id === "lemon-chicken-potatoes-and-green-beans",
		);
		assert.ok(lemonChicken);
		assert.ok(archivedLemonChicken);
		assert.ok(
			!lemonChicken.ingredients.some((ingredient) =>
				/potato/iu.test(ingredient.name),
			),
		);
		const chicken = lemonChicken.ingredients.find(
			(ingredient) => ingredient.id === "chicken_thigh",
		);
		const archivedChicken = archivedLemonChicken.ingredients.find(
			(ingredient) => ingredient.id === "chicken_thigh",
		);
		assert.ok(chicken);
		assert.ok(archivedChicken);
		assert.equal(archivedChicken.unit, "g");
		assert.ok(
			isClose(
				ingredientGrams(chicken),
				ingredientGrams({ amount: archivedChicken.amount, unit: "g" }),
			),
		);
		const potato = lemonChicken.familyOptions.find((side) =>
			/potato/iu.test(side.ingredientName),
		);
		assert.ok(potato);
		const lemonDoc = recipeDocument(lemonChicken, {
			servings: 4,
			units: "grams",
			familyDiners: 2,
			familyChoice: { [lemonChicken.id]: potato.id },
		});
		assert.equal(lemonDoc.sideDiners, 2);
		assert.ok(lemonDoc.sideIngredient);
		assert.ok(
			isClose(lemonDoc.sideIngredient.grams, ingredientGrams(potato) * 2),
		);
		assert.ok(
			isClose(lemonDoc.nutrition.net_carbs_g, baseNetCarbs(lemonChicken)),
		);
		assert.ok(lemonDoc.sideNutritionPerDiner);
		assert.ok(lemonDoc.sideNutritionPerDiner.net_carbs_g > 0);

		for (const id of [
			"source-easy-cajun-pork-chops-with-lemon-garlic-zucchini",
			"source-garlic-butter-pork-with-lemon-asparagus",
		]) {
			const recipe = data.recipes.find((candidate) => candidate.id === id);
			assert.ok(recipe, id);
			const preparation = recipe.flow.prep.join(" ");
			assert.match(preparation, /145°F/u, id);
			assert.match(preparation, /3[ -]minute/u, id);
			assert.doesNotMatch(preparation, /raw pork sausage/iu, id);
		}
		for (const id of [
			"source-zuppa-toscana",
			"source-low-carb-taco-casserole",
		]) {
			const recipe = data.recipes.find((candidate) => candidate.id === id);
			assert.ok(recipe, id);
			const preparation = recipe.flow.prep.join(" ");
			assert.match(preparation, /160°F/u, id);
			assert.doesNotMatch(preparation, /145°F/u, id);
		}
	});

	it("forbids plain salt and developer prose while keeping cooking-note formatting and organic-label stripping accurate", () => {
		const plainSalt =
			/^(?:(?:fine(?: grain)? sea|fine|Morton coarse kosher) )?salt$/iu;
		const developerProse =
			/\b(?:not counted in nutrition|included in this estimate|source suggests|source calls for|source method|source quantity range|explicit adaptation|malformed source|unquantified in source)\b/iu;

		assert.equal(
			cookingNotes("raw; skinless · Slice evenly. Pat dry before searing."),
			"raw · skinless · Slice evenly. · Pat dry before searing.",
		);
		assert.equal(
			ingredientText("Organic conventionally grown baby spinach"),
			"baby spinach",
		);
		assert.equal(
			ingredientText("Bake in a conventional oven until golden"),
			"Bake in a conventional oven until golden",
		);

		const proseOffenders: string[] = [];
		for (const recipe of data.recipes) {
			assert.equal(
				recipe.ingredients.some((ingredient) =>
					plainSalt.test(ingredient.name),
				),
				false,
				recipe.id,
			);
			for (const ingredient of recipe.ingredients) {
				for (const field of [ingredient.state, ingredient.note]) {
					if (typeof field === "string" && developerProse.test(field)) {
						proseOffenders.push(`${recipe.id}/${ingredient.id}: ${field}`);
					}
				}
			}
		}
		assert.deepEqual(proseOffenders, []);
	});

	it("carries heat adjustment guidance into Markdown and flow HTML for every heat-bearing ingredient without mislabeling mild ingredients", () => {
		const heat =
			/cayenne|jalape|sriracha|hot sauce|chipotle|chili|chilli|harissa|cajun|taco (?:seasoning|spice)|pepperoncini|enchilada|rotel|andouille|spicy|^(?:crushed )?red pepper(?: flakes)?$/iu;
		const adjustment = /less heat|more heat/u;
		const sweet = /bell pepper|^(?:smoked |ground )?paprika$/iu;

		for (const recipe of data.recipes) {
			const hot = recipe.ingredients.filter((ingredient) =>
				heat.test(ingredient.name),
			);
			if (hot.length === 0) continue;
			const document = recipeDocument(recipe, { servings: 6, units: "metric" });
			const markdown = documentMarkdown(document);
			const cookingHtml = gridHtml(
				recipe.title,
				flowGrid(recipe, { servings: 6, units: "metric" }),
			);
			const dom = new JSDOM(cookingHtml);
			try {
				const cooking = dom.window.document.body.textContent ?? "";
				for (const ingredient of hot) {
					assert.match(
						ingredient.note,
						adjustment,
						`${recipe.id}: ${ingredient.name}`,
					);
					assert.ok(
						markdown.includes(ingredient.note),
						`${recipe.id}: Markdown heat note`,
					);
					assert.ok(
						cooking.includes(ingredient.note),
						`${recipe.id}: cooking heat guidance`,
					);
				}
			} finally {
				dom.window.close();
			}
			for (const ingredient of recipe.ingredients.filter((item) =>
				sweet.test(item.name),
			)) {
				assert.doesNotMatch(
					ingredient.note || "",
					adjustment,
					`${recipe.id}: mild ingredient`,
				);
			}
		}
	});

	it("keeps unmeasured cooking spray in flow.prep, enforces first-use ingredient order, and loads smoothie water before seeds, greens, and fruit", () => {
		const spray = /spray/iu;
		for (const recipe of data.recipes) {
			const firstUse = new Set<string>();
			function visit(node: FlowNode) {
				if ("ingredientId" in node) firstUse.add(node.ingredientId);
				else node.children.forEach(visit);
			}
			visit(recipe.flow.root);
			assert.deepEqual(
				recipe.ingredients.map((ingredient) => ingredient.id),
				[...firstUse],
				recipe.id,
			);
		}

		const preparationSprays = [
			[
				"source-steak-rolls",
				"Grease the skillet with cooking spray or a little olive oil before searing",
			],
			[
				"source-sausage-broccoli-cheddar-sheet-pan",
				"Line a baking sheet and lightly coat it with cooking oil spray",
			],
			[
				"source-lemon-garlic-shrimp-and-broccolini-sheet-pan-meal",
				"Lightly spray a rimmed baking sheet with oil if desired",
			],
			[
				"source-basic-keto-chaffle-recipe",
				"Lightly coat with cooking spray if needed and permitted by the manual",
			],
		] as const;
		for (const [id, instruction] of preparationSprays) {
			const recipe = data.recipes.find((candidate) => candidate.id === id);
			assert.ok(recipe, id);
			assert.ok(recipe.flow.prep.join(" ").includes(instruction), id);
			assert.ok(validateFlow(recipe));
		}

		const measuredSprays = data.recipes.flatMap((recipe) =>
			recipe.ingredients.filter((ingredient) =>
				ingredient.alternatives?.some((choice) => spray.test(choice.name)),
			),
		);
		assert.equal(measuredSprays.length, 2);
		for (const ingredient of measuredSprays) {
			assert.equal(ingredient.amount, 1);
			assert.equal(ingredient.unit, "tbsp");
			const alternative = ingredient.alternatives?.find(
				(choice: { name: string }) => spray.test(choice.name),
			);
			assert.ok(alternative);
			assert.match(alternative.name, /cooking spray/iu);
			assert.equal(alternative.amount, 1);
			assert.equal(alternative.unit, "g");
		}

		for (const recipe of data.recipes.filter(
			(candidate) => candidate.type === "smoothie",
		)) {
			assert.equal(recipe.ingredients[0]?.id, "water", recipe.id);
			const rows = flowGrid(recipe, { servings: 4, units: "us" }).rows;
			assert.equal(rows[0]?.ingredient.ingredientId, "water", recipe.id);
			const ids = rows.map((row) => row.ingredient.ingredientId);
			const firstFruit = Math.min(
				...["avocado", "banana", "strawberry", "cucumber"]
					.map((id) => ids.indexOf(id))
					.filter((index) => index >= 0),
			);
			for (const early of ["lime", "yogurt", "flax", "hemp", "spinach"].filter(
				(id) => ids.includes(id),
			)) {
				assert.ok(ids.indexOf(early) < firstFruit, `${recipe.id} ${early}`);
			}
		}
	});

	it("places shared seasoning totals before dependent operations and validates explicit equipment on every canonical operation", () => {
		const findSource = (slug: string) =>
			data.recipes.find((recipe) => recipe.id === `source-${slug}`);
		const totalPrepCases = [
			["10-minute-sheet-pan-steak-with-lemon-zucchini", ["ingredient-10"]],
			[
				"stuffed-chicken-breast-with-mozzarella-and-spinach",
				["ingredient-12-pepper"],
			],
			[
				"garlic-lemon-chicken-breasts-with-green-beans",
				["ingredient-6", "ingredient-7", "ingredient-9-pepper"],
			],
		] as const;
		for (const [slug, totals] of totalPrepCases) {
			const recipe = findSource(slug);
			assert.ok(recipe, slug);
			const preparation = operation(recipe.flow.root.children.at(0));
			assert.deepEqual(preparation.children.map(leafId), [...totals], slug);
			assert.match(preparation.action, /Before/u);
			assert.match(preparation.action, /no measured split/u);
			assert.ok(
				preparation.children.every(
					(child) => "ingredientId" in child && child.fraction === 1,
				),
				slug,
			);
			const totalIds: readonly string[] = totals;
			assert.ok(
				!recipe.flow.root.children.some((child) =>
					totalIds.includes(leafId(child) ?? ""),
				),
				slug,
			);
		}
		const sheetPan = findSource(
			"sheet-pan-garlic-butter-chicken-and-asparagus",
		);
		assert.ok(sheetPan);
		const butter = operation(
			sheetPan.flow.root.children.find(
				(node) =>
					"action" in node && node.action.startsWith("Mix melted butter"),
			),
		);
		assert.ok(!butter.children.some((node) => leafId(node) === "ingredient-8"));
		assert.ok(
			butter.children.some((node) => leafId(node) === "ingredient-8-pepper"),
		);
		const steak = findSource("garlic-butter-steak-and-green-beans");
		assert.ok(steak);
		assert.ok(
			operation(steak.flow.root.children.at(0)).children.some(
				(node) => leafId(node) === "ingredient-9",
			),
		);
		assert.ok(
			!steak.flow.root.children.some((node) => leafId(node) === "ingredient-9"),
		);

		const operationTools = (recipe: Recipe) =>
			flowGrid(recipe).rows.flatMap((row) =>
				row.cells.flatMap((cell) =>
					cell.kind === "operation" ? [cell.equipment] : [],
				),
			);
		for (const recipe of data.recipes) {
			assert.equal(requireOperationEquipment(recipe), recipe, recipe.id);
			for (const equipment of operationTools(recipe)) {
				assert.ok(equipment.length > 0, recipe.id);
			}
		}

		const salmon = data.recipes.find((recipe) => recipe.key === "salmon");
		assert.ok(salmon);
		assert.ok(
			operationTools(salmon).some(
				(equipment) =>
					equipment.includes("Chopping board") &&
					equipment.includes("Air fryer"),
			),
		);
		const allAssigned = data.recipes.flatMap(operationTools).flat();
		assert.ok(allAssigned.includes("Large bowl"));
		assert.ok(allAssigned.includes("Small bowl"));

		const rewriteActions = (node: FlowOperation): FlowOperation => ({
			...node,
			action: "Follow this step carefully.",
			children: node.children.map((child) =>
				"children" in child ? rewriteActions(child) : child,
			),
		});
		const rewritten = {
			...salmon,
			flow: { ...salmon.flow, root: rewriteActions(salmon.flow.root) },
		};
		assert.deepEqual(operationTools(rewritten), operationTools(salmon));

		const brokenEquipment: readonly (readonly string[])[] = [
			[],
			["Unknown tool"],
			["Pans", "Pans"],
		];
		for (const equipment of brokenEquipment) {
			const broken: Recipe = {
				...salmon,
				flow: { ...salmon.flow, root: { ...salmon.flow.root, equipment } },
			};
			assert.equal(validateFlow(broken), true);
			assert.throws(
				() => requireOperationEquipment(broken),
				libraryError({
					fault: { kind: "invalid-operation-equipment", recipeId: broken.id },
					message: `Recipe ${broken.id} has an operation with missing, repeated or non-canonical equipment`,
				}),
			);
		}
	});

	it("validates the WebP responsive 4:3 image contract, alt/caption quality, and asset integrity for every canonical recipe", () => {
		const validRef = referenceImageRecipe();
		const publicAssets = { read: readPublicAsset };
		assert.doesNotThrow(() => validateRecipeImage(validRef, publicAssets));

		const invalidMetadataCases: [
			(recipe: ReturnType<typeof referenceImageRecipe>) => void,
			RegExp,
		][] = [
			[
				(recipe) => {
					recipe.image.styleVersion = "unreviewed-v2";
				},
				/styleVersion/u,
			],
			[
				(recipe) => {
					recipe.image.alt = "A delicious recipe image served on a plate.";
				},
				/defining foods/u,
			],
			[
				(recipe) => {
					recipe.image.alt = "Illustration of salmon and asparagus on a plate.";
				},
				/defining foods/u,
			],
			[
				(recipe) => {
					recipe.image.caption = "Photograph of the cooked meal.";
				},
				/caption/u,
			],
			[
				(recipe) => {
					recipe.image.src = "https://publisher.example/photo-960.webp";
				},
				/local 960/u,
			],
			[
				(recipe) => {
					recipe.image.src = "/recipes/media/../photo-960.webp";
				},
				/local 960/u,
			],
			[
				(recipe) => {
					recipe.image.src = "/recipes/media/photo.svg";
				},
				/local 960/u,
			],
			[
				(recipe) => {
					recipe.image.cardSrc = recipe.image.src;
				},
				/Card src/u,
			],
			[
				(recipe) => {
					recipe.image.width = 1440;
				},
				/Detail width/u,
			],
			[
				(recipe) => {
					recipe.image.height = 960;
				},
				/Detail height/u,
			],
			[
				(recipe) => {
					recipe.image.cardSrcset = recipe.image.cardSrcset.replace(
						"480w",
						"960w",
					);
				},
				/Card srcset/u,
			],
			[
				(recipe) => {
					recipe.image.detailSrcset = recipe.image.cardSrcset;
				},
				/Detail srcset/u,
			],
			[
				(recipe) => {
					recipe.image.detailSrcset = recipe.image.detailSrcset.replace(
						"/recipes/media/",
						"https://publisher.example/",
					);
				},
				/local image family/u,
			],
			[
				(recipe) => {
					recipe.image.detailSrcset = recipe.image.detailSrcset.replace(
						"-1440.webp 1440w",
						"-960.webp 1440w",
					);
				},
				/width descriptor/u,
			],
		];
		const { image: _image, ...imageless } = referenceImageRecipe();
		assert.throws(
			() => validateRecipeImage(imageless, publicAssets),
			/Missing recipe image/u,
		);
		const { styleVersion: _styleVersion, ...unversioned } = validRef.image;
		assert.throws(
			() =>
				validateRecipeImage({ ...validRef, image: unversioned }, publicAssets),
			/styleVersion/u,
		);
		for (const [mutate, expectedMessage] of invalidMetadataCases) {
			const candidate = referenceImageRecipe();
			mutate(candidate);
			assert.throws(
				() => validateRecipeImage(candidate, publicAssets),
				expectedMessage,
			);
		}

		const tempRoot = mkdtempSync(join(tmpdir(), "recipe-image-contract-"));
		try {
			const mediaDir = join(tempRoot, "recipes", "media");
			mkdirSync(mediaDir, { recursive: true });
			const src480 = resolve(PUBLIC_ROOT, validRef.image.cardSrc.slice(1));
			const src960 = resolve(PUBLIC_ROOT, validRef.image.src.slice(1));
			const src1440 = src960.replace("-960.webp", "-1440.webp");
			const tempAssets = {
				read: (sitePath: string) =>
					readFileSync(join(tempRoot, sitePath.slice(1))),
			};
			copyFileSync(src480, join(mediaDir, basename(src480)));
			copyFileSync(src960, join(mediaDir, basename(src960)));
			assert.throws(() => validateRecipeImage(validRef, tempAssets), /ENOENT/u);
			copyFileSync(src1440, join(mediaDir, basename(src1440)));
			copyFileSync(src960, join(mediaDir, basename(src480)));
			assert.throws(
				() => validateRecipeImage(validRef, tempAssets),
				/pixels must match/u,
			);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
		assert.throws(
			() => webpDimensions(Buffer.from('<svg viewBox="0 0 960 720"></svg>')),
			/not a WebP/u,
		);
		const bytes = readFileSync(
			resolve(PUBLIC_ROOT, validRef.image.src.slice(1)),
		);
		assert.throws(
			() => webpDimensions(bytes.subarray(0, bytes.length - 10)),
			/RIFF length/u,
		);

		const sharedAssets = { read: readPublicAsset, measured: new Map() };
		const failures: string[] = [];
		for (const recipe of data.recipes) {
			try {
				validateRecipeImage(recipe, sharedAssets);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				failures.push(`${recipe.id}: ${message.split("\n")[0] ?? ""}`);
			}
		}
		assert.equal(
			failures.length,
			0,
			`${failures.length} recipe image contract failures:\n${failures.join("\n")}`,
		);
	});

	it("keeps docs/recipe-units-audit.json fresh and passes fat and 4/4/9 Atwater nutrition audits across all supported portions", async () => {
		const AUDIT = new URL(
			"../../docs/recipe-units-audit.json",
			import.meta.url,
		);
		const committed = await readFile(AUDIT, "utf8");
		const fresh = memoryCli(new Map(), (file) => readFile(file, "utf8"));
		assert.equal(
			await unitAuditMain([], fresh.deps),
			0,
			messagesAt(fresh.lines, "error").join("\n"),
		);
		assert.deepEqual(messagesAt(fresh.lines, "error"), []);

		const stale = memoryCli(new Map([[AUDIT, `${committed}\n`]]));
		assert.equal(await unitAuditMain([], stale.deps), 1);
		assert.deepEqual(messagesAt(stale.lines, "error"), [
			"Stale recipe unit audit. Run node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts --write.",
		]);
		assert.equal(await unitAuditMain(["--write"], stale.deps), 0);
		assert.equal(stale.written.get(AUDIT.href), committed);
		assert.equal(await unitAuditMain([], stale.deps), 0);
		await assert.rejects(unitAuditMain(["--check"], stale.deps), {
			message: /^Usage:/u,
		});

		const audit = auditNutrition(data);
		assert.equal(audit.recipeCount, data.recipes.length);
		assert.equal(
			audit.ingredientCount,
			data.recipes.reduce((sum, recipe) => sum + recipe.ingredients.length, 0),
		);
		for (const entry of audit.entries) {
			assert.ok(entry.sourceUrls.length > 0, entry.recipeId);
			for (const portion of entry.servings) {
				assert.ok(
					portion.nutrition.fat_g !== null && portion.nutrition.fat_g >= 0,
					entry.recipeId,
				);
				assert.equal(portion.fat.issue, null, entry.recipeId);
				assert.equal(
					portion.energy.issue,
					null,
					`${entry.recipeId}/${portion.servings}: ${portion.energy.issue}`,
				);
			}
		}

		assert.ok(
			energyAudit({
				kcal: 200,
				protein_g: 20,
				carbs_g: 10,
				fat_g: 20,
				fiber_g: 2,
			}).issue,
		);
		assert.ok(
			energyAudit({
				kcal: 200,
				protein_g: 20,
				carbs_g: 10,
				fat_g: null,
				fiber_g: 2,
			}).issue,
		);
		assert.equal(
			energyAudit({
				kcal: 195,
				protein_g: 20,
				carbs_g: 10,
				fat_g: 10,
				fiber_g: 2,
			}).issue,
			null,
		);

		const kabobs = data.recipes.find(
			(item) => item.id === "source-grilled-salmon-kabobs-with-greek-marinade",
		);
		assert.ok(kabobs);
		const kabobDoc = recipeDocument(kabobs, { servings: 6 });
		assert.equal(
			kabobDoc.nutritionPortionLabel,
			"per serving (1/6 of prepared batch)",
		);
		assert.equal("energyCorrection" in kabobDoc.nutritionModel, false);
		assert.match(documentMarkdown(kabobDoc), /fat: [\d.]+ g/u);
		const fatAudit = ingredientFatAudit(kabobs, 4, 12.453);
		assert.ok(fatAudit.largestIngredientFatGrams > 13);
		assert.ok(fatAudit.ingredientFatGrams > 29);
		assert.ok(fatAudit.issue);

		for (const item of data.recipes.filter(
			(entry) => entry.sourceRecipe?.preCompleteIngredientNutritionEstimate,
		)) {
			const rows = NUTRITION_RECIPES[item.id];
			assert.ok(rows, item.id);
			for (const key of ["kcal", "protein_g", "carbs_g", "fiber_g"] as const) {
				const expected: number =
					rows.reduce(
						(sum, row) =>
							sum +
							((readNumericMacro(row.macros, key) ?? 0) * row.grams) / 100,
						0,
					) / 4;
				assert.ok(isClose(item.nutrition[key], expected), `${item.id}/${key}`);
			}
			assert.deepEqual(
				item.sourceRecipe?.nutritionEstimate.publisherBaselineFields,
				[],
			);
		}

		const smoothie = data.recipes.find((item) => item.type === "smoothie");
		assert.ok(smoothie);
		assert.equal(
			nutritionPortionLabel(smoothie, 8),
			"per estimated 8 fl oz (237 mL) glass",
		);
		assert.equal(
			nutritionPortionLabel(kabobs, 99),
			"per serving (1/4 of prepared batch)",
		);

		const stirFry = data.recipes.find(
			(item) => item.id === "source-sesame-chicken-keto-stir-fry",
		);
		assert.ok(stirFry);
		assert.equal(stirFry.nutrition.erythritol_g, 6);
		assert.ok(
			isClose(
				stirFry.nutrition.net_carbs_g,
				stirFry.nutrition.carbs_g - stirFry.nutrition.fiber_g - 6,
			),
		);
		assert.partialDeepStrictEqual(
			energyAudit({
				kcal: 0,
				protein_g: 0,
				carbs_g: 8,
				fiber_g: 0,
				fat_g: 0,
				erythritol_g: 8,
			}),
			{ differenceKcal: 0 },
		);
	});
});
