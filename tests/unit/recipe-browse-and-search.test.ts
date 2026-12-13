import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	activeFilters,
	type ChipContext,
	withoutFilter,
	withoutFilters,
} from "../../src/components/recipes/active-filters.ts";
import {
	DEFAULT_FILTERS,
	SERVING_CHOICES,
	starchOptions,
	starchTypes,
} from "../../src/components/recipes/constants.ts";
import {
	isArrayOf,
	isRecord,
	isString,
} from "../../src/components/recipes/guards.ts";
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
import { fileDeployment } from "../../src/components/recipes/recipe-browse-deployment.server.ts";
import {
	BrowseDownloadError,
	type BrowseDownloadFailure,
	createBrowseDownloader,
	type ReleaseDownload,
} from "../../src/components/recipes/recipe-browse-download.ts";
import {
	renderBrowseFragments,
	writeBrowseFragments,
} from "../../src/components/recipes/recipe-browse-fragments.server.ts";
import {
	type BrowseFragments,
	parseBrowseFragments,
} from "../../src/components/recipes/recipe-browse-fragments.ts";
import {
	type BrowseDeployment,
	type BrowseHandlerOptions,
	createBrowseHandler,
} from "../../src/components/recipes/recipe-browse-handler.ts";
import {
	buildBrowseLibrary,
	buildBrowseSearch,
} from "../../src/components/recipes/recipe-browse-library.server.ts";
import {
	browseLibraryDownload,
	parseBrowseLibrary,
} from "../../src/components/recipes/recipe-browse-library.ts";
import {
	browseLibraryState,
	browseSearchDownload,
	parseBrowseSearch,
} from "../../src/components/recipes/recipe-browse-search.ts";
import {
	recipeCatalog,
	recipeCatalogItemList,
} from "../../src/components/recipes/recipe-catalog.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import type { DownloadPorts } from "../../src/components/recipes/recipe-download.ts";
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
	ApplianceInventory,
	NutritionRow,
	Recipe,
	ScaleMode,
	ServingChoice,
} from "../../src/components/recipes/types.ts";
import type { Timers } from "../../src/lib/ports.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";

const { recipes } = loadRecipeLibrary();
const MEALS = recipes.filter((recipe) => recipe.type === "meal");
const SMOOTHIES = recipes.filter((recipe) => recipe.type === "smoothie");
const SMOOTHIE_INGREDIENTS = smoothieIngredientChoices(recipes);
const SETTINGS_CONTEXT = { recipes, ingredients: SMOOTHIE_INGREDIENTS };

/**
 * The inventory a reader starts with: every appliance the library knows,
 * and both air fryers.
 */
const STARTING_KITCHEN: ApplianceInventory = {
	"Instant Pot": 1,
	Oven: 1,
	Pans: 1,
	Microwave: 1,
	"Two air fryers": 2,
	Blender: 1,
	Stovetop: 1,
	Grill: 1,
	"Slow cooker": 1,
	"Waffle iron": 1,
};

type NutrientKey = keyof NutritionRow["nutrients"];

/** The nutrients the immune-support highlight counts (its reader-facing threshold names them). */
const IMMUNE_NUTRIENTS: readonly NutrientKey[] = [
	"vitamin_a",
	"vitamin_c",
	"vitamin_d",
	"zinc",
	"selenium",
];

/** recipes.json measures every recipe, and its calculation rows, for four servings. */
const MEASURED_SERVINGS = 4;

/**
 * The share of its four-serving amount an ingredient uses at a servings
 * choice, as its `scale` in recipes.json declares: in proportion, a fixed
 * amount, at least the four-serving amount, or one whole batch per four.
 */
const SCALE_SHARE: Readonly<Record<ScaleMode, (servings: number) => number>> = {
	linear: (servings) => servings / MEASURED_SERVINGS,
	fixed: () => 1,
	minimum: (servings) => Math.max(1, servings / MEASURED_SERVINGS),
	"whole-batch": (servings) => Math.ceil(servings / MEASURED_SERVINGS),
};

/**
 * A meal's per-serving amount of a value its calculation rows record per
 * 100 g: grams x value / 100 for each scaled ingredient, shared among the
 * servings. A row that does not record the value leaves the amount unknown.
 */
function mealPerServing(
	recipe: Recipe,
	servings: ServingChoice,
	per100g: (row: NutritionRow) => number | null | undefined,
): number | null {
	if (recipe.type !== "meal") throw new Error(`${recipe.id} is not a meal`);
	let batch = 0;
	for (const row of recipe.calculation.rows) {
		const value = per100g(row);
		if (typeof value !== "number") return null;
		const ingredient = recipe.ingredients.find(
			({ id }) => id === row.ingredientId,
		);
		if (!ingredient)
			throw new Error(`${recipe.id} has no ingredient ${row.ingredientId}`);
		batch +=
			((value * row.grams) / 100) * SCALE_SHARE[ingredient.scale](servings);
	}
	return batch / servings;
}

