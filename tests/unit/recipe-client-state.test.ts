import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	MADE_STORAGE_KEY,
	PRINT_FAILED,
} from "../../src/components/recipes/constants.ts";
import {
	loadCollection,
	loadRecipePacks,
} from "../../src/components/recipes/recipe-collection-print.mjs";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import { recipeDocument } from "../../src/components/recipes/recipe-export.ts";
import {
	madeDateFor,
	madeDateLabel,
	readMadeRecipes,
	todayMadeDate,
	writeMadeRecipe,
} from "../../src/components/recipes/recipe-made.mjs";
import {
	clearLegacyRedirect,
	collectionReturn,
	markLegacyRedirect,
	takeLegacyRedirect,
} from "../../src/components/recipes/recipe-navigation.mjs";
import {
	loadRecipePack,
	recipeFromPack,
} from "../../src/components/recipes/recipe-pack.mjs";
import { createRecipePrintSession } from "../../src/components/recipes/recipe-print-session.mjs";
import { unitPreference } from "../../src/components/recipes/recipe-settings.ts";
import {
	collectionHref,
	readRecipeURL,
	recipeBrowseHref,
	recipeHref,
	recipePageURL,
} from "../../src/components/recipes/recipe-url.ts";
import {
	needsSafariPrint,
	safariPrintLinks,
} from "../../src/components/recipes/safari-print.mjs";
import type {
	RecipeIndexEntry,
	SettingsInput,
} from "../../src/components/recipes/types.ts";
import {
	readRecipePreferences,
	writeRecipePreferences,
} from "../../src/components/recipes/unit-preference.mjs";
import {
	captureQuarantinedConsoleErrors,
	nextQuarantinedReleaseSha,
	withQuarantinedJsdomGlobals,
} from "../support/quarantine.ts";

const data = loadRecipeLibrary();
const SITE = "https://www.jsolly.com";
const PACK_ID = /packs\/(?<id>[^/]+)\.json$/u;

const PATTIES: RecipeIndexEntry = {
	id: "greek-turkey-patties",
	type: "meal",
	familyOptions: [{ id: "pita_one" }, { id: "bun_one" }],
};
const FRITTATA: RecipeIndexEntry = {
	id: "spinach-feta-and-hemp-frittata",
	type: "meal",
	familyOptions: [],
};
const SAMPLE_RECIPES = [PATTIES, FRITTATA];

const SIDE_RECIPE: RecipeIndexEntry = {
	id: "bowl",
	type: "meal",
	familyOptions: [{ id: "rice" }, { id: "pita" }],
};

function createDeferred<T>() {
	let resolveDeferred: ((value: T | PromiseLike<T>) => void) | undefined;
	const promise = new Promise<T>((resolve) => {
		resolveDeferred = resolve;
	});
	return {
		promise,
		resolve(value: T | PromiseLike<T>) {
			resolveDeferred?.(value);
		},
	};
}

function createMemoryStorage(initial?: [string, string][]): Storage & {
	values: Map<string, string>;
} {
	const values = new Map<string, string>(initial);
	return {
		values,
		get length() {
			return values.size;
		},
		clear: () => {
			values.clear();
		},
		key: (index: number) => [...values.keys()][index] ?? null,
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
		removeItem: (key: string) => {
			values.delete(key);
		},
	};
}

function createSingleValueStorage(initial: string): {
	getValue: () => string;
	setValue: (value: string) => void;
	storage: Storage;
} {
	let current = initial;
	return {
		getValue: () => current,
		setValue: (value: string) => {
			current = value;
		},
		storage: {
			get length() {
				return 1;
			},
			clear: () => {
				current = "";
			},
			key: (index: number) => (index === 0 ? "recipe-settings" : null),
			getItem: () => current,
			setItem: (_key: string, value: string) => {
				current = value;
			},
			removeItem: () => {
				current = "";
			},
		},
	};
}

function loadPacksWithOptions<T>(
	ids: string[],
	loader: (id: string) => Promise<T>,
	options: {
		concurrency?: number;
		signal?: AbortSignal;
		onProgress?: (loaded: number, total: number) => void;
	},
): Promise<T[]> {
	return Reflect.apply(loadRecipePacks, undefined, [ids, loader, options]);
}

function createDeniedStorage() {
	return () => {
		throw new DOMException("denied", "SecurityError");
	};
}

function extractPackId(input: string | URL | Request): string {
	const groups = PACK_ID.exec(String(input))?.groups;
	const key = "id";
	return groups?.[key] ?? "";
}

function packPayload(recipe: unknown, releaseId: string) {
	return { schemaVersion: 1, releaseId, recipe };
}

