import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, it } from "vitest";
import { browseResponse } from "../../api/recipe-browse.mjs";
import {
	activeFilters,
	type ChipContext,
	withoutFilter,
	withoutFilters,
} from "../../src/components/recipes/active-filters.ts";
import {
	DEFAULT_FILTERS,
	defaultAppliances,
	SERVING_CHOICES,
	starchOptions,
	starchTypes,
} from "../../src/components/recipes/constants.ts";
import {
	hasAppliances,
	matchesRecipe,
	nutrientFilters,
	smoothieIngredientChoices,
} from "../../src/components/recipes/nutrient-filters.ts";
import { recordedOmega3 } from "../../src/components/recipes/nutrition.ts";
import {
	type BrowsePage,
	browseFormValues,
	filterBrowseRecipes,
	paginateBrowseRecipes,
	parseBrowseParams,
} from "../../src/components/recipes/recipe-browse.ts";
import {
	buildBrowseLibrary,
	buildBrowseSearch,
} from "../../src/components/recipes/recipe-browse-library.server.ts";
import {
	browseLibraryPath,
	loadBrowseLibrary,
	parseBrowseLibrary,
} from "../../src/components/recipes/recipe-browse-library.ts";
import {
	browseLibraryState,
	browseSearchPath,
	loadBrowseSearch,
	parseBrowseSearch,
} from "../../src/components/recipes/recipe-browse-search.ts";
import {
	recipeCatalog,
	recipeCatalogItemList,
} from "../../src/components/recipes/recipe-catalog.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import {
	displayNutrition,
	ingredientAmount,
} from "../../src/components/recipes/recipe-logic.ts";
import { orderRecipeIds } from "../../src/components/recipes/recipe-order.ts";
import {
	buildRecipeSearchIndex,
	searchRecipes,
} from "../../src/components/recipes/recipe-search.ts";
import {
	availableAppliances,
	normalizeSelection,
	parseSavedSettings,
	validateSettings,
} from "../../src/components/recipes/recipe-settings.ts";
import { createBrowsePage } from "../../src/components/recipes/recipe-summary.ts";
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type { Recipe } from "../../src/components/recipes/types.ts";
import { parseReleaseId } from "../../src/lib/release-id.ts";
import {
	nextQuarantinedReleaseSha,
	withQuarantinedEnv,
} from "../support/quarantine.ts";

const { recipes } = loadRecipeLibrary();
const MEALS = recipes.filter((recipe) => recipe.type === "meal");
const SMOOTHIES = recipes.filter((recipe) => recipe.type === "smoothie");
const SMOOTHIE_INGREDIENTS = smoothieIngredientChoices(recipes);
const SETTINGS_CONTEXT = { recipes, ingredients: SMOOTHIE_INGREDIENTS };

const sortStrings = (values: string[]) =>
	[...values].sort((first, second) =>
		first < second ? -1 : first > second ? 1 : 0,
	);

const nextRelease = () => parseReleaseId(nextQuarantinedReleaseSha());

