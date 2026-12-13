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
import {
	dailyNutrition,
	recordedOmega3,
} from "../../src/components/recipes/nutrition.ts";
import {
	type BrowsePage,
	browseFormValues,
	filterBrowseRecipes,
	paginateBrowseRecipes,
	parseBrowseParams,
} from "../../src/components/recipes/recipe-browse.ts";
import {
	BrowseDownloadError,
	type BrowseDownloadFailure,
	type BrowseDownloadPorts,
	createBrowseDownloader,
} from "../../src/components/recipes/recipe-browse-download.ts";
import {
	buildBrowseLibrary,
	buildBrowseSearch,
} from "../../src/components/recipes/recipe-browse-library.server.ts";
import {
	browseLibraryDownload,
	browseLibraryPath,
	parseBrowseLibrary,
} from "../../src/components/recipes/recipe-browse-library.ts";
import {
	browseLibraryState,
	browseSearchDownload,
	browseSearchPath,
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
import type {
	Recipe,
	ServingChoice,
} from "../../src/components/recipes/types.ts";
import type { Timers } from "../../src/lib/ports.ts";
import { parseReleaseId } from "../../src/lib/release-id.ts";
import { withQuarantinedEnv } from "../support/quarantine.ts";

const { recipes } = loadRecipeLibrary();
const MEALS = recipes.filter((recipe) => recipe.type === "meal");
const SMOOTHIES = recipes.filter((recipe) => recipe.type === "smoothie");
const SMOOTHIE_INGREDIENTS = smoothieIngredientChoices(recipes);
const SETTINGS_CONTEXT = { recipes, ingredients: SMOOTHIE_INGREDIENTS };

const sortStrings = (values: string[]) =>
	[...values].sort((first, second) =>
		first < second ? -1 : first > second ? 1 : 0,
	);

const release = parseReleaseId("1".repeat(40));
const OTHER_RELEASE = parseReleaseId("2".repeat(40));

/** A validator for assert.throws/rejects that accepts only this download failure. */
const failsWith =
	(code: BrowseDownloadFailure) =>
	(error: unknown): boolean =>
		error instanceof BrowseDownloadError && error.code === code;

interface ManualTimer {
	readonly delayMs: number;
	readonly callback: () => void;
}

/** Timers that never fire on their own: a test runs an armed callback itself. */
function manualTimers(): {
	readonly timers: Timers;
	readonly armed: Set<ManualTimer>;
} {
	const armed = new Set<ManualTimer>();
	return {
		armed,
		timers: {
			after(delayMs, callback) {
				const timer = { delayMs, callback };
				armed.add(timer);
				return () => {
					armed.delete(timer);
				};
			},
		},
	};
}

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

		// Each query's expected meals, read from the recipes' own fields: a
		// recipe fits the kitchen when the reader has every appliance it needs
		// (both air fryers for a two-air-fryer recipe), and a nutrition
		// highlight needs 20% of the Daily Value per serving (two immune
		// nutrients) or 0.5 g of recorded omega-3.
		const fits =
			(inventory: Readonly<Record<string, number>>) => (recipe: Recipe) =>
				recipe.appliancesNeeded.every(
					(key: string) =>
						(inventory[key] ?? 0) >= (key === "Two air fryers" ? 2 : 1),
				);
		const shares = (recipe: Recipe, servings: ServingChoice) =>
			new Map<string, number>(
				dailyNutrition(recipe, servings, ingredientAmount).flatMap(
					({ key, amount, dailyValue }) =>
						amount === null ? [] : [[key, amount / dailyValue] as const],
				),
			);
		const rich = (recipe: Recipe, servings: ServingChoice, key: string) =>
			(shares(recipe, servings).get(key) ?? 0) >= 0.2;
		const immune = (recipe: Recipe) =>
			["vitamin_a", "vitamin_c", "vitamin_d", "zinc", "selenium"].filter(
				(key) => rich(recipe, 4, key),
			).length >= 2;
		const meals = (
			matches: (recipe: Recipe) => boolean,
			inventory: Readonly<Record<string, number>> = defaultAppliances,
		) =>
			MEALS.filter((recipe) => fits(inventory)(recipe) && matches(recipe)).map(
				({ id }) => id,
			);
		const filterCases: readonly (readonly [string, readonly string[]])[] = [
			[
				"proteinChoice=fish&proteinChoice=chicken",
				meals(({ proteinType }) => ["fish", "chicken"].includes(proteinType)),
			],
			["starchChoice=rice", meals(({ starches }) => starches.includes("rice"))],
			["vegetarianOnly=1", meals(({ vegetarian }) => vegetarian === true)],
			["mealKetoOnly=1", meals(() => true)],
			[
				["mealKetoOnly=1", "vegetarianOnly=1"].join("&"),
				meals(({ vegetarian }) => vegetarian === true),
			],
			["dumpAndGo=1", meals(({ dumpAndGo }) => dumpAndGo === true)],
			["immuneSupport=1", meals(immune)],
			["ironRich=1", meals((recipe) => rich(recipe, 4, "iron"))],
			[
				"omega3=1",
				meals((recipe) => recordedOmega3(recipe, 4, ingredientAmount) >= 0.5),
			],
			[
				["appliance.Two", "air", "fryers=1"].join("+"),
				meals(() => true, { ...defaultAppliances, "Two air fryers": 1 }),
			],
			[
				"appliance.Oven=0",
				meals(() => true, { ...defaultAppliances, Oven: 0 }),
			],
			[
				["servings=2", "ironRich=1"].join("&"),
				meals((recipe) => rich(recipe, 2, "iron")),
			],
		];
		for (const [query, expected] of filterCases) {
			assert.ok(expected.length > 0, query);
			assert.deepEqual(
				filterBrowseRecipes(recipes, "meal", parse(query)).map(({ id }) => id),
				expected,
				query,
			);
		}
		assert.ok(
			meals(immune).length < MEALS.length &&
				meals(() => true, { ...defaultAppliances, Oven: 0 }).length <
					MEALS.length,
		);

		const smoothieChoices = Object.keys(SMOOTHIE_INGREDIENTS).slice(0, 2);
		const smoothieState = parse(
			`ingredientChoice=${smoothieChoices[0]}&ingredientChoice=${smoothieChoices[1]}&smoothieKetoOnly=1&proteinChoice=fish`,
		);
		const expectedSmoothies = SMOOTHIES.filter(
			(recipe) =>
				fits(defaultAppliances)(recipe) &&
				recipe.ingredients.some(({ id }: { id: string }) =>
					smoothieChoices.includes(id),
				),
		).map(({ id }) => id);
		assert.ok(expectedSmoothies.length > 0);
		assert.deepEqual(
			filterBrowseRecipes(recipes, "smoothie", smoothieState).map(
				({ id }) => id,
			),
			expectedSmoothies,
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

	it("shares one request per URL within a downloader, and none across downloaders", async () => {
		const { timers, armed } = manualTimers();
		const requested: string[] = [];
		const ports: BrowseDownloadPorts = {
			timers,
			fetch: (url) => {
				requested.push(url);
				return Promise.resolve(
					Response.json(
						url.startsWith(browseSearchPath(release))
							? searchArtifact
							: library,
					),
				);
			},
		};
		const pinned = `${browseLibraryPath(release)}?dpl=dpl_summaryTest`;
		const downloadLibrary = createBrowseDownloader(
			ports,
			browseLibraryDownload,
		);
		const [first, second] = await Promise.all([
			downloadLibrary(release, pinned),
			downloadLibrary(release, pinned),
		]);
		assert.equal(first, second);
		assert.equal(await downloadLibrary(release, pinned), first);
		assert.deepEqual(
			first.recipes.map(({ id }) => id),
			recipes.map(({ id }) => id),
		);
		assert.deepEqual(requested, [pinned]);

		const downloadSearch = createBrowseDownloader(ports, browseSearchDownload);
		const [search, sameSearch] = await Promise.all([
			downloadSearch(release),
			downloadSearch(release),
		]);
		assert.equal(search, sameSearch);
		assert.equal(search.release, release);
		assert.deepEqual(requested, [pinned, browseSearchPath(release)]);

		const other = createBrowseDownloader(ports, browseLibraryDownload);
		assert.notEqual(await other(release, pinned), first);
		assert.deepEqual(requested, [pinned, browseSearchPath(release), pinned]);
		assert.equal(armed.size, 0);
	});

	it("forgets a failed request so the next load retries it", async () => {
		const { timers } = manualTimers();
		const responses = [
			new Response("unavailable", { status: 503 }),
			Response.json(library),
		];
		const download = createBrowseDownloader(
			{
				timers,
				fetch: () => {
					const response = responses.shift();
					if (!response) throw new Error("Unexpected download request");
					return Promise.resolve(response);
				},
			},
			browseLibraryDownload,
		);
		await assert.rejects(
			download(release),
			failsWith("RECIPE_DOWNLOAD_UNAVAILABLE"),
		);
		assert.equal((await download(release)).release, release);
		assert.equal(responses.length, 0);
	});

	it("rejects a download that names another release, and treats a missing one as retired", async () => {
		assert.throws(
			() => parseBrowseLibrary(library, OTHER_RELEASE),
			failsWith("RECIPE_RELEASE_MISMATCH"),
		);
		assert.throws(
			() => parseBrowseSearch(searchArtifact, OTHER_RELEASE),
			failsWith("RECIPE_RELEASE_MISMATCH"),
		);
		const { timers } = manualTimers();
		const served = (response: () => Response): BrowseDownloadPorts => ({
			timers,
			fetch: () => Promise.resolve(response()),
		});
		await assert.rejects(
			createBrowseDownloader(
				served(() => Response.json(library)),
				browseLibraryDownload,
			)(OTHER_RELEASE),
			failsWith("RECIPE_RELEASE_MISMATCH"),
		);
		const missing = served(() => new Response("missing", { status: 404 }));
		await assert.rejects(
			createBrowseDownloader(missing, browseLibraryDownload)(release),
			failsWith("RECIPE_RELEASE_RETIRED"),
		);
		await assert.rejects(
			createBrowseDownloader(missing, browseSearchDownload)(release),
			failsWith("RECIPE_RELEASE_RETIRED"),
		);
	});

	it("rejects a malformed or unreadable download as incomplete", async () => {
		assert.throws(
			() =>
				parseBrowseLibrary(
					{ ...library, recipes: [library.recipes[0], library.recipes[0]] },
					release,
				),
			failsWith("RECIPE_DOWNLOAD_INCOMPLETE"),
		);
		assert.throws(
			() =>
				parseBrowseSearch({ ...searchArtifact, searchIndexes: {} }, release),
			failsWith("RECIPE_DOWNLOAD_INCOMPLETE"),
		);
		const { timers } = manualTimers();
		await assert.rejects(
			createBrowseDownloader(
				{
					timers,
					fetch: () =>
						Promise.resolve(
							new Response("<!doctype html><title>Not JSON</title>", {
								headers: { "Content-Type": "text/html" },
							}),
						),
				},
				browseLibraryDownload,
			)(release),
			(error: unknown) =>
				failsWith("RECIPE_DOWNLOAD_INCOMPLETE")(error) &&
				error instanceof Error &&
				error.cause instanceof SyntaxError,
		);
	});

	it("aborts a download whose headers or body outlast fifteen seconds as unavailable", async () => {
		/** A fetch that stalls its headers or its body until the request aborts, reporting when it stalls. */
		const stalling = (stage: "headers" | "body", onStall: () => void) => {
			const stall = (signal: AbortSignal | null | undefined) =>
				new Promise<never>((_resolve, reject) => {
					if (!signal) throw new Error("A download must be abortable");
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
					onStall();
				});
			const fetch: BrowseDownloadPorts["fetch"] = (_url, { signal }) =>
				stage === "headers"
					? stall(signal)
					: Promise.resolve({
							ok: true,
							status: 200,
							json: () => stall(signal),
						});
			return fetch;
		};
		const timesOut = async (stage: "headers" | "body") => {
			const { timers, armed } = manualTimers();
			const stalled = Promise.withResolvers<void>();
			const loading = createBrowseDownloader(
				{ timers, fetch: stalling(stage, stalled.resolve) },
				browseLibraryDownload,
			)(release);
			await stalled.promise;
			assert.deepEqual(
				[...armed].map(({ delayMs }) => delayMs),
				[15_000],
				stage,
			);
			for (const timer of armed) timer.callback();
			await assert.rejects(
				loading,
				(error: unknown) =>
					failsWith("RECIPE_DOWNLOAD_UNAVAILABLE")(error) &&
					error instanceof Error &&
					error.cause instanceof DOMException &&
					error.cause.name === "TimeoutError",
				stage,
			);
			assert.equal(armed.size, 0, stage);
		};
		await Promise.all([timesOut("headers"), timesOut("body")]);
	});

	it("refuses a URL outside the release's download path without a request", async () => {
		const requested: string[] = [];
		const download = createBrowseDownloader(
			{
				timers: manualTimers().timers,
				fetch: (url) => {
					requested.push(url);
					return Promise.resolve(Response.json(library));
				},
			},
			browseLibraryDownload,
		);
		await Promise.all(
			[
				"https://other.test/library.json",
				browseLibraryPath(OTHER_RELEASE),
				`${browseLibraryPath(release)}?dpl=dpl_pin&next=1`,
			].map((url) =>
				assert.rejects(download(release, url), /Not a download URL/u),
			),
		);
		assert.deepEqual(requested, []);
		assert.throws(() => parseReleaseId("../other"), /40 lower-case hex/u);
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

		// The seed orders every recipe id, and a collection keeps that relative order.
		const mealIds = new Set(MEALS.map(({ id }) => id));
		assert.deepEqual(
			collectedIds,
			orderRecipeIds(
				recipes.map(({ id }) => id),
				"native-pages",
			).filter((id) => mealIds.has(id)),
		);
		assert.equal(new Set(collectedIds).size, MEALS.length);
	});
});