describe("recipe URLs, Safari print handoff, and stored preferences", () => {
	describe("recipe links", () => {
		const read = (pathname: string) =>
			readRecipeURL(new URL(pathname, SITE), SAMPLE_RECIPES);
		const other = { ...PATTIES, id: "other-meal" };
		const context = [...SAMPLE_RECIPES, other];
		/** A reader's saved preferences, with sides for two recipes and two that are gone. */
		const savedPreferences = () => ({
			servings: 4,
			units: "us",
			familyDiners: 2,
			familyChoice: {
				[PATTIES.id]: "pita_one",
				[other.id]: "bun_one",
				[FRITTATA.id]: "stale",
				removed: "pita_one",
			},
		});

		it("reads a shared recipe link's servings and side, serving the side to every diner", () => {
			const shareQuery = new URLSearchParams({
				servings: "6",
				starch: "greek-turkey-patties:bun_one",
			});
			assert.deepEqual(
				read(`/recipes/greek-turkey-patties/?${shareQuery.toString()}`),
				{
					servings: 6,
					units: "us",
					familyDiners: 6,
					familyChoice: { "greek-turkey-patties": "bun_one" },
					recipeId: "greek-turkey-patties",
				},
			);
		});

		it("reads a #<id> hash as the addressed recipe with the default settings", () => {
			assert.deepEqual(read("/recipes/#spinach-feta-and-hemp-frittata"), {
				servings: 4,
				units: "us",
				familyDiners: 0,
				familyChoice: {},
				recipeId: "spinach-feta-and-hemp-frittata",
			});
		});

		it("drops an unoffered servings choice and every side its recipe does not offer", () => {
			const invalidQuery = new URLSearchParams({
				servings: "5",
				starch:
					"greek-turkey-patties:rice_half_cup,nope:bun_one,spinach-feta-and-hemp-frittata:pita_one,broken",
			});
			assert.deepEqual(read(`/recipes/?${invalidQuery.toString()}`), {
				servings: 4,
				units: "us",
				familyDiners: 0,
				familyChoice: {},
				recipeId: "",
			});
		});

		it("reads unreadable servings as four servings, even over the reader's saved choice", () => {
			assert.deepEqual(read("/recipes/?servings=lots"), {
				servings: 4,
				units: "us",
				familyDiners: 0,
				familyChoice: {},
				recipeId: "",
			});
			assert.equal(
				readRecipeURL(
					new URL("/recipes/?servings=lots", SITE),
					SAMPLE_RECIPES,
					{
						servings: 8,
					},
				).servings,
				4,
			);
		});

		it("keeps the reader's saved servings when the link names none", () => {
			assert.equal(
				readRecipeURL(new URL("/recipes/", SITE), SAMPLE_RECIPES, {
					servings: 8,
				}).servings,
				8,
			);
		});

		it("writes a recipe link's servings, units, side and side diners", () => {
			const withSideUrl = new URL(
				recipeHref(PATTIES, {
					servings: 6,
					units: "us",
					familyChoice: { "greek-turkey-patties": "pita_one" },
				}),
				SITE,
			);
			assert.equal(withSideUrl.pathname, "/recipes/greek-turkey-patties/");
			assert.deepEqual(Object.fromEntries(withSideUrl.searchParams), {
				servings: "6",
				units: "us",
				starch: "greek-turkey-patties:pita_one",
				sideDiners: "6",
			});
		});

		it("writes four servings and no side for an unoffered servings choice and side", () => {
			const staleSideUrl = new URL(
				recipeHref(PATTIES, {
					servings: 3,
					units: "us",
					familyChoice: { "greek-turkey-patties": "rice_half_cup" },
				}),
				SITE,
			);
			assert.deepEqual(Object.fromEntries(staleSideUrl.searchParams), {
				servings: "4",
				units: "us",
				starch: "",
			});
		});

		it("writes an empty side and no diner count for a link without a side", () => {
			const frittataUrl = new URL(recipeHref(FRITTATA, { servings: 2 }), SITE);
			assert.equal(
				frittataUrl.pathname,
				"/recipes/spinach-feta-and-hemp-frittata/",
			);
			assert.deepEqual(Object.fromEntries(frittataUrl.searchParams), {
				servings: "2",
				units: "us",
				starch: "",
			});
		});

		it("reads back the settings a recipe link writes", () => {
			assert.deepEqual(
				read(
					recipeHref(PATTIES, {
						servings: 8,
						units: "us",
						familyChoice: { "greek-turkey-patties": "bun_one" },
					}),
				),
				{
					servings: 8,
					units: "us",
					familyDiners: 8,
					familyChoice: { "greek-turkey-patties": "bun_one" },
					recipeId: "greek-turkey-patties",
				},
			);
			const sharedDiners = read(
				recipeHref(PATTIES, {
					servings: 4,
					units: "us",
					familyDiners: 2,
					familyChoice: { [PATTIES.id]: "pita_one" },
				}),
			);
			assert.equal(sharedDiners.servings, 4);
			assert.equal(sharedDiners.familyDiners, 2);
			assert.deepEqual(sharedDiners.familyChoice, {
				[PATTIES.id]: "pita_one",
			});
		});

		it("caps a link's side diners at its servings and reads an unreadable count as none", () => {
			assert.equal(
				read("/recipes/greek-turkey-patties/?servings=4&sideDiners=8")
					.familyDiners,
				4,
			);
			assert.equal(
				read("/recipes/greek-turkey-patties/?sideDiners=invalid").familyDiners,
				0,
			);
			assert.equal(
				read("/recipes/greek-turkey-patties/?sideDiners=0").familyDiners,
				0,
			);
		});

		it("links a browse card to the bare recipe page for the default settings", () => {
			assert.equal(
				recipeBrowseHref(PATTIES, {}),
				"/recipes/greek-turkey-patties/",
			);
			assert.equal(
				recipeBrowseHref(PATTIES, {
					servings: 4,
					units: "us",
					familyChoice: { [PATTIES.id]: "stale" },
				}),
				"/recipes/greek-turkey-patties/",
			);
		});

		it("links a browse card with every setting once any setting differs from the default", () => {
			for (const settings of [
				{ servings: 6, units: "us" },
				{ servings: 4, units: "grams" },
				{
					servings: 4,
					units: "us",
					familyChoice: { [PATTIES.id]: "pita_one" },
				},
			]) {
				assert.equal(
					recipeBrowseHref(PATTIES, settings),
					recipeHref(PATTIES, settings),
					JSON.stringify(settings),
				);
			}
		});

		it("rewrites only the settings params of the current page URL", () => {
			const path = `/recipes/${PATTIES.id}/`;
			const pageParams = (search: string, settings: SettingsInput) =>
				Object.fromEntries(
					recipePageURL(new URL(`${path}${search}`, SITE), PATTIES, settings)
						.searchParams,
				);
			assert.deepEqual(
				pageParams("", {
					servings: 4,
					units: "grams",
					familyChoice: { [PATTIES.id]: "pita_one" },
				}),
				{
					servings: "4",
					units: "grams",
					starch: `${PATTIES.id}:pita_one`,
					sideDiners: "4",
				},
			);
			assert.deepEqual(
				pageParams(`?servings=4&units=us&starch=${PATTIES.id}:bun_one`, {
					servings: 6,
					units: "metric",
					familyChoice: {},
				}),
				{ servings: "6", units: "metric", starch: "" },
			);
			assert.deepEqual(
				pageParams("?servings=8", {
					servings: 4,
					units: "us",
					familyChoice: { [PATTIES.id]: "naan" },
				}),
				{ servings: "4", units: "us", starch: "" },
			);
		});

		it("a page URL's servings override the reader's saved choice on reload", () => {
			const path = `/recipes/${PATTIES.id}/`;
			assert.equal(
				readRecipeURL(
					recipePageURL(new URL(path, SITE), PATTIES, { servings: 4 }),
					SAMPLE_RECIPES,
					{ servings: 8 },
				).servings,
				4,
			);
		});

		it("keeps the reader's saved sides on an ordinary visit, except sides no recipe offers", () => {
			const ordinary = readRecipeURL(
				new URL(recipeBrowseHref(PATTIES, {}), SITE),
				context,
				savedPreferences(),
			);
			assert.equal(ordinary.familyDiners, 2);
			assert.deepEqual(ordinary.familyChoice, {
				[PATTIES.id]: "pita_one",
				[other.id]: "bun_one",
			});
		});

		it("a shared link without a side clears the addressed recipe's saved side only", () => {
			const sharedNone = recipeHref(PATTIES, { servings: 4, units: "us" });
			assert.equal(new URL(sharedNone, SITE).searchParams.has("starch"), true);
			for (const link of [
				sharedNone,
				`/recipes/${PATTIES.id}/?servings=4&units=us`,
				`/recipes/${PATTIES.id}/?starch=${PATTIES.id}:stale`,
			]) {
				assert.deepEqual(
					readRecipeURL(new URL(link, SITE), context, savedPreferences())
						.familyChoice,
					{ [other.id]: "bun_one" },
					link,
				);
			}
		});

		it("a shared link's side and diner count replace the saved ones, leaving the saved record unchanged", () => {
			const saved = savedPreferences();
			const selected = readRecipeURL(
				new URL(
					recipeHref(PATTIES, {
						servings: 4,
						units: "us",
						familyDiners: 1,
						familyChoice: { [PATTIES.id]: "bun_one" },
					}),
					SITE,
				),
				context,
				saved,
			);
			assert.equal(selected.familyDiners, 1);
			assert.equal(selected.familyChoice[PATTIES.id], "bun_one");
			assert.deepEqual(saved, savedPreferences());
		});
	});

	it("collectionHref throws on an unknown collection", () => {
		assert.throws(
			() => collectionHref("unknown", { servings: 4, units: "us" }, []),
			/Unknown recipe collection: unknown/u,
		);
	});

	it("generates Safari print handoff links for installed iOS/iPadOS apps and scopes collection side overrides", () => {
		const iphone = {
			userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0_1 like Mac OS X)",
			standalone: true,
		};
		assert.equal(needsSafariPrint(iphone, false), true);
		assert.equal(
			needsSafariPrint({ ...iphone, standalone: false }, true),
			true,
		);
		assert.equal(
			needsSafariPrint({ ...iphone, standalone: false }, false),
			false,
		);
		assert.equal(
			needsSafariPrint({ userAgent: "iPad", standalone: true }, false),
			true,
		);
		assert.equal(
			needsSafariPrint(
				{ userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 5 },
				true,
			),
			true,
		);
		assert.equal(
			needsSafariPrint(
				{ userAgent: "Macintosh", platform: "MacIntel", maxTouchPoints: 0 },
				true,
			),
			false,
		);
		assert.equal(
			needsSafariPrint({ userAgent: "Android", standalone: true }, true),
			false,
		);

		const singleRecipe: RecipeIndexEntry = {
			id: "greek-turkey-patties",
			type: "meal",
			familyOptions: [{ id: "pita_one" }],
		};
		for (const units of ["us", "grams", "metric"]) {
			for (const servings of [2, 4, 6, 8]) {
				const settings = {
					servings,
					units,
					familyDiners: Math.min(2, servings),
					familyChoice: { [singleRecipe.id]: "pita_one" },
				};
				const links = safariPrintLinks(
					recipeHref(singleRecipe, settings),
					"https://preview.example.test",
				);
				assert.deepEqual(readRecipeURL(new URL(links.url), [singleRecipe]), {
					...settings,
					recipeId: singleRecipe.id,
				});
				assert.equal(new URL(links.url).origin, "https://preview.example.test");
				assert.equal(links.safari, `x-safari-${links.url}`);
			}
		}

		const localLinks = safariPrintLinks(
			recipeHref(singleRecipe, { servings: 6, units: "metric" }),
			"http://localhost:4321",
		);
		assert.equal(localLinks.safari, "");
		const localUrl = new URL(localLinks.url);
		assert.equal(localUrl.origin, "http://localhost:4321");
		assert.equal(localUrl.pathname, "/recipes/greek-turkey-patties/");
		assert.deepEqual(Object.fromEntries(localUrl.searchParams), {
			servings: "6",
			units: "metric",
			starch: "",
		});

		const collectionRecipes: RecipeIndexEntry[] = [
			singleRecipe,
			{
				id: "shawarma-chicken-bowls",
				type: "meal",
				familyOptions: [{ id: "rice_one" }],
			},
			{
				id: "berry-smoothie",
				type: "smoothie",
				familyOptions: [{ id: "banana" }],
			},
		];
		const mealLinks = safariPrintLinks(
			collectionHref(
				"meal",
				{
					servings: 6,
					units: "grams",
					familyDiners: 2,
					familyChoice: {
						[singleRecipe.id]: "pita_one",
						"berry-smoothie": "banana",
						"shawarma-chicken-bowls": "missing",
					},
				},
				collectionRecipes,
			),
			"https://preview.example.test",
		);
		const mealUrl = new URL(mealLinks.url);
		assert.equal(mealUrl.pathname, "/recipes/meals/");
		assert.equal(mealLinks.safari, `x-safari-${mealLinks.url}`);
		assert.deepEqual(readRecipeURL(mealUrl, collectionRecipes), {
			servings: 6,
			units: "grams",
			familyDiners: 2,
			familyChoice: { [singleRecipe.id]: "pita_one" },
			recipeId: "",
		});

		const smoothieUrl = new URL(
			collectionHref(
				"smoothie",
				{ servings: 4, units: "us" },
				collectionRecipes,
			),
			"https://x.test",
		);
		assert.equal(smoothieUrl.pathname, "/recipes/smoothies/");
		assert.deepEqual(Object.fromEntries(smoothieUrl.searchParams), {
			servings: "4",
			units: "us",
			starch: "",
		});

		const safariSaved = {
			servings: 2,
			familyDiners: 1,
			familyChoice: {
				"shawarma-chicken-bowls": "rice_one",
				"berry-smoothie": "banana",
			},
		};
		const appUrl = new URL(
			collectionHref(
				"meal",
				{
					servings: 4,
					units: "us",
					familyDiners: 2,
					familyChoice: { [singleRecipe.id]: "pita_one" },
				},
				collectionRecipes,
			),
			"https://x.test",
		);
		assert.deepEqual(readRecipeURL(appUrl, collectionRecipes, safariSaved), {
			servings: 4,
			units: "us",
			familyDiners: 2,
			familyChoice: {
				[singleRecipe.id]: "pita_one",
				"berry-smoothie": "banana",
			},
			recipeId: "",
		});
		const clearMealUrl = new URL(
			collectionHref("meal", { servings: 4, units: "us" }, collectionRecipes),
			"https://x.test",
		);
		assert.deepEqual(
			readRecipeURL(clearMealUrl, collectionRecipes, safariSaved).familyChoice,
			{ "berry-smoothie": "banana" },
		);
		const browsePageUrl = new URL("/recipes/meals/", "https://x.test");
		browsePageUrl.searchParams.set("servings", "4");
		browsePageUrl.searchParams.set("page", "2");
		assert.deepEqual(
			readRecipeURL(browsePageUrl, collectionRecipes, safariSaved).familyChoice,
			safariSaved.familyChoice,
		);
	});

	it("persists unit and side preferences while retiring keto switches, preserving unrelated fields, and logging storage errors", async () => {
		const sampleRecipe = data.recipes[0];
		assert.ok(sampleRecipe);
		for (const units of ["grams", "us", "metric"]) {
			const parsed = readRecipeURL(
				new URL(recipeHref(sampleRecipe, { units, servings: 6 }), SITE),
				[sampleRecipe],
				{ units: "metric" },
			);
			assert.equal(parsed.units, units);
			assert.equal(parsed.servings, 6);
		}
		assert.equal(unitPreference("imperial"), "us");
		assert.equal(unitPreference(["metric"]), "us");
		assert.equal(unitPreference("__proto__"), "us");

		const prior = {
			servings: 8,
			familyDiners: 2,
			filters: {
				ingredientChoice: ["hemp"],
				proteinChoice: ["fish"],
				mealKetoOnly: true,
				smoothieKetoOnly: true,
			},
			familyChoice: { otherRecipe: "rice" },
			appliancesOnHand: { Oven: 2 },
		};
		const store = createSingleValueStorage(JSON.stringify(prior));
		const getStorage = () => store.storage;

		writeRecipePreferences(
			SIDE_RECIPE,
			{ ...prior, units: "grams" },
			getStorage,
		);
		assert.equal(readRecipePreferences(SIDE_RECIPE, getStorage).units, "grams");
		assert.deepEqual(JSON.parse(store.getValue()), {
			...prior,
			units: "grams",
			filters: { ingredientChoice: ["hemp"], proteinChoice: ["fish"] },
		});

		store.setValue(
			JSON.stringify({
				units: "metric",
				familyChoice: { otherRecipe: "rice", bowl: "naan" },
			}),
		);
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, getStorage), {
			units: "metric",
			side: "",
			servings: 4,
			familyDiners: 0,
		});

		store.setValue(
			JSON.stringify({
				servings: 8,
				units: "metric",
				filters: {
					proteinChoice: ["fish"],
					mealKetoOnly: true,
					smoothieKetoOnly: true,
				},
				familyChoice: { otherRecipe: "rice", bowl: "rice" },
				appliancesOnHand: { Oven: 2 },
			}),
		);
		const sharedMeal = {
			servings: 4,
			units: "grams",
			familyDiners: 2,
			familyChoice: { bowl: "pita" },
		};
		assert.equal(
			writeRecipePreferences(SIDE_RECIPE, sharedMeal, getStorage),
			true,
		);
		assert.deepEqual(JSON.parse(store.getValue()), {
			servings: 4,
			units: "grams",
			familyDiners: 2,
			filters: { proteinChoice: ["fish"] },
			familyChoice: { otherRecipe: "rice", bowl: "pita" },
			appliancesOnHand: { Oven: 2 },
		});
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, getStorage), {
			units: "grams",
			side: "pita",
			servings: 4,
			familyDiners: 2,
		});
		assert.equal(
			writeRecipePreferences(
				SIDE_RECIPE,
				{ ...sharedMeal, familyDiners: 0, familyChoice: {} },
				getStorage,
			),
			true,
		);
		assert.deepEqual(JSON.parse(store.getValue()).familyChoice, {
			otherRecipe: "rice",
		});
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, getStorage), {
			units: "grams",
			side: "",
			servings: 4,
			familyDiners: 0,
		});

		const { errors } = await captureQuarantinedConsoleErrors(() => {
			store.setValue("{broken");
			assert.deepEqual(readRecipePreferences(SIDE_RECIPE, getStorage), {
				units: "us",
				side: "",
				servings: 4,
				familyDiners: 0,
			});
			writeRecipePreferences(SIDE_RECIPE, { units: "grams" }, getStorage);
			assert.deepEqual(JSON.parse(store.getValue()), {
				units: "grams",
				servings: 4,
				familyDiners: 0,
				familyChoice: {},
			});
			const denied = createDeniedStorage();
			assert.deepEqual(readRecipePreferences(SIDE_RECIPE, denied), {
				units: "us",
				side: "",
				servings: 4,
				familyDiners: 0,
			});
			assert.equal(
				writeRecipePreferences(
					SIDE_RECIPE,
					{
						units: "metric",
						servings: 4,
						familyDiners: 2,
						familyChoice: { bowl: "rice" },
					},
					denied,
				),
				false,
			);
		});
		assert.equal(errors.length, 4);
	});
});

