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
} from "../../src/components/recipes/cooking-notes.mjs";
import { validateOperationEquipment } from "../../src/components/recipes/flow-equipment.ts";
import { ingredientGrams } from "../../src/components/recipes/ingredient-units.mjs";
import nutritionData from "../../src/components/recipes/nutrition-data.json" with {
	type: "json",
};
import data from "../../src/components/recipes/recipe-data.server.mjs";
import {
	documentMarkdown,
	recipeDocument,
} from "../../src/components/recipes/recipe-export.mjs";
import {
	dietaryClass,
	displayNutrition,
	nutritionPortionLabel,
} from "../../src/components/recipes/recipe-logic.mjs";
import {
	isKetoSavedRecipe,
	requirePublishedRecipe,
	retirementMarkdown,
} from "../../src/components/recipes/recipe-publication.mjs";
import { retiredRecipePath } from "../../src/components/recipes/recipe-url.mjs";
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import {
	auditNutrition,
	energyAudit,
	ingredientFatAudit,
} from "../../src/components/recipes/tools/audit-nutrition.mjs";
import { unitAudit } from "../../src/components/recipes/tools/audit-units.mjs";
import {
	validateRecipeImage,
	webpDimensions,
} from "../../src/components/recipes/tools/image-contract.mjs";
import {
	flowGrid,
	gridHtml,
	validateFlow,
} from "../../src/components/recipes/trn-logic.mjs";

const PUBLIC_ROOT = fileURLToPath(new URL("../../public/", import.meta.url));
const RETIRED_IDS = new Set(retired.map(({ id }) => id));
const NUTRITION_RECIPES: Record<
	string,
	(typeof nutritionData.recipes)[keyof typeof nutritionData.recipes]
> = nutritionData.recipes;

interface RecipeIngredientLike {
	id: string;
	name: string;
	amount: number | null;
	unit: string;
	state: string;
	note: string;
	alternatives?: { name: string; amount: number; unit: string }[];
}

interface FamilyOptionLike {
	id: string;
	ingredientName: string;
	amount: number;
}

const isClose = (actual: number, expected: number, tolerance = 1e-8) =>
	Math.abs(actual - expected) < tolerance;

function readNumericMacro(
	macros: Record<string, number | null | undefined>,
	key: string,
): number | null | undefined {
	return macros[key];
}