describe("recipe filters, settings, search, catalog, and browse logic", () => {
	it("computes nutrition, omega-3 (0.5 g boundary), protein, starch, vegetarian, dump-and-go, and appliance filters from recipe invariants", () => {
		for (const servings of SERVING_CHOICES) {
			for (const immune of [false, true]) {
				for (const iron of [false, true]) {
					const matched = recipes.filter((recipe) => {
						const flags = nutrientFilters(recipe, servings);
						return (!immune || flags.immune) && (!iron || flags.iron);
					});
					assert.ok(matched.length > 0);
					assert.ok(!(immune || iron) || matched.length < recipes.length);
				}
			}
		}

		const cod = recipes.find((recipe) => recipe.key === "cod");
		assert.ok(cod);
		assert.deepEqual(nutrientFilters(cod, 4), {
			immune: false,
			iron: false,
			omega: true,
		});
		const { calculation: _codCalculation, ...unmeasuredCod } = cod;
		assert.deepEqual(nutrientFilters(unmeasuredCod, 4), {
			immune: false,
			iron: false,
			omega: false,
		});

		const expectedOmegaIds = recipes
			.filter((recipe) => recordedOmega3(recipe, 4, ingredientAmount) >= 0.5)
			.map((recipe) => recipe.id);
		assert.ok(expectedOmegaIds.length > 0);
		assert.deepEqual(
			recipes
				.filter((recipe) => matchesRecipe(recipe, 4, { omega: true }))
				.map((recipe) => recipe.id),
			expectedOmegaIds,
		);
		for (const servings of SERVING_CHOICES.filter((choice) => choice !== 4)) {
			assert.deepEqual(
				recipes
					.filter((recipe) => matchesRecipe(recipe, servings, { omega: true }))
					.map((recipe) => recipe.id),
				recipes
					.filter(
						(recipe) =>
							recordedOmega3(recipe, servings, ingredientAmount) >= 0.5,
					)
					.map((recipe) => recipe.id),
			);
		}

		// USDA 172336 records 9.137 g ALA per 100 g canola oil; 28 g in 4 servings exceeds 0.5 g.
		const pork = recipes.find(
			(recipe) =>
				recipe.id === "source-easy-cajun-pork-chops-with-lemon-garlic-zucchini",
		);
		assert.ok(pork);
		const canola = pork.calculation.rows.find(
			(row: { ingredientId: string }) => row.ingredientId === "ingredient-4",
		);
		assert.ok(canola);
		assert.equal(canola.fdcId, 172336);
		assert.equal(canola.grams, 28);
		assert.equal(canola.omega3RecordedGramsPer100g, 9.137);
		assert.ok((28 * 9.137) / 400 >= 0.5);

		const hempSmoothie = recipes.find(
			(recipe) => recipe.id === "strawberry-hemp-smoothie",
		);
		assert.ok(hempSmoothie);
		const recorded = recordedOmega3(hempSmoothie, 4, ingredientAmount);
		assert.ok(hempSmoothie.estimatedYieldMl);
		const boundaryYield = (hempSmoothie.estimatedYieldMl * recorded) / 0.5;
		const boundary = { ...hempSmoothie, estimatedYieldMl: boundaryYield };
		assert.ok(
			Math.abs(recordedOmega3(boundary, 4, ingredientAmount) - 0.5) < 1e-12,
		);
		assert.equal(nutrientFilters(boundary, 4).omega, true);
		assert.equal(
			nutrientFilters(
				{ ...boundary, estimatedYieldMl: boundaryYield * 1.001 },
				4,
			).omega,
			false,
		);
		const { calculation: _boundaryCalculation, ...unobserved } = boundary;
		assert.equal(
			nutrientFilters({ ...unobserved, id: "unobserved-omega-fixture" }, 4)
				.omega,
			false,
		);

		for (const recipe of recipes) {
			assert.ok(Array.isArray(recipe.starches), recipe.id);
			assert.ok(recipe.starches.length > 0, recipe.id);
			assert.equal(new Set(recipe.starches).size, recipe.starches.length);
			for (const starch of recipe.starches) {
				assert.ok(
					typeof starch === "string" &&
						starch !== "all" &&
						Object.hasOwn(starchTypes, starch),
					`${recipe.id}: unknown starch ${starch}`,
				);
			}
		}

		for (const protein of new Set(
			recipes.map((recipe) => recipe.proteinType),
		)) {
			assert.deepEqual(
				recipes
					.filter((recipe) => matchesRecipe(recipe, 4, { protein: [protein] }))
					.map((recipe) => recipe.id),
				recipes
					.filter((recipe) => recipe.proteinType === protein)
					.map((recipe) => recipe.id),
			);
		}
		for (const starch of new Set(
			recipes.flatMap((recipe) => recipe.starches),
		)) {
			assert.deepEqual(
				recipes
					.filter((recipe) => matchesRecipe(recipe, 4, { starch: [starch] }))
					.map((recipe) => recipe.id),
				recipes
					.filter((recipe) => recipe.starches.includes(starch))
					.map((recipe) => recipe.id),
			);
		}

		// OR within a filter and AND across filters.
		assert.deepEqual(
			recipes
				.filter((recipe) =>
					matchesRecipe(recipe, 4, {
						protein: ["fish", "chicken"],
						starch: ["rice"],
					}),
				)
				.map((recipe) => recipe.id),
			recipes
				.filter(
					(recipe) =>
						(recipe.proteinType === "fish" ||
							recipe.proteinType === "chicken") &&
						recipe.starches.includes("rice"),
				)
				.map((recipe) => recipe.id),
		);
		assert.equal(
			recipes.filter((recipe) =>
				matchesRecipe(recipe, 4, { protein: [], starch: [] }),
			).length,
			recipes.length,
		);
		assert.deepEqual(
			normalizeSelection(["rice", "rice", "invalid", "all"], starchOptions),
			["rice"],
		);
		assert.deepEqual(normalizeSelection("rice", starchOptions), []);

		// Vegetarian & dump-and-go invariants.
		const vegetarianMeals = MEALS.filter((recipe) =>
			matchesRecipe(recipe, 4, { vegetarian: true }),
		);
		assert.deepEqual(
			vegetarianMeals.map((recipe) => recipe.id),
			MEALS.filter((recipe) => recipe.vegetarian === true).map(
				(recipe) => recipe.id,
			),
		);
		const [vegetarianMeal] = vegetarianMeals;
		assert.ok(vegetarianMeal);
		assert.equal(
			matchesRecipe(vegetarianMeal, 4, {
				vegetarian: true,
				protein: ["chicken"],
			}),
			false,
		);

		const dumpAndGoRecipes = recipes.filter((recipe) =>
			matchesRecipe(recipe, 4, { dumpAndGo: true }),
		);
		assert.deepEqual(
			dumpAndGoRecipes.map((recipe) => recipe.id),
			recipes
				.filter((recipe) => recipe.dumpAndGo === true)
				.map((recipe) => recipe.id),
		);
		const [dumpAndGoRecipe] = dumpAndGoRecipes;
		assert.ok(dumpAndGoRecipe);
		assert.equal(
			matchesRecipe(dumpAndGoRecipe, 4, {
				dumpAndGo: true,
				protein: ["fish"],
			}),
			false,
		);

		// Appliance inventory & smoothie ingredients.
		const fry = recipes.find((recipe) => recipe.id === "greek-turkey-patties");
		const pan = recipes.find(
			(recipe) => recipe.id === "pan-fried-greek-turkey-patties",
		);
		assert.ok(fry);
		assert.ok(pan);
		assert.equal(
			hasAppliances(fry, { ...defaultAppliances, "Two air fryers": 1 }),
			false,
		);
		assert.equal(hasAppliances(fry, defaultAppliances), true);
		assert.equal(hasAppliances(pan, defaultAppliances), true);
		assert.equal(hasAppliances(pan, { ...defaultAppliances, Oven: 0 }), true);
		assert.equal(
			hasAppliances(pan, { ...defaultAppliances, Stovetop: 0 }),
			false,
		);
		assert.equal(availableAppliances({ "Instant Pot": 8 })["Instant Pot"], 2);
		assert.equal(availableAppliances({ Oven: 0 }).Oven, 0);
		assert.deepEqual(availableAppliances(null), defaultAppliances);
		assert.ok(SMOOTHIES.length > 0);
		assert.ok(
			SMOOTHIES.every((recipe) => recipe.appliancesNeeded.includes("Blender")),
		);
		assert.equal("water" in SMOOTHIE_INGREDIENTS, false);
		assert.equal("yogurt" in SMOOTHIE_INGREDIENTS, false);
		const { hemp, spinach } = SMOOTHIE_INGREDIENTS;
		assert.equal(hemp, "Hulled hemp hearts");
		assert.equal(spinach, "Raw spinach");
		assert.deepEqual(
			SMOOTHIES.filter((recipe) =>
				matchesRecipe(recipe, 4, { ingredients: ["hemp", "spinach"] }),
			).map((recipe) => recipe.id),
			SMOOTHIES.filter((recipe) =>
				recipe.ingredients.some(
					(item: { id: string }) => item.id === "hemp" || item.id === "spinach",
				),
			).map((recipe) => recipe.id),
		);
		assert.equal(
			SMOOTHIES.filter((recipe) =>
				matchesRecipe(recipe, 4, { ingredients: [] }),
			).length,
			SMOOTHIES.length,
		);

		// Every recipe is keto, so retired dietary filters cannot narrow a browse.
		for (const recipe of recipes) {
			const netCarbs = displayNutrition(recipe).net_carbs_g;
			assert.ok(netCarbs !== null && netCarbs <= 12.5, recipe.id);
		}
		for (const retiredQuery of [
			"carb=keto",
			"carb=nonketo",
			"mealKetoOnly=1",
			"smoothieKetoOnly=1",
			"mealStyle=nonketo",
		]) {
			assert.deepEqual(
				parseBrowseParams(new URLSearchParams(retiredQuery), recipes),
				parseBrowseParams(new URLSearchParams(), recipes),
				retiredQuery,
			);
		}
	});

	it("validates settings, restores valid saved settings, drops retired keys, and manages active-filter chips", () => {
		assert.deepEqual(
			validateSettings({ servings: 5, familyDiners: -1, units: "cups" }),
			{ servings: 4, familyDiners: 0, units: "us" },
		);
		assert.deepEqual(
			validateSettings({ servings: 6, familyDiners: 20, units: "metric" }),
			{ servings: 6, familyDiners: 6, units: "metric" },
		);

		const saved = {
			servings: 8,
			familyDiners: 2,
			units: "metric",
			filters: {
				proteinChoice: ["fish", "turkey"],
				starchChoice: ["bread"],
				ingredientChoice: ["hemp"],
				vegetarianOnly: true,
				immuneSupport: true,
				ironRich: true,
				omega3: true,
				dumpAndGo: true,
			},
			appliancesOnHand: { ...defaultAppliances, Oven: 0, "Two air fryers": 1 },
			familyChoice: { "shawarma-chicken-bowls": "pita_one" },
		};
		assert.deepEqual(
			parseSavedSettings(JSON.parse(JSON.stringify(saved)), SETTINGS_CONTEXT),
			saved,
		);
		assert.equal(
			parseSavedSettings(
				{ ...saved, familyDiners: undefined },
				SETTINGS_CONTEXT,
			).familyDiners,
			8,
		);
		assert.equal(
			parseSavedSettings({ ...saved, familyDiners: 0 }, SETTINGS_CONTEXT)
				.familyDiners,
			0,
		);
		assert.equal(
			parseSavedSettings({ ...saved, familyDiners: 99 }, SETTINGS_CONTEXT)
				.familyDiners,
			8,
		);

		const defaults = {
			servings: 4,
			familyDiners: 0,
			units: "us",
			filters: DEFAULT_FILTERS,
			appliancesOnHand: defaultAppliances,
			familyChoice: {},
		};
		for (const malformed of [null, "settings", [], 7]) {
			assert.deepEqual(
				parseSavedSettings(malformed, SETTINGS_CONTEXT),
				defaults,
			);
		}
		assert.deepEqual(
			parseSavedSettings(
				{
					servings: "lots",
					filters: {
						proteinChoice: "fish",
						starchChoice: { rice: true },
						ingredientChoice: ["hemp", "gravel"],
						mealKetoOnly: ["keto"],
						vegetarianOnly: "true",
						smoothieKetoOnly: "yes",
						ironRich: 1,
						dumpAndGo: "true",
						mealStyle: "nonketo",
					},
					appliancesOnHand: null,
					familyChoice: "pita",
				},
				SETTINGS_CONTEXT,
			),
			{
				...defaults,
				filters: { ...DEFAULT_FILTERS, ingredientChoice: ["hemp"] },
			},
		);
		const retiredDropped = parseSavedSettings(
			{ filters: { mealKetoOnly: true, smoothieKetoOnly: true } },
			SETTINGS_CONTEXT,
		);
		assert.equal(Object.hasOwn(retiredDropped.filters, "mealKetoOnly"), false);
		assert.equal(
			Object.hasOwn(retiredDropped.filters, "smoothieKetoOnly"),
			false,
		);
		assert.deepEqual(
			parseSavedSettings(
				{
					filters: "keto",
					familyChoice: {
						"shawarma-chicken-bowls": "naan",
						"greek-turkey-patties": "bun_one",
						"no-such-recipe": "bun_one",
					},
				},
				SETTINGS_CONTEXT,
			).familyChoice,
			{ "greek-turkey-patties": "bun_one" },
		);

		const chipFilters = {
			...DEFAULT_FILTERS,
			proteinChoice: ["chicken", "fish"],
			starchChoice: ["rice"],
			ingredientChoice: ["spinach"],
			vegetarianOnly: true,
			dumpAndGo: true,
			immuneSupport: true,
			ironRich: true,
			omega3: true,
		};
		const mealChips: ChipContext = {
			collection: "meal",
			hasIron: true,
			ingredientLabels: {},
		};
		const smoothieChips: ChipContext = {
			collection: "smoothie",
			hasIron: false,
			ingredientLabels: { spinach: "Baby spinach" },
		};
		assert.deepEqual(activeFilters(chipFilters, "  garlic ", mealChips), [
			{ key: "proteinChoice", value: "chicken", label: "Chicken" },
			{ key: "proteinChoice", value: "fish", label: "Fish" },
			{ key: "starchChoice", value: "rice", label: "Rice" },
			{ key: "vegetarianOnly", label: "Vegetarian" },
			{ key: "dumpAndGo", label: "Dump and go" },
			{ key: "immuneSupport", label: "Immune support" },
			{ key: "ironRich", label: "Iron-rich" },
			{ key: "omega3", label: "High in Omega-3s" },
			{ key: "query", label: "“garlic”" },
		]);
		assert.deepEqual(activeFilters(DEFAULT_FILTERS, "   ", mealChips), []);
		assert.deepEqual(activeFilters(chipFilters, "", smoothieChips), [
			{ key: "ingredientChoice", value: "spinach", label: "Baby spinach" },
			{ key: "immuneSupport", label: "Immune support" },
			{ key: "omega3", label: "High in Omega-3s" },
		]);
		assert.deepEqual(
			withoutFilter(chipFilters, { key: "proteinChoice", value: "chicken" })
				.proteinChoice,
			["fish"],
		);
		assert.equal(
			withoutFilter(chipFilters, { key: "vegetarianOnly" }).vegetarianOnly,
			false,
		);
		assert.equal(withoutFilter(chipFilters, { key: "query" }), chipFilters);
		assert.deepEqual(chipFilters.proteinChoice, ["chicken", "fish"]);
		assert.deepEqual(
			withoutFilters(
				chipFilters,
				activeFilters(chipFilters, "garlic", smoothieChips),
			),
			{
				...chipFilters,
				ingredientChoice: [],
				immuneSupport: false,
				omega3: false,
			},
		);
		assert.deepEqual(
			withoutFilters(chipFilters, activeFilters(chipFilters, "", mealChips)),
			{ ...DEFAULT_FILTERS, ingredientChoice: ["spinach"] },
		);
	});

	it("validateSettings rejects boolean familyDiners instead of coercing true to 1", () => {
		assert.equal(validateSettings({ familyDiners: true }).familyDiners, 0);
	});

	it("ranks MiniSearch queries with accents, prefixes, typos, and shared-table text, and orders catalog and seeded shuffles deterministically", () => {
		const searchIndex = buildRecipeSearchIndex(recipes, 4);
		const search = (query: string) =>
			searchRecipes(recipes, searchIndex, query);
		const ids = (query: string) => search(query).map((recipe) => recipe.id);

		assert.ok(
			ids("jalapeno").includes(
				"source-jalapen-o-popper-stuffed-chicken-breast",
			),
		);
		assert.ok(
			ids("jalapeño").includes(
				"source-jalapen-o-popper-stuffed-chicken-breast",
			),
		);
		assert.ok(ids("aspar").includes("lemon-salmon-and-asparagus"));
		assert.ok(
			search("chikcen").some((recipe) =>
				recipe.title.toLowerCase().includes("chicken"),
			),
		);
		assert.ok(ids("hemp asparagus").includes("lemon-salmon-and-asparagus"));
		assert.ok(ids("air fryer").includes("lemon-salmon-and-asparagus"));
		assert.ok(ids("pressure cooker").includes("salsa-verde-shredded-chicken"));
		assert.ok(ids("skin down").includes("lemon-salmon-and-asparagus"));
		assert.ok(ids("pita").includes("shawarma-chicken-bowls"));
		assert.ok(ids("omega").includes("lemon-salmon-and-asparagus"));
		const firstRecipe = recipes[0];
		assert.ok(firstRecipe);
		const sharedTableRecipe = {
			...firstRecipe,
			sharedTable: "Offer pumpernickel separately.",
		};
		assert.equal(
			searchRecipes(
				[sharedTableRecipe],
				buildRecipeSearchIndex([sharedTableRecipe], 4),
				"pumpernickel",
			)[0]?.id,
			sharedTableRecipe.id,
		);
		assert.equal(
			search("lemon salmon asparagus")[0]?.id,
			"lemon-salmon-and-asparagus",
		);
		assert.equal(search("   "), recipes);
		assert.deepEqual(search("zzzznotaningredient"), []);
		assert.deepEqual(search("salmon zzzznotaningredient"), []);
		assert.deepEqual(search("https://fdc.nal.usda.gov"), []);
		assert.deepEqual(search("!!!"), []);

		// Deterministic seeded ordering.
		const sampleIds = ["salmon", "chicken", "smoothie", "salad"];
		const originalIds = [...sampleIds];
		const orderedIds = orderRecipeIds(sampleIds, "shared-seed");
		assert.deepEqual(orderedIds, ["smoothie", "chicken", "salad", "salmon"]);
		assert.deepEqual(
			orderedIds,
			orderRecipeIds([...sampleIds].reverse(), "shared-seed"),
		);
		assert.deepEqual(sortStrings(orderedIds), sortStrings(sampleIds));
		assert.deepEqual(sampleIds, originalIds);
		assert.deepEqual(orderRecipeIds([], "shared-seed"), []);
		assert.deepEqual(orderRecipeIds(["salmon"], "shared-seed"), ["salmon"]);

		// Static catalog, timeLabel edge case, and ItemList JSON-LD.
		const groups = recipeCatalog(recipes);
		assert.deepEqual(
			groups.map(({ type }) => type),
			["meal", "smoothie"],
		);
		const entries = groups.flatMap(({ recipes: groupRecipes }) => groupRecipes);
		assert.equal(entries.length, recipes.length);
		assert.equal(new Set(entries.map(({ id }) => id)).size, recipes.length);
		assert.deepEqual(
			sortStrings(entries.map(({ id }) => id)),
			sortStrings(recipes.map(({ id }) => id)),
		);
		for (const retiredRecipe of retired) {
			assert.equal(
				entries.some(({ id }) => id === retiredRecipe.id),
				false,
			);
		}
		for (const group of groups) {
			assert.deepEqual(
				group.recipes.map(({ id }) => id),
				recipes.filter(({ type }) => type === group.type).map(({ id }) => id),
			);
		}
		const sourceSample = recipes.find(({ sourceRecipe }) => sourceRecipe);
		const householdSample = recipes.find(({ sourceRecipe }) => !sourceRecipe);
		assert.ok(sourceSample);
		assert.ok(householdSample);
		const [catalogMeals] = recipeCatalog([
			{ ...sourceSample, activeMinutes: null },
			{ ...householdSample, activeMinutes: 15 },
		]);
		assert.ok(catalogMeals);
		assert.equal(catalogMeals.recipes[0]?.timeLabel, "Prep time");
		assert.equal(catalogMeals.recipes[0]?.time, "Not provided");
		assert.equal(catalogMeals.recipes[1]?.timeLabel, "Active time");
		assert.equal(catalogMeals.recipes[1]?.time, "15 min");
		assert.match(catalogMeals.recipes[1]?.netCarbs ?? "", /^\d+ g$/u);

		const itemList = recipeCatalogItemList(
			groups,
			new URL("https://www.jsolly.com"),
		);
		assert.equal(itemList["@type"], "ItemList");
		assert.equal(
			itemList["@id"],
			"https://www.jsolly.com/recipes/all/#recipes",
		);
		assert.deepEqual(
			itemList.itemListElement,
			entries.map(({ href }, index) => ({
				"@type": "ListItem",
				position: index + 1,
				url: `https://www.jsolly.com${href}`,
			})),
		);
	});

	it("parses browse params, matches hydrated filters, roundtrips form values, and paginates six cards per page in seeded order", () => {
		const parse = (query: string) =>
			parseBrowseParams(new URLSearchParams(query), recipes);

		const defaults = parse("");
		assert.equal(defaults.settings.servings, 4);
		assert.equal(defaults.settings.units, "us");
		assert.deepEqual(defaults.settings.appliancesOnHand, defaultAppliances);

		const malformed = parse(
			`servings=99&units=invalid&mealStyle=other&proteinChoice=fish&proteinChoice=fish&proteinChoice=bogus&appliance.Instant+Pot=999&omega3=true&seed=%3Cscript%3E&q=${"a".repeat(500)}`,
		);
		assert.equal(malformed.settings.servings, 4);
		assert.equal(malformed.settings.units, "us");
		assert.deepEqual(malformed.settings.filters.proteinChoice, ["fish"]);
		assert.equal(malformed.settings.filters.omega3, false);
		assert.equal(malformed.settings.appliancesOnHand["Instant Pot"], 1);
		assert.equal(malformed.query.length, 200);
		assert.equal(malformed.seed, "");

		const filterQueries = [
			"proteinChoice=fish&proteinChoice=chicken",
			"starchChoice=rice",
			"vegetarianOnly=1",
			"mealKetoOnly=1",
			["mealKetoOnly=1", "vegetarianOnly=1"].join("&"),
			"dumpAndGo=1",
			"immuneSupport=1",
			"ironRich=1",
			"omega3=1",
			["appliance.Two", "air", "fryers=1"].join("+"),
			"appliance.Oven=0",
			["servings=2", "ironRich=1"].join("&"),
		];
		for (const query of filterQueries) {
			const state = parse(query);
			const { filters, servings, appliancesOnHand } = state.settings;
			const expected = MEALS.filter((recipe) =>
				matchesRecipe(recipe, servings, {
					protein: filters.proteinChoice,
					starch: filters.starchChoice,
					vegetarian: filters.vegetarianOnly,
					dumpAndGo: filters.dumpAndGo,
					immune: filters.immuneSupport,
					iron: filters.ironRich,
					omega: filters.omega3,
					appliances: appliancesOnHand,
				}),
			);
			assert.deepEqual(
				filterBrowseRecipes(recipes, "meal", state),
				expected,
				query,
			);
		}

		const smoothieChoices = Object.keys(SMOOTHIE_INGREDIENTS).slice(0, 2);
		const smoothieState = parse(
			`ingredientChoice=${smoothieChoices[0]}&ingredientChoice=${smoothieChoices[1]}&smoothieKetoOnly=1&proteinChoice=fish`,
		);
		assert.deepEqual(
			filterBrowseRecipes(recipes, "smoothie", smoothieState),
			SMOOTHIES.filter((recipe) =>
				matchesRecipe(recipe, 4, { ingredients: smoothieChoices }),
			),
		);

		const seededSearch = parse("q=salmon&seed=sample-123");
		const firstRun = filterBrowseRecipes(recipes, "meal", seededSearch);
		assert.ok(firstRun.length > 0 && firstRun.length < recipes.length);
		assert.deepEqual(
			firstRun,
			filterBrowseRecipes(recipes, "meal", seededSearch),
		);
		assert.deepEqual(
			sortStrings(firstRun.map((recipe: { id: string }) => recipe.id)),
			sortStrings(
				filterBrowseRecipes(recipes, "meal", { ...seededSearch, seed: "" }).map(
					(recipe: { id: string }) => recipe.id,
				),
			),
		);
		assert.equal(
			filterBrowseRecipes(recipes, "meal", parse("q=zzzzzzzzzzzzzzzz")).length,
			0,
		);

		const roundtripParams = new URLSearchParams({
			mealKetoOnly: "1",
			vegetarianOnly: "1",
			servings: "8",
			units: "grams",
			proteinChoice: "fish",
			omega3: "1",
			"appliance.Oven": "0",
			q: "salmon",
			seed: "abc",
		});
		const roundtripState = parseBrowseParams(roundtripParams, recipes);
		const emitted = new URLSearchParams();
		for (const [name, values] of Object.entries(
			browseFormValues(roundtripState),
		)) {
			for (const value of values) emitted.append(name, value);
		}
		assert.deepEqual(parseBrowseParams(emitted, recipes), roundtripState);
		assert.equal(emitted.get("appliance.Oven"), "0");
		assert.equal(emitted.get("browse"), "1");
		assert.equal(emitted.has("mealKetoOnly"), false);
		assert.equal(emitted.has("smoothieKetoOnly"), false);

		for (const badPage of ["0", "-1", "1.5", "NaN", "99999999999"]) {
			assert.equal(parse(`page=${badPage}`).page, 1);
		}
		const pageState = parse("seed=page-test");
		const expectedPaged: string[] = filterBrowseRecipes(
			recipes,
			"meal",
			pageState,
		).map((recipe: { id: string }) => recipe.id);
		const visited: string[] = [];
		let page: number | null = 1;
		while (page !== null) {
			const result: BrowsePage<Recipe> = paginateBrowseRecipes(
				recipes,
				"meal",
				{
					...pageState,
					page,
				},
			);
			assert.ok(result.recipes.length <= 6);
			assert.equal(result.total, expectedPaged.length);
			visited.push(
				...result.recipes.map((recipe: { id: string }) => recipe.id),
			);
			page = result.nextPage;
		}
		assert.deepEqual(visited, expectedPaged);
		assert.equal(new Set(visited).size, expectedPaged.length);

		const clampedLast = paginateBrowseRecipes(recipes, "meal", {
			...pageState,
			page: 9999,
		});
		assert.equal(clampedLast.page, Math.ceil(expectedPaged.length / 6));
		assert.equal(clampedLast.nextPage, null);

		const emptyParams = new URLSearchParams({
			q: "zzzznomatch",
			page: "999",
		});
		const emptyPage = paginateBrowseRecipes(
			recipes,
			"meal",
			parseBrowseParams(emptyParams, recipes),
		);
		assert.equal(emptyPage.page, 1);
		assert.equal(emptyPage.nextPage, null);
		assert.equal(emptyPage.total, 0);

		const globalOrderState = parse("seed=stable-global-order");
		const orderedAll: string[] = filterBrowseRecipes(
			recipes,
			"meal",
			globalOrderState,
		).map((recipe: { id: string }) => recipe.id);
		const narrowed: string[] = filterBrowseRecipes(recipes, "meal", {
			...globalOrderState,
			query: "chicken",
		}).map((recipe: { id: string }) => recipe.id);
		const narrowedSet = new Set(narrowed);
		assert.ok(narrowed.length > 1 && narrowed.length < orderedAll.length);
		assert.deepEqual(
			narrowed,
			orderedAll.filter((id) => narrowedSet.has(id)),
		);
		assert.deepEqual(
			filterBrowseRecipes(recipes, "meal", {
				...globalOrderState,
				query: "",
			}).map((recipe: { id: string }) => recipe.id),
			orderedAll,
		);
	});
});