/** A meal's per-serving share of a nutrient's Daily Value; an unknown amount earns none. */
function dailyValueShare(
	recipe: Recipe,
	servings: ServingChoice,
	key: NutrientKey,
): number {
	const nutrient = recipe.calculation.nutrients.find(
		(definition) => definition.key === key,
	);
	if (!nutrient)
		throw new Error(`${recipe.id} lists no Daily Value for ${key}`);
	const amount = mealPerServing(recipe, servings, (row) => row.nutrients[key]);
	return amount === null ? 0 : amount / nutrient.dailyValue;
}

/** A meal's recorded omega-3 grams per serving; an unrecorded row adds none. */
const omega3PerServing = (recipe: Recipe, servings: ServingChoice): number =>
	mealPerServing(
		recipe,
		servings,
		(row) => row.omega3RecordedGramsPer100g ?? 0,
	) ?? 0;

const sortStrings = (values: string[]) =>
	[...values].sort((first, second) =>
		first < second ? -1 : first > second ? 1 : 0,
	);

function releaseId(id: string): ReleaseId {
	if (!isReleaseId(id)) throw new Error(`${id} is not a release id`);
	return id;
}

const release = releaseId("1".repeat(40));
const OTHER_RELEASE = releaseId("2".repeat(40));

// The release downloads' documented site paths (the header comments of
// recipe-browse-library.ts and recipe-browse-search.ts), written out here
// rather than derived from the production path helpers.
const SUMMARIES = `/recipes/data/summaries/library-${release}.json`;
const SEARCHES = `/recipes/data/search/index-${release}.json`;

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
			hasAppliances(fry, { ...STARTING_KITCHEN, "Two air fryers": 1 }),
			false,
		);
		assert.equal(hasAppliances(fry, STARTING_KITCHEN), true);
		assert.equal(hasAppliances(pan, STARTING_KITCHEN), true);
		assert.equal(hasAppliances(pan, { ...STARTING_KITCHEN, Oven: 0 }), true);
		assert.equal(
			hasAppliances(pan, { ...STARTING_KITCHEN, Stovetop: 0 }),
			false,
		);
		assert.equal(availableAppliances({ "Instant Pot": 8 })["Instant Pot"], 2);
		assert.equal(availableAppliances({ Oven: 0 }).Oven, 0);
		assert.deepEqual(availableAppliances(null), STARTING_KITCHEN);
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

	describe("reader settings", () => {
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
			appliancesOnHand: { ...STARTING_KITCHEN, Oven: 0, "Two air fryers": 1 },
			familyChoice: { "shawarma-chicken-bowls": "pita_one" },
		};
		const defaults = {
			servings: 4,
			familyDiners: 0,
			units: "us",
			filters: DEFAULT_FILTERS,
			appliancesOnHand: STARTING_KITCHEN,
			familyChoice: {},
		};

		it("validateSettings restores the default for an unoffered servings choice, a negative diner count and an unknown unit", () => {
			assert.deepEqual(
				validateSettings({ servings: 5, familyDiners: -1, units: "cups" }),
				{ servings: 4, familyDiners: 0, units: "us" },
			);
		});

		it("validateSettings caps side diners at the servings", () => {
			assert.deepEqual(
				validateSettings({ servings: 6, familyDiners: 20, units: "metric" }),
				{ servings: 6, familyDiners: 6, units: "metric" },
			);
		});

		it("parseSavedSettings restores every setting a valid record saved", () => {
			assert.deepEqual(
				parseSavedSettings(JSON.parse(JSON.stringify(saved)), SETTINGS_CONTEXT),
				saved,
			);
		});

		it("parseSavedSettings serves every diner a side saved before side diners were counted", () => {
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
		});

		it("parseSavedSettings caps saved side diners at the saved servings", () => {
			assert.equal(
				parseSavedSettings({ ...saved, familyDiners: 99 }, SETTINGS_CONTEXT)
					.familyDiners,
				8,
			);
		});

		it("parseSavedSettings restores every default for a record that is not an object", () => {
			for (const malformed of [null, "settings", [], 7]) {
				assert.deepEqual(
					parseSavedSettings(malformed, SETTINGS_CONTEXT),
					defaults,
					JSON.stringify(malformed),
				);
			}
		});

		it("parseSavedSettings resets each malformed setting to its default and keeps the valid ones", () => {
			assert.deepEqual(
				parseSavedSettings(
					{
						servings: "lots",
						filters: {
							proteinChoice: "fish",
							starchChoice: { rice: true },
							ingredientChoice: ["hemp", "gravel"],
							vegetarianOnly: "true",
							ironRich: 1,
							dumpAndGo: "true",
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
		});

		it("parseSavedSettings drops the retired keto and meal-style switches", () => {
			const parsed = parseSavedSettings(
				{
					filters: {
						mealKetoOnly: true,
						smoothieKetoOnly: true,
						mealStyle: "nonketo",
					},
				},
				SETTINGS_CONTEXT,
			);
			assert.deepEqual(parsed.filters, DEFAULT_FILTERS);
			for (const retiredKey of [
				"mealKetoOnly",
				"smoothieKetoOnly",
				"mealStyle",
			])
				assert.equal(Object.hasOwn(parsed.filters, retiredKey), false);
		});

		it("parseSavedSettings keeps only the sides their recipe still offers", () => {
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
		});
	});

	describe("active-filter chips", () => {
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

		it("lists a meal collection's filters and trimmed search in control order", () => {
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
		});

		it("lists nothing for the default filters and a blank search", () => {
			assert.deepEqual(activeFilters(DEFAULT_FILTERS, "   ", mealChips), []);
		});

		it("lists only the filters a smoothie collection offers, by ingredient label", () => {
			assert.deepEqual(activeFilters(chipFilters, "", smoothieChips), [
				{ key: "ingredientChoice", value: "spinach", label: "Baby spinach" },
				{ key: "immuneSupport", label: "Immune support" },
				{ key: "omega3", label: "High in Omega-3s" },
			]);
		});

		it("removing one chip clears that choice or switch without changing the filters it was given", () => {
			assert.deepEqual(
				withoutFilter(chipFilters, { key: "proteinChoice", value: "chicken" })
					.proteinChoice,
				["fish"],
			);
			assert.equal(
				withoutFilter(chipFilters, { key: "vegetarianOnly" }).vegetarianOnly,
				false,
			);
			assert.deepEqual(chipFilters.proteinChoice, ["chicken", "fish"]);
			assert.equal(chipFilters.vegetarianOnly, true);
		});

		it("removing the search chip leaves the filters as they are", () => {
			assert.equal(withoutFilter(chipFilters, { key: "query" }), chipFilters);
		});

		it("removing every listed chip clears exactly the filters the collection showed", () => {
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

	describe("browse params, filtering and pages", () => {
		const parse = (query: string) =>
			parseBrowseParams(new URLSearchParams(query), recipes);
		const ids = (matched: readonly { readonly id: string }[]) =>
			matched.map(({ id }) => id);

		it("starts from four servings, US units and the starting kitchen", () => {
			const { settings } = parse("");
			assert.equal(settings.servings, 4);
			assert.equal(settings.units, "us");
			assert.deepEqual(settings.appliancesOnHand, STARTING_KITCHEN);
		});

		it("drops unknown, repeated and out-of-range params and caps the search at the search field's 200 characters", () => {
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
		});

		it("reads a malformed page number as the first page", () => {
			for (const badPage of ["0", "-1", "1.5", "NaN", "99999999999"])
				assert.equal(parse(`page=${badPage}`).page, 1, badPage);
		});

		// Each query's expected meals, read from the recipes' own fields: a
		// recipe fits the kitchen when the reader has every appliance it needs
		// (both air fryers for a two-air-fryer recipe), and a nutrition
		// highlight needs 20% of the Daily Value per serving (two of the five
		// immune nutrients) or 0.5 g of recorded omega-3.
		const fits =
			(inventory: Readonly<Record<string, number>>) => (recipe: Recipe) =>
				recipe.appliancesNeeded.every(
					(key: string) =>
						(inventory[key] ?? 0) >= (key === "Two air fryers" ? 2 : 1),
				);
		const meals = (
			matches: (recipe: Recipe) => boolean,
			inventory: Readonly<Record<string, number>> = STARTING_KITCHEN,
		) =>
			ids(MEALS.filter((recipe) => fits(inventory)(recipe) && matches(recipe)));
		const rich = (recipe: Recipe, servings: ServingChoice, key: NutrientKey) =>
			dailyValueShare(recipe, servings, key) >= 0.2;
		const immune = (recipe: Recipe) =>
			IMMUNE_NUTRIENTS.filter((key) => rich(recipe, 4, key)).length >= 2;
		const filterCases: readonly (readonly [string, () => readonly string[]])[] =
			[
				[
					"proteinChoice=fish&proteinChoice=chicken",
					() =>
						meals(({ proteinType }) =>
							["fish", "chicken"].includes(proteinType),
						),
				],
				[
					"starchChoice=rice",
					() => meals(({ starches }) => starches.includes("rice")),
				],
				[
					"vegetarianOnly=1",
					() => meals(({ vegetarian }) => vegetarian === true),
				],
				["mealKetoOnly=1", () => meals(() => true)],
				[
					["mealKetoOnly=1", "vegetarianOnly=1"].join("&"),
					() => meals(({ vegetarian }) => vegetarian === true),
				],
				["dumpAndGo=1", () => meals(({ dumpAndGo }) => dumpAndGo === true)],
				["immuneSupport=1", () => meals(immune)],
				["ironRich=1", () => meals((recipe) => rich(recipe, 4, "iron"))],
				[
					"omega3=1",
					() => meals((recipe) => omega3PerServing(recipe, 4) >= 0.5),
				],
				[
					["appliance.Two", "air", "fryers=1"].join("+"),
					() => meals(() => true, { ...STARTING_KITCHEN, "Two air fryers": 1 }),
				],
				[
					"appliance.Oven=0",
					() => meals(() => true, { ...STARTING_KITCHEN, Oven: 0 }),
				],
				[
					["servings=2", "ironRich=1"].join("&"),
					() => meals((recipe) => rich(recipe, 2, "iron")),
				],
			];
		for (const [query, expectedMeals] of filterCases)
			it(`matches the meals the recipes' own data selects for ${query}`, () => {
				const expected = expectedMeals();
				assert.ok(expected.length > 0);
				assert.deepEqual(
					ids(filterBrowseRecipes(recipes, "meal", parse(query))),
					expected,
				);
			});

		it("the immune-support and no-oven queries each leave some meals out", () => {
			assert.ok(meals(immune).length < MEALS.length);
			assert.ok(
				meals(() => true, { ...STARTING_KITCHEN, Oven: 0 }).length <
					MEALS.length,
			);
		});

		it("counts a whole-batch recipe's full batch toward each of two servings", () => {
			// A roast chicken cooks one whole bird for up to four, so two servings
			// share the batch four would: twice the iron per serving.
			const chicken = MEALS.find(
				({ id }) => id === "source-perfect-roast-chicken",
			);
			assert.ok(chicken);
			assert.ok(
				chicken.ingredients.every(({ scale }) => scale === "whole-batch"),
			);
			assert.equal(rich(chicken, 4, "iron"), false);
			assert.equal(rich(chicken, 2, "iron"), true);
			const ironAtTwo = ids(
				filterBrowseRecipes(
					recipes,
					"meal",
					parse(["servings=2", "ironRich=1"].join("&")),
				),
			);
			assert.ok(ironAtTwo.includes(chicken.id));
			assert.equal(
				ids(filterBrowseRecipes(recipes, "meal", parse("ironRich=1"))).includes(
					chicken.id,
				),
				false,
			);
		});

		it("matches smoothies holding any chosen ingredient and ignores a meal-only protein filter", () => {
			const smoothieChoices = Object.keys(SMOOTHIE_INGREDIENTS).slice(0, 2);
			const smoothieState = parse(
				`ingredientChoice=${smoothieChoices[0]}&ingredientChoice=${smoothieChoices[1]}&smoothieKetoOnly=1&proteinChoice=fish`,
			);
			const expectedSmoothies = ids(
				SMOOTHIES.filter(
					(recipe) =>
						fits(STARTING_KITCHEN)(recipe) &&
						recipe.ingredients.some(({ id }: { id: string }) =>
							smoothieChoices.includes(id),
						),
				),
			);
			assert.ok(expectedSmoothies.length > 0);
			assert.deepEqual(
				ids(filterBrowseRecipes(recipes, "smoothie", smoothieState)),
				expectedSmoothies,
			);
		});

		it("returns a seeded search's matches in the same order on every run", () => {
			const seededSearch = parse("q=salmon&seed=sample-123");
			const firstRun = filterBrowseRecipes(recipes, "meal", seededSearch);
			assert.ok(firstRun.length > 0 && firstRun.length < MEALS.length);
			assert.deepEqual(
				firstRun,
				filterBrowseRecipes(recipes, "meal", seededSearch),
			);
			assert.deepEqual(
				sortStrings(ids(firstRun)),
				sortStrings(
					ids(
						filterBrowseRecipes(recipes, "meal", { ...seededSearch, seed: "" }),
					),
				),
			);
		});

		it("matches nothing for a search no recipe contains", () => {
			assert.equal(
				filterBrowseRecipes(recipes, "meal", parse("q=zzzzzzzzzzzzzzzz"))
					.length,
				0,
			);
		});

		it("a narrowing search keeps the seeded order of the unsearched collection", () => {
			const globalOrderState = parse("seed=stable-global-order");
			const orderedAll = ids(
				filterBrowseRecipes(recipes, "meal", globalOrderState),
			);
			const narrowed = ids(
				filterBrowseRecipes(recipes, "meal", {
					...globalOrderState,
					query: "chicken",
				}),
			);
			const narrowedSet = new Set(narrowed);
			assert.ok(narrowed.length > 1 && narrowed.length < orderedAll.length);
			assert.deepEqual(
				narrowed,
				orderedAll.filter((id) => narrowedSet.has(id)),
			);
			assert.deepEqual(
				ids(
					filterBrowseRecipes(recipes, "meal", {
						...globalOrderState,
						query: "",
					}),
				),
				orderedAll,
			);
		});

		it("round-trips a browse state through the native form's values", () => {
			const roundtripState = parseBrowseParams(
				new URLSearchParams({
					mealKetoOnly: "1",
					vegetarianOnly: "1",
					servings: "8",
					units: "grams",
					proteinChoice: "fish",
					omega3: "1",
					"appliance.Oven": "0",
					q: "salmon",
					seed: "abc",
				}),
				recipes,
			);
			const emitted = new URLSearchParams();
			for (const [name, values] of Object.entries(
				browseFormValues(roundtripState),
			))
				for (const value of values) emitted.append(name, value);
			assert.deepEqual(parseBrowseParams(emitted, recipes), roundtripState);
			assert.equal(emitted.get("appliance.Oven"), "0");
			assert.equal(emitted.get("browse"), "1");
			assert.equal(emitted.has("mealKetoOnly"), false);
			assert.equal(emitted.has("smoothieKetoOnly"), false);
		});

		it("pages every match exactly once, six cards per page, in seeded order", () => {
			const pageState = parse("seed=page-test");
			const expectedPaged = ids(
				filterBrowseRecipes(recipes, "meal", pageState),
			);
			const visited: string[] = [];
			let page: number | null = 1;
			while (page !== null) {
				const result: BrowsePage<Recipe> = paginateBrowseRecipes(
					recipes,
					"meal",
					{ ...pageState, page },
				);
				assert.ok(result.recipes.length <= 6);
				assert.equal(result.total, expectedPaged.length);
				visited.push(...ids(result.recipes));
				page = result.nextPage;
			}
			assert.deepEqual(visited, expectedPaged);
			assert.equal(new Set(visited).size, expectedPaged.length);
		});

		it("clamps a page past the end to the last page", () => {
			const pageState = parse("seed=page-test");
			const total = filterBrowseRecipes(recipes, "meal", pageState).length;
			const clampedLast = paginateBrowseRecipes(recipes, "meal", {
				...pageState,
				page: 9999,
			});
			assert.equal(clampedLast.page, Math.ceil(total / 6));
			assert.equal(clampedLast.nextPage, null);
		});

		it("shows an empty first page when nothing matches", () => {
			const emptyPage = paginateBrowseRecipes(
				recipes,
				"meal",
				parseBrowseParams(
					new URLSearchParams({ q: "zzzznomatch", page: "999" }),
					recipes,
				),
			);
			assert.equal(emptyPage.page, 1);
			assert.equal(emptyPage.nextPage, null);
			assert.equal(emptyPage.total, 0);
		});
	});
});

describe("summary library, search artifact, bundle budget, and native browse API", () => {
	let library: ReturnType<typeof parseBrowseLibrary>;
	let searchArtifact: ReturnType<typeof buildBrowseSearch>;
	let directory = "";
	let dist = "";
	let fragmentRoot = "";
	let deployment: BrowseDeployment;

	const cardHtml = (recipe: { id: string }) =>
		`<article class="recipe-card"><a data-recipe-id="${recipe.id}" href="/recipes/${recipe.id}/">${recipe.id}</a></article>`;

	const browseRequest = (query = "", options: RequestInit = {}) =>
		new Request(
			`https://example.test/api/recipe-browse/?path=/recipes/meals/&${query}`,
			{ headers: { accept: "text/html" }, ...options },
		);

	/** The meals page the fixture deployment built. */
	const MEALS_PAGE = `<html><head><meta name="robots" content="index, follow"></head><body><astro-island><section class="meal-library"><div class="library-controls"><nav class="collection-options"></nav></div><noscript><form id="recipe-browse-form" action="/recipes/meals/"><input name="q"><input name="seed"></form></noscript><div id="meal-results"><div class="recipe-grid">${MEALS.slice(0, 6).map(cardHtml).join("")}</div><p class="no-results"></p></div></section></astro-island></body></html>`;
	// The documented user-facing copy of a failed render (docs/recipes.md),
	// written out rather than imported so a wording change must update both.
	const UNAVAILABLE =
		"Recipe browsing is temporarily unavailable. Reload the collection to try again.";
	const mealCards = Object.fromEntries(
		MEALS.map((recipe) => [recipe.id, cardHtml(recipe)]),
	);
	const mealFragments: BrowseFragments = {
		release,
		cards: { 2: mealCards, 4: mealCards, 6: mealCards, 8: mealCards },
	};

	/** A log that keeps each line it receives. */
	function recordingLog(): {
		log: BrowseHandlerOptions["log"];
		lines: string[];
	} {
		const lines: string[] = [];
		return { log: { error: (line: string) => lines.push(line) }, lines };
	}

	/** A handler over the fixture deployment, outside maintenance, that refuses to shuffle. */
	const browse = (options: Partial<BrowseHandlerOptions> = {}) =>
		createBrowseHandler({
			deployment,
			maintenance: false,
			newSeed: () => {
				throw new Error("This request does not shuffle.");
			},
			log: recordingLog().log,
			...options,
		});

	const cardIds = async (response: Response): Promise<string[]> => {
		const dom = new JSDOM(await response.text());
		try {
			return [
				...dom.window.document.querySelectorAll(
					".recipe-card [data-recipe-id]",
				),
			].map((link) => link.getAttribute("data-recipe-id") ?? "");
		} finally {
			dom.window.close();
		}
	};

	beforeAll(async () => {
		searchArtifact = buildBrowseSearch(recipes, release);
		library = parseBrowseLibrary(
			JSON.parse(JSON.stringify(buildBrowseLibrary(recipes, release))),
			release,
		);

		directory = await mkdtemp(join(tmpdir(), "recipe-browse-"));
		dist = join(directory, "dist");
		// The build writes fragments into .recipe-browse/ beside dist/ (docs/recipes.md).
		fragmentRoot = join(directory, ".recipe-browse");
		deployment = fileDeployment({ dist, fragments: fragmentRoot });
		await mkdir(join(dist, "recipes/meals"), { recursive: true });
		await mkdir(join(dist, "recipes/data/summaries"), { recursive: true });
		await mkdir(join(dist, "recipes/data/search"), { recursive: true });
		await writeFile(
			join(dist, SUMMARIES),
			JSON.stringify(buildBrowseLibrary(recipes, release)),
		);
		await writeFile(join(dist, SEARCHES), JSON.stringify(searchArtifact));
		await writeFile(
			join(dist, "release.json"),
			JSON.stringify({ sha: release }),
		);
		await writeBrowseFragments(directory, "meal", mealFragments);
		await writeFile(join(dist, "recipes/meals/index.html"), MEALS_PAGE);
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
			entryPoints: ["api/recipe-browse.ts"],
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
		const ports: DownloadPorts = {
			timers,
			fetch: (url) => {
				requested.push(url);
				return Promise.resolve(
					Response.json(url.startsWith(SEARCHES) ? searchArtifact : library),
				);
			},
		};
		const pinned = `${SUMMARIES}?dpl=dpl_summaryTest`;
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
		assert.deepEqual(requested, [pinned, SEARCHES]);

		const other = createBrowseDownloader(ports, browseLibraryDownload);
		assert.notEqual(await other(release, pinned), first);
		assert.deepEqual(requested, [pinned, SEARCHES, pinned]);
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
		const served = (response: () => Response): DownloadPorts => ({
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

	/** A downloader for `download` whose every request answers with an HTML page. */
	const servingHtml = <Artifact>(download: ReleaseDownload<Artifact>) =>
		createBrowseDownloader(
			{
				timers: manualTimers().timers,
				fetch: () =>
					Promise.resolve(
						new Response("<!doctype html><title>Not JSON</title>", {
							headers: { "Content-Type": "text/html" },
						}),
					),
			},
			download,
		);
	const incompleteWithSyntaxError =
		(code: BrowseDownloadFailure) =>
		(error: unknown): boolean =>
			failsWith(code)(error) &&
			error instanceof Error &&
			error.cause instanceof SyntaxError;

	it("rejects a malformed or unreadable summary download as an incomplete library", async () => {
		assert.throws(
			() =>
				parseBrowseLibrary(
					{ ...library, recipes: [library.recipes[0], library.recipes[0]] },
					release,
				),
			failsWith("RECIPE_LIBRARY_INCOMPLETE"),
		);
		await assert.rejects(
			servingHtml(browseLibraryDownload)(release),
			incompleteWithSyntaxError("RECIPE_LIBRARY_INCOMPLETE"),
		);
	});

	it("rejects a malformed or unreadable search download as an incomplete search", async () => {
		assert.throws(
			() =>
				parseBrowseSearch({ ...searchArtifact, searchIndexes: {} }, release),
			failsWith("RECIPE_SEARCH_INCOMPLETE"),
		);
		await assert.rejects(
			servingHtml(browseSearchDownload)(release),
			incompleteWithSyntaxError("RECIPE_SEARCH_INCOMPLETE"),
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
			const fetch: DownloadPorts["fetch"] = (_url, { signal }) =>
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
				`/recipes/data/summaries/library-${OTHER_RELEASE}.json`,
				`${SUMMARIES}?dpl=dpl_pin&next=1`,
			].map((url) =>
				assert.rejects(download(release, url), /Not a download URL/u),
			),
		);
		assert.deepEqual(requested, []);
		assert.equal(isReleaseId("../other"), false);
	});

	it("renders one card per collection recipe for every servings choice, each linking to its recipe page", () => {
		const rendered: string[] = [];
		const fragments = renderBrowseFragments(
			({ recipe, href }) => {
				rendered.push(recipe.id);
				return `<a href="${href}">${recipe.type}</a>`;
			},
			recipes,
			"smoothie",
			release,
		);
		assert.equal(fragments.release, release);
		assert.deepEqual(sortStrings(Object.keys(fragments.cards)), [
			"2",
			"4",
			"6",
			"8",
		]);
		for (const cards of Object.values(fragments.cards)) {
			assert.deepEqual(
				cards,
				Object.fromEntries(
					SMOOTHIES.map(({ id }) => [
						id,
						`<a href="/recipes/${id}/">smoothie</a>`,
					]),
				),
			);
		}
		assert.equal(rendered.length, SMOOTHIES.length * SERVING_CHOICES.length);
	});

	it("answers an unknown page 404, a POST 405, an over-long query 414 and a non-HTML Accept 406, each before reading the deployment", async () => {
		const untouched: BrowseDeployment = {
			readRelease: () => Promise.reject(new Error("read the release")),
			readPage: () => Promise.reject(new Error("read a page")),
			readDownload: () => Promise.reject(new Error("read a download")),
			readFragments: () => Promise.reject(new Error("read fragments")),
		};
		const handler = browse({ deployment: untouched });
		const cases: ReadonlyArray<readonly [Request, number, string | null]> = [
			[
				new Request(
					"https://example.test/api/recipe-browse/?path=../../secret",
					{ headers: { accept: "text/html" } },
				),
				404,
				null,
			],
			[browseRequest("", { method: "POST" }), 405, "GET, HEAD"],
			[browseRequest(`q=${"a".repeat(8192)}`), 414, null],
			[
				browseRequest("", { headers: { accept: "application/json" } }),
				406,
				null,
			],
		];
		for (const [request, status, allow] of cases) {
			// biome-ignore lint/performance/noAwaitInLoops: one request at a time keeps each failure attributable.
			const response = await handler(request);
			assert.equal(response.status, status, request.url);
			assert.equal(response.headers.get("allow"), allow);
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
			assert.equal(response.headers.get("vary"), "Accept");
		}
	});

	it("answers a request with several faults by its first in order: page, then method, then length, then Accept", async () => {
		const handler = browse();
		const longQuery = `q=${"a".repeat(8192)}`;
		const faulty = (path: string, method: string, query: string) =>
			new Request(
				`https://example.test/api/recipe-browse/?path=${path}&${query}`,
				{ method, headers: { accept: "application/json" } },
			);
		const cases: ReadonlyArray<readonly [Request, number]> = [
			[faulty("/recipes/nowhere/", "POST", longQuery), 404],
			[faulty("/recipes/meals/", "POST", longQuery), 405],
			[faulty("/recipes/meals/", "GET", longQuery), 414],
			[faulty("/recipes/meals/", "GET", ""), 406],
		];
		for (const [request, status] of cases) {
			// biome-ignore lint/performance/noAwaitInLoops: one request at a time keeps each answer attributable.
			const response = await handler(request);
			assert.equal(
				response.status,
				status,
				`${request.method} ${request.url.length}`,
			);
		}
	});

	it("answers HEAD with the GET status and headers and an empty body", async () => {
		const handler = browse();
		const get = await handler(browseRequest());
		const head = await handler(browseRequest("", { method: "HEAD" }));
		assert.equal(head.status, 200);
		assert.deepEqual([...head.headers], [...get.headers]);
		assert.equal(await head.text(), "");
	});

	it("answers 503 with the page's own HTML in maintenance, reading neither release nor downloads", async () => {
		const maintenancePage =
			// biome-ignore lint/security/noSecrets: public maintenance page fixture
			"<html><body><h1>Under Maintenance</h1></body></html>";
		const pagesOnly: BrowseDeployment = {
			readRelease: () => Promise.reject(new Error("read the release")),
			readPage: (path) =>
				path === "/recipes/meals/"
					? Promise.resolve(maintenancePage)
					: Promise.reject(new Error(`read ${path}`)),
			readDownload: () => Promise.reject(new Error("read a download")),
			readFragments: () => Promise.reject(new Error("read fragments")),
		};
		const { log, lines } = recordingLog();
		const response = await browse({
			deployment: pagesOnly,
			maintenance: true,
			log,
		})(browseRequest("q=fish"));
		assert.equal(response.status, 503);
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal(await response.text(), maintenancePage);
		assert.deepEqual(lines, []);
	});

	it.for<
		readonly [
			string,
			(dist: string) => Promise<void>,
			string,
			string | undefined,
		]
	>([
		[
			"a deployment without release.json",
			() => Promise.resolve(),
			"Error",
			"ENOENT",
		],
		[
			"a release.json without a full commit SHA",
			(target) =>
				writeFile(
					join(target, "release.json"),
					JSON.stringify({ sha: "main" }),
				),
			"Error",
			undefined,
		],
		[
			"a release.json that is not JSON",
			(target) => writeFile(join(target, "release.json"), "{"),
			"SyntaxError",
			undefined,
		],
	])(
		"answers 503 and logs one recipe-browse-error line for %s",
		async ([, arrange, errorName, errorCode]) => {
			const target = await mkdtemp(join(directory, "broken-"));
			await arrange(target);
			const { log, lines } = recordingLog();
			const response = await browse({
				deployment: fileDeployment({ dist: target, fragments: fragmentRoot }),
				log,
			})(browseRequest(`q=${encodeURIComponent("<script>secret</script>")}`));
			assert.equal(response.status, 503);
			assert.equal(await response.text(), UNAVAILABLE);
			assert.equal(lines.length, 1);
			const [line = ""] = lines;
			assert.equal(line.includes("secret"), false, line);
			const event: unknown = JSON.parse(line);
			assert.ok(isRecord(event));
			const { stack, ...fields } = event;
			assert.deepEqual(fields, {
				event: "recipe-browse-error",
				message: "Recipe browsing could not render the deployed collection.",
				errorName,
				...(errorCode === undefined ? {} : { errorCode }),
			});
			// Stack frames only, without the message line or any query string.
			assert.ok(
				isArrayOf(stack, isString) &&
					stack.every((frame) => /^\s+at [^?#]*$/u.test(frame)),
				JSON.stringify(stack),
			);
		},
	);

	it.for<readonly [string, unknown, RegExp]>([
		[
			"another release's fragments",
			{ ...mealFragments, release: OTHER_RELEASE },
			/belong to another release/u,
		],
		[
			"fragments without the eight-serving cards",
			{ release, cards: { 2: mealCards, 4: mealCards, 6: mealCards } },
			/missing the 8-serving cards/u,
		],
		[
			"fragments whose card is not HTML text",
			{ ...mealFragments, cards: { ...mealFragments.cards, 2: { x: 1 } } },
			/missing the 2-serving cards/u,
		],
	])(
		"refuses %s, and the function answers 503 instead of rendering stale or partial cards",
		async ([, fragments, reason]) => {
			assert.throws(() => parseBrowseFragments(fragments, release), reason);
			const written = await mkdtemp(join(directory, "fragments-"));
			await writeFile(join(written, "meal.json"), JSON.stringify(fragments));
			const { log, lines } = recordingLog();
			const response = await browse({
				deployment: fileDeployment({ dist, fragments: written }),
				log,
			})(browseRequest());
			assert.equal(response.status, 503);
			assert.equal(await response.text(), UNAVAILABLE);
			assert.equal(lines.length, 1);
		},
	);

	it("shuffles a submission with a fresh injected seed and returns to the first page", async () => {
		const seeds = ["first-shuffle", "second-shuffle"];
		const handler = browse({
			newSeed: () => {
				const seed = seeds.shift();
				if (seed === undefined) throw new Error("Shuffled too often.");
				return seed;
			},
		});
		for (const seed of ["first-shuffle", "second-shuffle"]) {
			// biome-ignore lint/performance/noAwaitInLoops: each shuffle takes the next injected seed in order.
			const shuffled = await handler(
				browseRequest(
					new URLSearchParams({ shuffle: "1", page: "3" }).toString(),
				),
			);
			const seeded = await handler(browseRequest(`seed=${seed}`));
			assert.equal(shuffled.status, 200);
			const shuffledIds = await cardIds(shuffled);
			assert.equal(shuffledIds.length, 6);
			assert.deepEqual(shuffledIds, await cardIds(seeded), seed);
		}
		assert.deepEqual(seeds, []);
	});

	it("reads each release download once per handler, shares it across requests, and retries one that failed", async () => {
		const reads: string[] = [];
		let failNext = true;
		const counted: BrowseDeployment = {
			...deployment,
			readDownload: (path) => {
				reads.push(path);
				if (failNext) {
					failNext = false;
					return Promise.reject(new Error("The download is unreadable."));
				}
				return deployment.readDownload(path);
			},
		};
		const handler = browse({ deployment: counted });
		assert.equal((await handler(browseRequest())).status, 503);
		const [first, second] = await Promise.all([
			handler(browseRequest("page=2")),
			handler(browseRequest("q=chicken")),
		]);
		assert.equal(first.status, 200);
		assert.equal(second.status, 200);
		assert.equal((await handler(browseRequest("q=fish"))).status, 200);
		assert.deepEqual(reads, [SUMMARIES, SUMMARIES, SEARCHES]);

		// A second handler for the same deployment keeps its own downloads.
		reads.length = 0;
		assert.equal(
			(await browse({ deployment: counted })(browseRequest())).status,
			200,
		);
		assert.deepEqual(reads, [SUMMARIES]);
	});

	it("keeps only the current release's download, reading an earlier release again once a newer one replaced it", async () => {
		const otherSummaries = `/recipes/data/summaries/library-${OTHER_RELEASE}.json`;
		const reads: string[] = [];
		let current = release;
		const redeployed: BrowseDeployment = {
			...deployment,
			readRelease: () => Promise.resolve(JSON.stringify({ sha: current })),
			readDownload: (path) => {
				reads.push(path);
				return path === otherSummaries
					? Promise.resolve(
							JSON.stringify(buildBrowseLibrary(recipes, OTHER_RELEASE)),
						)
					: deployment.readDownload(path);
			},
			readFragments: (collection) =>
				current === release
					? deployment.readFragments(collection)
					: Promise.resolve(
							JSON.stringify({ ...mealFragments, release: OTHER_RELEASE }),
						),
		};
		const handler = browse({ deployment: redeployed });
		for (const next of [release, release, OTHER_RELEASE, release]) {
			current = next;
			// biome-ignore lint/performance/noAwaitInLoops: each request sees the release deployed before it.
			assert.equal((await handler(browseRequest())).status, 200, next);
		}
		assert.deepEqual(reads, [SUMMARIES, otherSummaries, SUMMARIES]);
	});

	it("filters to zero matches while keeping every filter choice, and pages the whole collection natively", async () => {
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

		const handler = browse();
		const collectedIds: string[] = [];
		const fetchPage = async (query: string): Promise<void> => {
			const response = await handler(browseRequest(query));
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