function syntheticMeal(netCarbs: number) {
	return {
		id: "synthetic-meal",
		type: "meal",
		sharedTable: "Offer rice separately.",
		nutrition: { carbs_g: netCarbs + 2, fiber_g: 2 },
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
	const recipe = structuredClone(found);
	recipe.image.styleVersion = "warm-overhead-v1";
	return recipe;
}

describe("recipe data contracts", () => {
	it("publishes only keto recipes with shared-table guidance, excludes retired IDs, and retains non-retired archived IDs", () => {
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
		for (const recipe of data.recipes) {
			assert.equal(dietaryClass(recipe), "keto", recipe.id);
			assert.ok(displayNutrition(recipe).net_carbs_g <= 12.5, recipe.id);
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

	it("every previously non-keto archived recipe that remains published now qualifies from complete ingredient sums while preserving publisher source nutrition", () => {
		const adaptedFromArchive = archivedCanonical.recipes.filter(
			(original) =>
				!RETIRED_IDS.has(original.id) &&
				displayNutrition(original).net_carbs_g > 12.5,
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
				isClose(
					displayNutrition(recipe).net_carbs_g,
					Math.max(0, totalNetCarbs),
				),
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
			/qualify as keto/u,
		);
		assert.throws(
			() => requirePublishedRecipe({ ...meal, sharedTable: " " }),
			/shared-table/u,
		);
		const firstRetired = retired[0];
		assert.ok(firstRetired);
		assert.throws(
			() => requirePublishedRecipe({ ...meal, id: firstRetired.id }),
			/retired/u,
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
			type: "smoothie",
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
			const markdown = retirementMarkdown(recipe);
			assert.ok(markdown.includes(recipe.title));
			assert.ok(markdown.includes("no longer in the keto collection"));
			assert.ok(
				markdown.includes(
					`/recipes/${recipe.type === "smoothie" ? "smoothies" : "meals"}/`,
				),
			);
			assert.ok(!markdown.includes("## Ingredients"));
		}
		for (const id of ["missing", "../carrot-cake", "CARROT-CAKE", undefined]) {
			assert.equal(retiredRecipePath(id), null);
		}
	});

	it("preserves publisher provenance, reactive proxy compatibility, fresh ingredient snapshots, and complete ingredient measurements", () => {
		const adapted = data.recipes.filter((recipe) => recipe.sourceRecipe);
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
			const roundTripped = JSON.parse(JSON.stringify(document));
			assert.deepEqual(document.sourceRecipe, recipe.sourceRecipe, recipe.id);
			assert.deepEqual(
				roundTripped.sourceRecipe,
				recipe.sourceRecipe,
				recipe.id,
			);
			assert.deepEqual(roundTripped.sources, recipe.sources, recipe.id);
			assert.equal(
				roundTripped.nutritionNote,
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
				recipe.ingredients.map(
					({ id, name, amount, unit, state }: RecipeIngredientLike) => ({
						id,
						name,
						amount,
						unit,
						state,
					}),
				),
				recipe.id,
			);
			for (const row of rows) {
				const ingredient = recipe.ingredients.find(
					(candidate: RecipeIngredientLike) =>
						candidate.id === row.ingredientId,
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
				(field: string) =>
					field !== "net_carbs_g" &&
					!estimate.publisherBaselineFields?.includes(field),
			)) {
				const total: number =
					rows.reduce((sum, row) => {
						const value = readNumericMacro(row.macros, key);
						assert.ok(Number.isFinite(value), `${recipe.id}/${key}`);
						return sum + ((value ?? 0) * row.grams) / 100;
					}, 0) / 4;
				assert.ok(
					isClose(total, recipe.nutrition[key], 1e-6),
					`${recipe.id}/${key}`,
				);
			}
			assert.equal(
				dietaryClass(recipe),
				displayNutrition(recipe).net_carbs_g <= 12.5 ? "keto" : "nonketo",
				recipe.id,
			);
		}

		for (const recipe of adapted.filter(
			(candidate) => candidate.sourceRecipe.resolvedUrl,
		)) {
			assert.ok(
				documentMarkdown(recipeDocument(recipe)).includes(
					recipe.sourceRecipe.resolvedUrl,
				),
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
		const squid = calamari.ingredients.find(
			(ingredient: RecipeIngredientLike) =>
				/squid|calamari/iu.test(ingredient.name),
		);
		const oil = calamari.ingredients.find((ingredient: RecipeIngredientLike) =>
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
			!lemonChicken.ingredients.some((ingredient: RecipeIngredientLike) =>
				/potato/iu.test(ingredient.name),
			),
		);
		const chicken = lemonChicken.ingredients.find(
			(ingredient: RecipeIngredientLike) => ingredient.id === "chicken_thigh",
		);
		const archivedChicken = archivedLemonChicken.ingredients.find(
			(ingredient) => ingredient.id === "chicken_thigh",
		);
		assert.ok(chicken);
		assert.ok(archivedChicken);
		assert.ok(
			isClose(ingredientGrams(chicken), ingredientGrams(archivedChicken)),
		);
		const potato = lemonChicken.familyOptions.find((side: FamilyOptionLike) =>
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
			isClose(
				lemonDoc.nutrition.net_carbs_g,
				recipeDocument(lemonChicken).nutrition.net_carbs_g,
			),
		);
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
				recipe.ingredients.some((ingredient: RecipeIngredientLike) =>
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
			const hot = recipe.ingredients.filter(
				(ingredient: RecipeIngredientLike) => heat.test(ingredient.name),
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
			for (const ingredient of recipe.ingredients.filter(
				(item: RecipeIngredientLike) => sweet.test(item.name),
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
			assert.equal(
				recipe.ingredients.some(
					(ingredient: RecipeIngredientLike) =>
						spray.test(ingredient.name) && ingredient.amount === null,
				),
				false,
				recipe.id,
			);

			interface FlowTreeNode {
				ingredientId?: string;
				children?: FlowTreeNode[];
			}
			const firstUse = new Set<string>();
			function visit(node: FlowTreeNode) {
				if (node.ingredientId) firstUse.add(node.ingredientId);
				if (node.children) {
					for (const child of node.children) {
						visit(child);
					}
				}
			}
			visit(recipe.flow.root);
			assert.deepEqual(
				recipe.ingredients.map(
					(ingredient: RecipeIngredientLike) => ingredient.id,
				),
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
			recipe.ingredients.filter((ingredient: RecipeIngredientLike) =>
				ingredient.alternatives?.some((choice) => spray.test(choice.name)),
			),
		);
		assert.equal(measuredSprays.length, 2);
		for (const ingredient of measuredSprays) {
			assert.equal(ingredient.amount, 1);
			assert.equal(ingredient.unit, "tbsp");
			const alternative = ingredient.alternatives.find(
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
			const ids: string[] = rows.map(
				(row: { ingredient: { ingredientId: string } }) =>
					row.ingredient.ingredientId,
			);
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
			const preparation = recipe.flow.root.children.at(0);
			assert.deepEqual(
				preparation.children.map(
					(child: { ingredientId: string }) => child.ingredientId,
				),
				[...totals],
				slug,
			);
			assert.match(preparation.action, /Before/u);
			assert.match(preparation.action, /no measured split/u);
			assert.ok(
				preparation.children.every(
					(child: { fraction: number }) => child.fraction === 1,
				),
				slug,
			);
			const totalIds: readonly string[] = totals;
			assert.ok(
				!recipe.flow.root.children.some((child: { ingredientId?: string }) =>
					totalIds.includes(child.ingredientId ?? ""),
				),
				slug,
			);
		}
		const sheetPan = findSource(
			"sheet-pan-garlic-butter-chicken-and-asparagus",
		);
		assert.ok(sheetPan);
		const butter = sheetPan.flow.root.children.find(
			(node: { action?: string }) =>
				node.action?.startsWith("Mix melted butter"),
		);
		assert.ok(butter);
		assert.ok(
			!butter.children.some(
				(node: { ingredientId?: string }) =>
					node.ingredientId === "ingredient-8",
			),
		);
		assert.ok(
			butter.children.some(
				(node: { ingredientId?: string }) =>
					node.ingredientId === "ingredient-8-pepper",
			),
		);
		const steak = findSource("garlic-butter-steak-and-green-beans");
		assert.ok(steak);
		assert.ok(
			steak.flow.root.children
				.at(0)
				.children.some(
					(node: { ingredientId?: string }) =>
						node.ingredientId === "ingredient-9",
				),
		);
		assert.ok(
			!steak.flow.root.children.some(
				(node: { ingredientId?: string }) =>
					node.ingredientId === "ingredient-9",
			),
		);

		const operationTools = (
			recipe: (typeof data.recipes)[number],
		): string[][] =>
			flowGrid(recipe).rows.flatMap(
				(row: { cells: { kind: string; equipment?: string[] }[] }) =>
					row.cells
						.filter((cell) => cell.kind === "operation")
						.map((cell) => cell.equipment ?? []),
			);
		for (const recipe of data.recipes) {
			assert.equal(validateOperationEquipment(recipe), true, recipe.id);
			for (const equipment of operationTools(recipe)) {
				assert.ok(equipment.length > 0, recipe.id);
			}
		}

		const salmon = data.recipes.find((recipe) => recipe.key === "salmon");
		assert.ok(salmon);
		const salmonCopy = structuredClone(salmon);
		assert.ok(
			operationTools(salmonCopy).some(
				(equipment) =>
					equipment.includes("Chopping board") &&
					equipment.includes("Air fryer"),
			),
		);
		const allAssigned = data.recipes.flatMap(operationTools).flat();
		assert.ok(allAssigned.includes("Large bowl"));
		assert.ok(allAssigned.includes("Small bowl"));

		interface ActionTreeNode {
			action?: string;
			children?: ActionTreeNode[];
		}
		const beforeEditTools = operationTools(salmonCopy);
		const rewriteActions = (node: ActionTreeNode) => {
			if (node.children) {
				node.action = "Follow this step carefully.";
				for (const child of node.children) {
					rewriteActions(child);
				}
			}
		};
		rewriteActions(salmonCopy.flow.root);
		assert.deepEqual(operationTools(salmonCopy), beforeEditTools);

		for (const equipment of [
			undefined,
			[],
			["Unknown tool"],
			["Pans", "Pans"],
		]) {
			const broken = structuredClone(salmon);
			broken.flow.root.equipment = equipment;
			assert.equal(validateFlow(broken), true);
			assert.throws(
				() => validateOperationEquipment(broken),
				/Invalid operation equipment/u,
			);
		}
	});

	it("validates the WebP responsive 4:3 image contract, alt/caption quality, and asset integrity for every canonical recipe", () => {
		const validRef = referenceImageRecipe();
		assert.equal(validateRecipeImage(validRef), true);

		const invalidMetadataCases: [
			(recipe: ReturnType<typeof referenceImageRecipe>) => void,
			RegExp,
		][] = [
			[
				(recipe) => {
					recipe.image = undefined;
				},
				/Missing recipe image/u,
			],
			[
				(recipe) => {
					recipe.image.styleVersion = undefined;
				},
				/styleVersion/u,
			],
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
		for (const [mutate, expectedMessage] of invalidMetadataCases) {
			const candidate = referenceImageRecipe();
			mutate(candidate);
			assert.throws(() => validateRecipeImage(candidate), expectedMessage);
		}

		const tempRoot = mkdtempSync(join(tmpdir(), "recipe-image-contract-"));
		try {
			const mediaDir = join(tempRoot, "recipes", "media");
			mkdirSync(mediaDir, { recursive: true });
			const src480 = resolve(PUBLIC_ROOT, validRef.image.cardSrc.slice(1));
			const src960 = resolve(PUBLIC_ROOT, validRef.image.src.slice(1));
			const src1440 = src960.replace("-960.webp", "-1440.webp");
			copyFileSync(src480, join(mediaDir, basename(src480)));
			copyFileSync(src960, join(mediaDir, basename(src960)));
			assert.throws(
				() => validateRecipeImage(validRef, { root: tempRoot }),
				/ENOENT/u,
			);
			copyFileSync(src1440, join(mediaDir, basename(src1440)));
			copyFileSync(src960, join(mediaDir, basename(src480)));
			assert.throws(
				() => validateRecipeImage(validRef, { root: tempRoot }),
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

		const cache = new Map();
		const failures: string[] = [];
		for (const recipe of data.recipes) {
			try {
				validateRecipeImage(recipe, { cache });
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
		const committed = await readFile(
			new URL("../../docs/recipe-units-audit.json", import.meta.url),
			"utf8",
		);
		assert.equal(
			committed === unitAudit(),
			true,
			"Stale recipe unit audit. Run node src/components/recipes/tools/audit-units.mjs --write.",
		);

		const audit = auditNutrition();
		assert.equal(audit.recipeCount, data.recipes.length);
		assert.equal(
			audit.ingredientCount,
			data.recipes.reduce((sum, recipe) => sum + recipe.ingredients.length, 0),
		);
		for (const entry of audit.entries) {
			assert.ok(entry.sourceUrls.length > 0, entry.recipeId);
			for (const portion of entry.servings) {
				assert.ok(portion.nutrition.fat_g >= 0, entry.recipeId);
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
				item.sourceRecipe.nutritionEstimate.publisherBaselineFields,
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
		assert.equal(
			energyAudit({
				kcal: 0,
				protein_g: 0,
				carbs_g: 8,
				fiber_g: 0,
				fat_g: 0,
				erythritol_g: 8,
			}).differenceKcal,
			0,
		);
	});
});