describe("summary library, search artifact, bundle budget, and native browse API", () => {
	const release = nextRelease();
	let library: ReturnType<typeof parseBrowseLibrary>;
	let searchArtifact: ReturnType<typeof buildBrowseSearch>;
	let directory = "";
	let root = "";
	let fragmentRoot = "";

	const cardHtml = (recipe: { id: string }) =>
		`<article class="recipe-card"><a data-recipe-id="${recipe.id}" href="/recipes/${recipe.id}/">${recipe.id}</a></article>`;

	const browseRequest = (query = "", options: RequestInit = {}) =>
		new Request(
			`https://example.test/api/recipe-browse/?path=/recipes/meals/&${query}`,
			{ headers: { accept: "text/html" }, ...options },
		);

	beforeAll(async () => {
		searchArtifact = buildBrowseSearch(recipes, release);
		library = parseBrowseLibrary(
			JSON.parse(JSON.stringify(buildBrowseLibrary(recipes, release))),
			release,
		);

		directory = await mkdtemp(join(tmpdir(), "recipe-browse-"));
		root = join(directory, "recipes");
		fragmentRoot = join(directory, "fragments");
		await mkdir(join(root, "meals"), { recursive: true });
		await mkdir(join(root, "data/summaries"), { recursive: true });
		await mkdir(join(root, "data/search"), { recursive: true });
		await mkdir(fragmentRoot, { recursive: true });
		await writeFile(
			join(directory, browseLibraryPath(release)),
			JSON.stringify(buildBrowseLibrary(recipes, release)),
		);
		await writeFile(
			join(directory, browseSearchPath(release)),
			JSON.stringify(searchArtifact),
		);
		await writeFile(
			join(directory, "release.json"),
			JSON.stringify({ sha: release }),
		);
		await writeFile(
			join(fragmentRoot, "meal.json"),
			JSON.stringify({
				release,
				cards: {
					4: Object.fromEntries(
						MEALS.map((recipe) => [recipe.id, cardHtml(recipe)]),
					),
				},
			}),
		);
		await writeFile(
			join(root, "meals/index.html"),
			`<html><head><meta name="robots" content="index, follow"></head><body><astro-island><section class="meal-library"><div class="library-controls"><nav class="collection-options"></nav></div><noscript><form id="recipe-browse-form" action="/recipes/meals/"><input name="q"><input name="seed"></form></noscript><div id="meal-results"><div class="recipe-grid">${MEALS.slice(0, 6).map(cardHtml).join("")}</div><p class="no-results"></p></div></section></astro-island></body></html>`,
		);
	});

	afterAll(async () => {
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("keeps static summary artifacts equivalent to full recipes, within 30 KB gzip, and absent from the API bundle", async () => {
		const queries = [
			"",
			"q=chicken",
			"q=vitamin",
			"q=oven",
			"proteinChoice=fish",
			"starchChoice=rice",
			"vegetarianOnly=1",
			"dumpAndGo=1",
			"immuneSupport=1",
			"ironRich=1",
			"omega3=1",
			"ingredientChoice=spinach",
			"appliance.Oven=0",
			["q=chicken", "seed=sample"].join("&"),
			"page=3",
		];
		const search = parseBrowseSearch(
			JSON.parse(JSON.stringify(searchArtifact)),
			release,
		);
		for (const collection of ["meal", "smoothie"] as const) {
			for (const servings of SERVING_CHOICES) {
				for (const query of queries) {
					const state = parseBrowseParams(
						new URLSearchParams(`${query}&servings=${servings}`),
						recipes,
					);
					const projected = browseLibraryState(search, state);
					assert.deepEqual(
						filterBrowseRecipes(library.recipes, collection, projected).map(
							({ id }: { id: string }) => id,
						),
						filterBrowseRecipes(recipes, collection, state).map(
							({ id }: { id: string }) => id,
						),
						`${collection}/${servings}/${query}`,
					);
					assert.deepEqual(
						createBrowsePage(library.recipes, collection, projected, release),
						createBrowsePage(recipes, collection, state, release),
						`${collection}/${servings}/${query}`,
					);
				}
			}
		}

		assert.ok(gzipSync(JSON.stringify(library)).length <= 30_000);
		assert.equal(library.recipes.length, recipes.length);
		for (const recipe of library.recipes) {
			for (const field of [
				"calculation",
				"flow",
				"steps",
				"nutrition",
				"summary",
				"sharedTable",
			]) {
				assert.equal(Object.hasOwn(recipe, field), false, field);
			}
			assert.ok(
				recipe.ingredients.every(
					(ingredient: Record<string, unknown>) =>
						sortStrings(Object.keys(ingredient)).join() === "id,name",
				),
			);
		}
		assert.equal(Object.hasOwn(library, "indexes"), false);

		const bundle = await build({
			entryPoints: ["api/recipe-browse.mjs"],
			bundle: true,
			platform: "node",
			write: false,
			metafile: true,
			logLevel: "silent",
		});
		assert.ok(
			Object.keys(bundle.metafile.inputs).every(
				(inputPath) =>
					!/(?:^|\/)(?:recipes|nutrition-data|ingredient-weights)\.json$/u.test(
						inputPath,
					),
			),
		);
	});

	it("deduplicates release downloads, retries failed fetches, and rejects mismatched or malformed library artifacts", async () => {
		const sharedRelease = nextRelease();
		let fetchCount = 0;
		const libraryUrl = `${browseLibraryPath(sharedRelease)}?dpl=dpl_summaryTest`;
		const libraryFetcher = (input: string | URL | Request) => {
			fetchCount += 1;
			assert.equal(String(input), libraryUrl);
			return Promise.resolve(
				Response.json({ ...library, release: sharedRelease }),
			);
		};
		const [firstLib, secondLib] = await Promise.all([
			loadBrowseLibrary(sharedRelease, {
				fetcher: libraryFetcher,
				url: libraryUrl,
			}),
			loadBrowseLibrary(sharedRelease, {
				fetcher: libraryFetcher,
				url: libraryUrl,
			}),
		]);
		assert.equal(firstLib, secondLib);
		assert.equal(fetchCount, 1);

		const searchUrl = `${browseSearchPath(sharedRelease)}?dpl=dpl_summaryTest`;
		const searchFetcher = (input: string | URL | Request) => {
			assert.equal(String(input), searchUrl);
			fetchCount += 1;
			return Promise.resolve(
				Response.json({ ...searchArtifact, release: sharedRelease }),
			);
		};
		const [firstSearch, secondSearch] = await Promise.all([
			loadBrowseSearch(sharedRelease, {
				fetcher: searchFetcher,
				url: searchUrl,
			}),
			loadBrowseSearch(sharedRelease, {
				fetcher: searchFetcher,
				url: searchUrl,
			}),
		]);
		assert.equal(firstSearch, secondSearch);
		assert.equal(fetchCount, 2);

		const retryRelease = nextRelease();
		await assert.rejects(
			loadBrowseLibrary(retryRelease, {
				fetcher: () =>
					Promise.resolve(new Response("unavailable", { status: 503 })),
			}),
			/could not be loaded/u,
		);
		const restored = await loadBrowseLibrary(retryRelease, {
			fetcher: () =>
				Promise.resolve(Response.json({ ...library, release: retryRelease })),
		});
		assert.equal(restored.release, retryRelease);

		const otherRelease = nextRelease();
		assert.throws(
			() => parseBrowseLibrary(library, otherRelease),
			/newer recipe library/u,
		);
		assert.throws(
			() =>
				parseBrowseLibrary(
					{ ...library, recipes: [library.recipes[0], library.recipes[0]] },
					release,
				),
			/incomplete/u,
		);
		assert.throws(
			() =>
				parseBrowseSearch(
					{ ...buildBrowseSearch(recipes, release), searchIndexes: {} },
					release,
				),
			/incomplete/u,
		);
		await assert.rejects(
			loadBrowseLibrary(nextRelease(), {
				fetcher: () =>
					Promise.resolve(new Response("missing", { status: 404 })),
			}),
			(error: unknown) =>
				error instanceof Error &&
				"code" in error &&
				error.code === "RECIPE_RELEASE_MISMATCH",
		);
		await assert.rejects(
			loadBrowseSearch(nextRelease(), {
				fetcher: () =>
					Promise.resolve(new Response("missing", { status: 404 })),
			}),
			(error: unknown) =>
				error instanceof Error &&
				"code" in error &&
				error.code === "RECIPE_RELEASE_MISMATCH",
		);
		assert.throws(
			() => parseBrowseSearch(searchArtifact, nextRelease()),
			/newer recipe library/u,
		);
		assert.throws(() => parseReleaseId("../other"), /40 lower-case hex/u);
		assert.throws(
			() =>
				loadBrowseLibrary(retryRelease, {
					url: "https://other.test/library.json",
				}),
			/Invalid/u,
		);
	});

	it("handles browse API status codes, maintenance mode, zero-match filter availability, and full native pagination", async () => {
		const notHtml = await browseResponse(
			browseRequest("", { headers: { accept: "application/json" } }),
			root,
			fragmentRoot,
		);
		assert.equal(notHtml.status, 406);

		const missing = await browseResponse(
			browseRequest(),
			join(directory, "missing/recipes"),
			fragmentRoot,
		);
		assert.equal(missing.status, 503);

		const maintenance = await withQuarantinedEnv(
			{ MAINTENANCE_MODE: "true" },
			() => browseResponse(browseRequest(), root, fragmentRoot),
		);
		assert.equal(maintenance.status, 503);

		const head = await browseResponse(
			browseRequest("", { method: "HEAD", headers: { accept: "text/html" } }),
			root,
			fragmentRoot,
		);
		assert.equal(head.status, 200);
		assert.equal(await head.text(), "");

		const zeroMatchState = parseBrowseParams(
			new URLSearchParams({ q: "zzznomatch", proteinChoice: "fish" }),
			recipes,
		);
		const zeroMatch = createBrowsePage(
			recipes,
			"meal",
			zeroMatchState,
			release,
		);
		assert.equal(zeroMatch.total, 0);
		const { chicken } = zeroMatch.filterChoices.proteinChoice;
		assert.equal(chicken, true);
		assert.ok(zeroMatch.filterChoices.shownAppliances.includes("Oven"));
		assert.ok(
			Object.keys(zeroMatch.filterChoices.smoothieIngredients).length > 0,
		);

		const collectedIds: string[] = [];
		const fetchPage = async (query: string): Promise<void> => {
			const response = await browseResponse(
				browseRequest(query),
				root,
				fragmentRoot,
			);
			assert.equal(response.status, 200);
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.equal(response.headers.get("vary"), "Accept");
			const dom = new JSDOM(await response.text());
			let nextQuery = "";
			try {
				const doc = dom.window.document;
				const cards = [
					...doc.querySelectorAll<HTMLElement>(".recipe-card [data-recipe-id]"),
				];
				assert.ok(cards.length <= 6);
				for (const link of cards) {
					const recipeId = link.getAttribute("data-recipe-id");
					if (recipeId) {
						collectedIds.push(recipeId);
					}
				}
				assert.equal(doc.querySelector("astro-island"), null);
				const next = [
					...doc.querySelectorAll<HTMLAnchorElement>(".recipe-pagination a"),
				].find((link) => link.textContent === "Next recipes");
				nextQuery = next
					? new URL(next.href, "https://example.test").searchParams.toString()
					: "";
			} finally {
				dom.window.close();
			}
			if (nextQuery) {
				await fetchPage(nextQuery);
			}
		};
		await fetchPage("seed=native-pages");

		const expectedOrder = filterBrowseRecipes(
			recipes,
			"meal",
			parseBrowseParams(new URLSearchParams("seed=native-pages"), recipes),
		).map((recipe: { id: string }) => recipe.id);
		assert.deepEqual(collectedIds, expectedOrder);
		assert.equal(new Set(collectedIds).size, MEALS.length);
	});
});