describe("made-recipe log, navigation return, and browser print session", () => {
	it("records, labels, filters, and clears made dates while logging unreadable or denied storage", async () => {
		const storage = createMemoryStorage();
		assert.deepEqual(
			readMadeRecipes(() => storage),
			{},
		);
		assert.equal(
			writeMadeRecipe("lemon-salmon", "2026-10-20", () => storage),
			true,
		);
		assert.equal(
			writeMadeRecipe("greek-turkey-patties", "2026-10-24", () => storage),
			true,
		);
		writeMadeRecipe("lemon-salmon", "2026-10-24", () => storage);
		assert.deepEqual(
			readMadeRecipes(() => storage),
			{ "lemon-salmon": "2026-10-24", "greek-turkey-patties": "2026-10-24" },
		);
		writeMadeRecipe("lemon-salmon", "", () => storage);
		assert.deepEqual(JSON.parse(storage.values.get(MADE_STORAGE_KEY) ?? "{}"), {
			"greek-turkey-patties": "2026-10-24",
		});

		assert.equal(todayMadeDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
		assert.equal(madeDateLabel("2026-10-24"), "Oct 24, 2026");
		for (const invalid of [
			"2026-02-30",
			"2026-13-01",
			"0050-03-01",
			"24/10/2026",
			20261024,
		]) {
			assert.equal(madeDateLabel(invalid), "", String(invalid));
		}

		const mixedStorage = createMemoryStorage([
			[
				MADE_STORAGE_KEY,
				JSON.stringify({
					salmon: "2026-10-24",
					patties: "2026-02-30",
					frittata: 3,
					soup: null,
				}),
			],
		]);
		const made = readMadeRecipes(() => mixedStorage);
		assert.deepEqual(made, { salmon: "2026-10-24" });
		assert.equal(madeDateFor(made, "salmon"), "2026-10-24");
		for (const id of ["patties", "constructor", "toString"]) {
			assert.equal(madeDateFor(made, id), "", id);
		}
		for (const shape of ["[]", '"made"', "null"]) {
			const shapedStorage = createMemoryStorage([[MADE_STORAGE_KEY, shape]]);
			assert.deepEqual(
				readMadeRecipes(() => shapedStorage),
				{},
				shape,
			);
		}

		const { errors } = await captureQuarantinedConsoleErrors(() => {
			const malformed = createMemoryStorage([[MADE_STORAGE_KEY, "{not json"]]);
			assert.deepEqual(
				readMadeRecipes(() => malformed),
				{},
			);
			const denied = createDeniedStorage();
			assert.equal(writeMadeRecipe("salmon", "2026-10-24", denied), false);
			assert.equal(
				writeMadeRecipe("salmon", "2026-10-24", () => malformed),
				true,
			);
			assert.deepEqual(
				JSON.parse(malformed.values.get(MADE_STORAGE_KEY) ?? "{}"),
				{ salmon: "2026-10-24" },
			);
		});
		assert.equal(errors.length, 3);
	});

	it.fails("QUARANTINE(bug): writeMadeRecipe rejects invalid calendar dates instead of persisting them", () => {
		const storage = createMemoryStorage();
		assert.equal(
			writeMadeRecipe("lemon-salmon", "2026-02-30", () => storage),
			false,
		);
		assert.equal(storage.values.has(MADE_STORAGE_KEY), false);
	});

	it("validates collection return URLs and consumes or clears legacy redirect marks while logging storage errors", async () => {
		const current = new URL("/recipes/salmon/", "https://example.test");
		current.searchParams.set("servings", "6");
		current.searchParams.set("units", "metric");

		assert.equal(
			collectionReturn(
				null,
				"https://example.test/recipes/meals/?units=metric#meal-results",
				current,
				"meals",
			),
			"/recipes/meals/?units=metric#meal-results",
		);
		assert.equal(
			collectionReturn(
				{ recipeReturn: "/recipes/meals/?units=grams" },
				current.href,
				current,
				"meals",
			),
			"/recipes/meals/?units=grams",
		);
		assert.equal(
			collectionReturn(null, "https://example.test/recipes/", current, "meals"),
			"/recipes/",
		);
		assert.equal(
			collectionReturn(
				{ recipeReturn: "/recipes/saved/?collection=smoothie" },
				"",
				current,
				"meals",
			),
			"/recipes/saved/?collection=smoothie",
		);
		assert.equal(
			collectionReturn(
				null,
				"https://example.test/recipes/saved/",
				current,
				"smoothies",
			),
			"/recipes/saved/",
		);
		for (const rejected of [
			"",
			"https://foreign.test/recipes/meals/",
			"javascript:alert(1)",
			"https://example.test/about/",
			"https://example.test/recipes/smoothies/",
		]) {
			assert.equal(collectionReturn(null, rejected, current, "meals"), "");
		}
		assert.equal(
			collectionReturn(
				{ recipeReturn: "//foreign.test/recipes/meals/" },
				"",
				current,
				"meals",
			),
			"",
		);

		const storage = createMemoryStorage();
		markLegacyRedirect("salmon", () => storage);
		assert.equal(
			takeLegacyRedirect("frittata", () => storage),
			false,
		);
		assert.equal(
			takeLegacyRedirect("salmon", () => storage),
			true,
		);
		assert.equal(
			takeLegacyRedirect("salmon", () => storage),
			false,
		);
		markLegacyRedirect("salmon", () => storage);
		clearLegacyRedirect(() => storage);
		assert.equal(
			takeLegacyRedirect("salmon", () => storage),
			false,
		);

		const { errors } = await captureQuarantinedConsoleErrors(() => {
			const denied = createDeniedStorage();
			markLegacyRedirect("salmon", denied);
			assert.equal(takeLegacyRedirect("salmon", denied), false);
			clearLegacyRedirect(denied);
		});
		assert.equal(errors.length, 3);
	});

	it("manages print mode lifecycle across browser events, settled printing, and prepare/settle/print failures", async () => {
		const html = "<!doctype html><html><body></body></html>";

		await withQuarantinedJsdomGlobals(html, () => {
			const mode = () =>
				document.documentElement.getAttribute("data-recipe-print");
			const fire = (type: string) =>
				window.dispatchEvent(new window.Event(type));

			document.documentElement.setAttribute("data-recipe-print", "library");
			const calls: string[] = [];
			const session = createRecipePrintSession(
				() => "recipe",
				() => calls.push("prepared"),
				() => calls.push("restored"),
			);
			const stop = session.listen();
			fire("beforeprint");
			const during = mode();
			fire("afterprint");
			const after = mode();
			stop();
			fire("beforeprint");
			assert.deepEqual(
				{ during, after, afterStop: mode(), calls },
				{
					during: "recipe",
					after: "library",
					afterStop: "library",
					calls: ["prepared", "restored", "restored"],
				},
			);
		});

		await withQuarantinedJsdomGlobals(html, () => {
			const mode = () =>
				document.documentElement.getAttribute("data-recipe-print");
			const session = createRecipePrintSession(() => "recipe");
			session.prepare();
			session.prepare();
			const during = mode();
			session.restore();
			assert.deepEqual(
				{ during, after: mode() },
				{ during: "recipe", after: null },
			);
		});

		await withQuarantinedJsdomGlobals(html, async () => {
			const mode = () =>
				document.documentElement.getAttribute("data-recipe-print");
			const { errors } = await captureQuarantinedConsoleErrors(async () => {
				const steps: string[] = [];
				const session = createRecipePrintSession(
					() => "all",
					() => steps.push("prepared"),
					() => steps.push("restored"),
				);
				window.print = () => {
					steps.push(`printed in ${mode()} mode`);
				};
				const printed = await session.print(() => {
					steps.push("settled");
					return Promise.resolve();
				});
				session.restore();
				window.print = () => {
					throw new Error("printing blocked");
				};
				const failed = await session.print();
				assert.deepEqual(
					{ printed, failed, after: mode(), steps },
					{
						printed: "",
						failed: PRINT_FAILED,
						after: null,
						steps: [
							"prepared",
							"settled",
							"printed in all mode",
							"restored",
							"prepared",
							"restored",
						],
					},
				);
			});
			assert.equal(errors.length, 1);
			assert.ok(
				errors[0]?.some(
					(entry) =>
						entry instanceof Error && entry.message === "printing blocked",
				),
			);
		});

		for (const failure of ["prepare", "settle"] as const) {
			// biome-ignore lint/performance/noAwaitInLoops: each case requires isolated jsdom globals
			await withQuarantinedJsdomGlobals(html, async () => {
				const mode = () =>
					document.documentElement.getAttribute("data-recipe-print");
				const { errors } = await captureQuarantinedConsoleErrors(async () => {
					document.documentElement.setAttribute("data-recipe-print", "library");
					let preparations = 0;
					let restores = 0;
					let prints = 0;
					const cause = new Error(`${failure} failed`);
					const session = createRecipePrintSession(
						() => "recipe",
						() => {
							preparations += 1;
							if (preparations === 1 && failure === "prepare") throw cause;
						},
						() => {
							restores += 1;
						},
					);
					window.print = () => {
						prints += 1;
					};
					const result = await session.print(() => Promise.reject(cause));
					assert.deepEqual(
						{ result, mode: mode(), restores, prints },
						{ result: PRINT_FAILED, mode: "library", restores: 1, prints: 0 },
					);
					assert.equal(await session.print(), "");
					assert.equal(prints, 1);
					session.restore();
					assert.equal(mode(), "library");
				});
				assert.equal(errors.length, 1);
				assert.ok(
					errors[0]?.some(
						(entry) =>
							entry instanceof Error && entry.message === `${failure} failed`,
					),
				);
			});
		}
	});
});

describe("recipe packs and collection print loader", () => {
	it("serializes isolated recipe packs, deduplicates in-flight fetches, retries errors, and rejects mismatches", async () => {
		const release = nextQuarantinedReleaseSha();
		for (const recipe of data.recipes) {
			const restored = recipeFromPack(
				JSON.parse(JSON.stringify(packPayload(recipe, release))),
				recipe.id,
				release,
			);
			assert.ok(
				restored.calculation.rows.every((row: { ingredientId: string }) =>
					restored.ingredients.some(
						(ingredient: { id: string }) => ingredient.id === row.ingredientId,
					),
				),
			);
			assert.equal(restored.calculation.recipes, undefined);
			for (const settings of [
				{ servings: 2, units: "grams" },
				{ servings: 8, units: "metric" },
			]) {
				assert.deepEqual(
					recipeDocument(restored, settings),
					recipeDocument(recipe, settings),
				);
			}
		}

		const first = data.recipes[0];
		const second = data.recipes[1];
		const third = data.recipes[2];
		assert.ok(first);
		assert.ok(second);
		assert.ok(third);

		assert.throws(
			() =>
				recipeFromPack(
					packPayload(first, nextQuarantinedReleaseSha()),
					first.id,
					release,
				),
			{ code: "RECIPE_RELEASE_MISMATCH", status: 409 },
		);
		assert.throws(() =>
			recipeFromPack(packPayload(first, release), "wrong-recipe", release),
		);
		assert.throws(() =>
			recipeFromPack(
				packPayload({ ...first, calculation: undefined }, release),
				first.id,
				release,
			),
		);

		const deferred = createDeferred<Response>();
		let dedupeCalls = 0;
		const dedupeFetcher = () => {
			dedupeCalls += 1;
			return deferred.promise;
		};
		const req1 = loadRecipePack(second.id, release, { fetcher: dedupeFetcher });
		const req2 = loadRecipePack(second.id, release, { fetcher: dedupeFetcher });
		deferred.resolve(Response.json(packPayload(second, release)));
		assert.deepEqual(
			[(await req1).id, (await req2).id],
			[second.id, second.id],
		);
		assert.equal(
			(await loadRecipePack(second.id, release, { fetcher: dedupeFetcher })).id,
			second.id,
		);
		assert.equal(dedupeCalls, 1);

		let retryCalls = 0;
		const retryFetcher = () => {
			retryCalls += 1;
			return Promise.resolve(
				retryCalls === 1
					? new Response("", { status: 503 })
					: Response.json(packPayload(third, release)),
			);
		};
		await assert.rejects(
			loadRecipePack(third.id, release, { fetcher: retryFetcher }),
		);
		assert.equal(
			(await loadRecipePack(third.id, release, { fetcher: retryFetcher })).id,
			third.id,
		);
		assert.equal(retryCalls, 2);
		await assert.rejects(
			loadRecipePack(third.id, nextQuarantinedReleaseSha(), {
				fetcher: retryFetcher,
			}),
			{ code: "RECIPE_RELEASE_MISMATCH" },
		);
		assert.equal(retryCalls, 3);
	});

	it("loads collection packs with bounded concurrency, stops on errors or aborts without stale progress, and formats collection labels", async () => {
		// Deterministic deferred-promise concurrency test (no wall-clock sleeps).
		const concRelease = nextQuarantinedReleaseSha();
		const chosen = data.recipes.slice(0, 9);
		let open = 0;
		let peak = 0;
		const progress: [number, number][] = [];
		const pending: { id: string; resolve: () => void }[] = [];

		const concFetcher = (input: string | URL | Request) => {
			open += 1;
			peak = Math.max(peak, open);
			const id = extractPackId(input);
			const recipe = chosen.find((item) => item.id === id);
			const gate = createDeferred<Response>();
			pending.push({
				id,
				resolve: () => {
					open -= 1;
					gate.resolve(Response.json(packPayload(recipe, concRelease)));
				},
			});
			return gate.promise;
		};

		const loadingAll = loadPacksWithOptions<{ id: string }>(
			chosen.map((recipe) => recipe.id),
			(id: string) => loadRecipePack(id, concRelease, { fetcher: concFetcher }),
			{
				concurrency: 3,
				onProgress: (loaded: number, total: number) =>
					progress.push([loaded, total]),
			},
		);

		const drainPending = async (): Promise<void> => {
			await Promise.resolve();
			const next = pending.shift();
			if (!next) return;
			assert.ok(open <= 3);
			next.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await drainPending();
		};
		await drainPending();

		const loadedInOrder = await loadingAll;
		assert.deepEqual(
			loadedInOrder.map((recipe: { id: string }) => recipe.id),
			chosen.map((recipe) => recipe.id),
		);
		assert.equal(peak, 3);
		assert.deepEqual(
			progress,
			chosen.map((_, index) => [index + 1, chosen.length]),
		);

		// Stops starting downloads after first failure.
		const stopRelease = nextQuarantinedReleaseSha();
		const stopChosen = data.recipes.slice(0, 8);
		const stopRequested: string[] = [];
		const stopFetcher = (input: string | URL | Request) => {
			stopRequested.push(String(input));
			if (stopRequested.length === 2) {
				return Promise.resolve(new Response("", { status: 503 }));
			}
			const id = extractPackId(input);
			const recipe = stopChosen.find((item) => item.id === id);
			return Promise.resolve(Response.json(packPayload(recipe, stopRelease)));
		};
		await assert.rejects(
			loadRecipePacks(
				stopChosen.map((recipe) => recipe.id),
				(id: string) =>
					loadRecipePack(id, stopRelease, { fetcher: stopFetcher }),
				{ concurrency: 1 },
			),
			/could not be loaded/u,
		);
		assert.equal(stopRequested.length, 2);

		// Reports no progress after failure even when in-flight deferred fetches settle later.
		const lateRelease = nextQuarantinedReleaseSha();
		const lateChosen = data.recipes.slice(0, 4);
		const lateRequested: string[] = [];
		const lateProgress: [number, number][] = [];
		const inFlight = new Map<
			string,
			ReturnType<typeof createDeferred<Response>>
		>();
		const lateFetcher = (input: string | URL | Request) => {
			lateRequested.push(String(input));
			const id = extractPackId(input);
			if (id === lateChosen[0]?.id) {
				return Promise.resolve(new Response("", { status: 503 }));
			}
			const deferred = createDeferred<Response>();
			inFlight.set(id, deferred);
			return deferred.promise;
		};
		await assert.rejects(
			loadPacksWithOptions(
				lateChosen.map((recipe) => recipe.id),
				(id: string) =>
					loadRecipePack(id, lateRelease, { fetcher: lateFetcher }),
				{
					concurrency: 3,
					onProgress: (loaded: number, total: number) =>
						lateProgress.push([loaded, total]),
				},
			),
			/could not be loaded/u,
		);
		for (const recipe of lateChosen.slice(1, 3)) {
			inFlight
				.get(recipe.id)
				?.resolve(Response.json(packPayload(recipe, lateRelease)));
		}
		await Promise.all(
			lateChosen
				.slice(1, 3)
				.map((recipe) =>
					loadRecipePack(recipe.id, lateRelease, { fetcher: lateFetcher }),
				),
		);
		await Promise.resolve();
		assert.deepEqual(lateProgress, []);
		assert.equal(lateRequested.length, 3);

		// Aborted collection print starts no more downloads and reports no progress.
		const abortRelease = nextQuarantinedReleaseSha();
		const abortChosen = data.recipes.slice(0, 4);
		const abortRequested: string[] = [];
		const abortProgress: [number, number][] = [];
		const controller = new AbortController();
		const abortFetcher = (input: string | URL | Request) => {
			abortRequested.push(String(input));
			const id = extractPackId(input);
			controller.abort();
			const recipe = abortChosen.find((item) => item.id === id);
			return Promise.resolve(Response.json(packPayload(recipe, abortRelease)));
		};
		await assert.rejects(
			loadPacksWithOptions(
				abortChosen.map((recipe) => recipe.id),
				(id: string) =>
					loadRecipePack(id, abortRelease, { fetcher: abortFetcher }),
				{
					concurrency: 1,
					signal: controller.signal,
					onProgress: (loaded: number, total: number) =>
						abortProgress.push([loaded, total]),
				},
			),
			{ name: "AbortError" },
		);
		assert.equal(abortRequested.length, 1);
		assert.deepEqual(abortProgress, []);

		// loadCollection words & already-aborted short-circuit.
		const loadIndex = (id: string) => Promise.resolve({ id });
		const meals = data.recipes.filter((recipe) => recipe.type === "meal");
		const mealMessages: string[] = [];
		const loadedMeals = await loadCollection(data.recipes, "meal", loadIndex, {
			onMessage: (text: string) => mealMessages.push(text),
		});
		assert.deepEqual(
			loadedMeals.map((recipe: { id: string }) => recipe.id),
			meals.map((recipe) => recipe.id),
		);
		assert.equal(
			mealMessages[0],
			`Loading ${meals.length} meals for printing…`,
		);
		assert.equal(
			mealMessages.at(-1),
			`Loading meals for printing: ${meals.length} of ${meals.length}…`,
		);
		assert.equal(mealMessages.length, meals.length + 1);

		const smoothies = data.recipes.filter(
			(recipe) => recipe.type === "smoothie",
		);
		const smoothieMessages: string[] = [];
		const loadedSmoothies = await loadCollection(
			data.recipes,
			"smoothie",
			loadIndex,
			{ onMessage: (text: string) => smoothieMessages.push(text) },
		);
		assert.deepEqual(
			loadedSmoothies.map((recipe: { id: string }) => recipe.id),
			smoothies.map((recipe) => recipe.id),
		);
		assert.deepEqual(smoothieMessages.slice(0, 2), [
			`Loading ${smoothies.length} smoothies for printing…`,
			`Loading smoothies for printing: 1 of ${smoothies.length}…`,
		]);

		const stopped = new AbortController();
		stopped.abort();
		const stoppedMessages: string[] = [];
		const stoppedRequests: string[] = [];
		await assert.rejects(
			loadCollection(
				data.recipes,
				"smoothie",
				(id: string) => {
					stoppedRequests.push(id);
					return loadIndex(id);
				},
				{
					signal: stopped.signal,
					onMessage: (text: string) => stoppedMessages.push(text),
				},
			),
			{ name: "AbortError" },
		);
		assert.deepEqual(stoppedMessages, []);
		assert.deepEqual(stoppedRequests, []);
	});
});
