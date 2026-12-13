import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { describe, it, onTestFinished } from "vitest";
import {
	loadCollection,
	loadRecipePacks,
} from "../../src/components/recipes/recipe-collection-print.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import type { DownloadPorts } from "../../src/components/recipes/recipe-download.ts";
import { recipeDocument } from "../../src/components/recipes/recipe-export.ts";
import type { RecipeFailureCategory } from "../../src/components/recipes/recipe-failures.ts";
import {
	madeDate,
	madeDateFor,
	madeDateLabel,
	readMadeRecipes,
	watchMadeRecipes,
	writeMadeRecipe,
} from "../../src/components/recipes/recipe-made.ts";
import {
	clearLegacyRedirect,
	collectionReturn,
	markLegacyRedirect,
	takeLegacyRedirect,
} from "../../src/components/recipes/recipe-navigation.ts";
import {
	listSavedRecipes,
	type RecipeStoragePorts,
	type RecipeWorker,
} from "../../src/components/recipes/recipe-offline.ts";
import type { RecipeStorageRequest } from "../../src/components/recipes/recipe-offline-protocol.ts";
import {
	pageRelease,
	saveRecipeOffline,
} from "../../src/components/recipes/recipe-offline-save.ts";
import {
	createRecipePackLoader,
	RecipePackError,
	type RecipePackFailure,
} from "../../src/components/recipes/recipe-pack.ts";
import {
	createRecipePrintSession,
	type PrintPorts,
} from "../../src/components/recipes/recipe-print-session.ts";
import { unitPreference } from "../../src/components/recipes/recipe-settings.ts";
import type { StoragePorts } from "../../src/components/recipes/recipe-storage.ts";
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
} from "../../src/components/recipes/safari-print.ts";
import type {
	RecipeIndexEntry,
	SettingsInput,
} from "../../src/components/recipes/types.ts";
import {
	readRecipePreferences,
	writeRecipePreferences,
} from "../../src/components/recipes/unit-preference.ts";
import type { KeyValueStore } from "../../src/lib/ports.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import {
	blockedStore,
	createFakeTime,
	memoryStore,
	settle,
} from "../support/fake-ports.ts";

const data = loadRecipeLibrary();
const SITE = "https://www.jsolly.com";
const PACK_PATH = /^\/recipes\/data\/packs\/(?<id>[^/]+)\.json$/u;

// The storage keys docs/recipes.md documents; changing one loses readers' records.
const SETTINGS_KEY = "recipes-settings-v1";
const MADE_KEY = "recipes-made-v1";
const LEGACY_REDIRECT_KEY = "recipes-legacy-redirect";
const PRINT_FAILED =
	"Printing could not open. Use your browser’s Print command.";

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

function releaseId(id: string): ReleaseId {
	if (!isReleaseId(id)) throw new Error(`${id} is not a release id`);
	return id;
}

const RELEASE = releaseId("1".repeat(40));
const OTHER_RELEASE = releaseId("2".repeat(40));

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

/** Storage ports over `storage` that keep the category of each reported failure. */
function storagePorts(storage: KeyValueStore) {
	const reported: RecipeFailureCategory[] = [];
	const ports: StoragePorts = {
		storage,
		reportFailure: (category) => {
			reported.push(category);
		},
	};
	return { ports, reported };
}

/** The JSON value stored under `key`, or null when there is none. */
function storedJSON(storage: KeyValueStore, key: string): unknown {
	const raw = storage.getItem(key);
	return raw === null ? null : JSON.parse(raw);
}

/** The recipe id a pack request names. */
function packId(url: string): string {
	const { id } = PACK_PATH.exec(url)?.groups ?? {};
	if (id === undefined) throw new Error(`Not a pack request: ${url}`);
	return id;
}

/** A recipe pack as the build publishes it for `release`. */
function packOf(recipe: unknown, release: ReleaseId = RELEASE) {
	return { schemaVersion: 1, releaseId: release, recipe };
}

/** Pack downloads answered by `respond`, with timers that never fire unless a test moves them. */
function packPorts(
	respond: (url: string, init: RequestInit) => Promise<Response>,
): DownloadPorts {
	return { fetch: respond, timers: createFakeTime() };
}

/** Answers each pack request with the published recipe it names, from `recipes`. */
function servePacks(
	recipes: readonly { readonly id: string }[],
	release: ReleaseId = RELEASE,
): (url: string) => Promise<Response> {
	return (url) => {
		const recipe = recipes.find(({ id }) => id === packId(url));
		if (!recipe) throw new Error(`No pack for ${url}`);
		return Promise.resolve(Response.json(packOf(recipe, release)));
	};
}

/** A validator for assert.throws/rejects that accepts only this pack failure. */
const failsWith =
	(code: RecipePackFailure) =>
	(error: unknown): boolean =>
		error instanceof RecipePackError && error.code === code;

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
			readRecipeURL(new URL("/recipes/?servings=lots", SITE), SAMPLE_RECIPES, {
				servings: 8,
			}).servings,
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

	it("collectionHref throws on an unknown collection", () => {
		assert.throws(
			() => collectionHref("unknown", { servings: 4, units: "us" }, []),
			/Unknown recipe collection: unknown/u,
		);
	});
});

describe("Safari print handoff", () => {
	it("generates Safari print handoff links for installed iOS/iPadOS apps and scopes collection side overrides", () => {
		const iphone = {
			userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0_1 like Mac OS X)",
			platform: "iPhone",
			maxTouchPoints: 5,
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
			needsSafariPrint(
				{
					userAgent: "Mozilla/5.0 (iPad; CPU OS 27_0 like Mac OS X)",
					platform: "iPad",
					maxTouchPoints: 5,
					standalone: true,
				},
				false,
			),
			true,
		);
		const desktopSafari = {
			userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
			platform: "MacIntel",
		};
		assert.equal(
			needsSafariPrint({ ...desktopSafari, maxTouchPoints: 5 }, true),
			true,
		);
		assert.equal(
			needsSafariPrint({ ...desktopSafari, maxTouchPoints: 0 }, true),
			false,
		);
		assert.equal(
			needsSafariPrint(
				{
					userAgent: "Mozilla/5.0 (Linux; Android 16)",
					platform: "Linux armv8l",
					maxTouchPoints: 5,
					standalone: true,
				},
				true,
			),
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
});

describe("stored preferences", () => {
	it("persists unit and side preferences while retiring keto switches and preserving unrelated fields", () => {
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
		const store = memoryStore({ [SETTINGS_KEY]: JSON.stringify(prior) });
		const { ports, reported } = storagePorts(store);

		writeRecipePreferences(SIDE_RECIPE, { ...prior, units: "grams" }, ports);
		assert.equal(readRecipePreferences(SIDE_RECIPE, ports).units, "grams");
		assert.deepEqual(storedJSON(store, SETTINGS_KEY), {
			...prior,
			units: "grams",
			filters: { ingredientChoice: ["hemp"], proteinChoice: ["fish"] },
		});

		store.setItem(
			SETTINGS_KEY,
			JSON.stringify({
				units: "metric",
				familyChoice: { otherRecipe: "rice", bowl: "naan" },
			}),
		);
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, ports), {
			units: "metric",
			side: "",
			servings: 4,
			familyDiners: 0,
		});

		store.setItem(
			SETTINGS_KEY,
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
		assert.equal(writeRecipePreferences(SIDE_RECIPE, sharedMeal, ports), true);
		assert.deepEqual(storedJSON(store, SETTINGS_KEY), {
			servings: 4,
			units: "grams",
			familyDiners: 2,
			filters: { proteinChoice: ["fish"] },
			familyChoice: { otherRecipe: "rice", bowl: "pita" },
			appliancesOnHand: { Oven: 2 },
		});
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, ports), {
			units: "grams",
			side: "pita",
			servings: 4,
			familyDiners: 2,
		});
		assert.equal(
			writeRecipePreferences(
				SIDE_RECIPE,
				{ ...sharedMeal, familyDiners: 0, familyChoice: {} },
				ports,
			),
			true,
		);
		assert.deepEqual(storedJSON(store, SETTINGS_KEY), {
			servings: 4,
			units: "grams",
			familyDiners: 0,
			filters: { proteinChoice: ["fish"] },
			familyChoice: { otherRecipe: "rice" },
			appliancesOnHand: { Oven: 2 },
		});
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, ports), {
			units: "grams",
			side: "",
			servings: 4,
			familyDiners: 0,
		});
		assert.deepEqual(reported, []);
	});

	it("restores default preferences from a record that is not a JSON object, reporting it", () => {
		const defaults = { units: "us", side: "", servings: 4, familyDiners: 0 };
		for (const shape of ["{broken", "[]", '"metric"', "null"]) {
			const { ports, reported } = storagePorts(
				memoryStore({ [SETTINGS_KEY]: shape }),
			);
			assert.deepEqual(
				readRecipePreferences(SIDE_RECIPE, ports),
				defaults,
				shape,
			);
			assert.deepEqual(reported, ["recipe-storage-read"], shape);
		}
	});

	it("replaces a malformed preference record on the next save, reporting the record it discards", () => {
		const store = memoryStore({ [SETTINGS_KEY]: "{broken" });
		const { ports, reported } = storagePorts(store);
		assert.equal(
			writeRecipePreferences(SIDE_RECIPE, { units: "grams" }, ports),
			true,
		);
		assert.deepEqual(storedJSON(store, SETTINGS_KEY), {
			units: "grams",
			servings: 4,
			familyDiners: 0,
			familyChoice: {},
		});
		assert.deepEqual(reported, ["recipe-storage-read"]);
	});

	it("restores defaults and saves nothing where the browser blocks storage, reporting both", () => {
		const { ports, reported } = storagePorts(blockedStore);
		assert.deepEqual(readRecipePreferences(SIDE_RECIPE, ports), {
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
				ports,
			),
			false,
		);
		assert.deepEqual(reported, ["recipe-storage-read", "recipe-storage-write"]);
	});

	it("never overwrites a preference record the browser refuses to read", () => {
		const saved = JSON.stringify({
			units: "metric",
			familyChoice: { other: "rice" },
		});
		const kept = memoryStore({ [SETTINGS_KEY]: saved });
		const { ports, reported } = storagePorts({
			getItem: () => {
				throw new DOMException("The operation is insecure.", "SecurityError");
			},
			setItem: (key, value) => kept.setItem(key, value),
			removeItem: (key) => kept.removeItem(key),
		});
		assert.equal(
			writeRecipePreferences(SIDE_RECIPE, { units: "grams" }, ports),
			false,
		);
		assert.equal(kept.getItem(SETTINGS_KEY), saved);
		assert.deepEqual(reported, ["recipe-storage-write"]);
	});
});

describe("made-recipe log", () => {
	it("records and clears made dates, keeping every other recipe's mark", () => {
		const store = memoryStore();
		const { ports, reported } = storagePorts(store);
		assert.deepEqual(readMadeRecipes(ports), {});
		assert.equal(writeMadeRecipe("lemon-salmon", "2026-10-20", ports), true);
		assert.equal(
			writeMadeRecipe("greek-turkey-patties", "2026-10-24", ports),
			true,
		);
		assert.equal(writeMadeRecipe("lemon-salmon", "2026-10-24", ports), true);
		assert.deepEqual(readMadeRecipes(ports), {
			"lemon-salmon": "2026-10-24",
			"greek-turkey-patties": "2026-10-24",
		});
		assert.equal(writeMadeRecipe("lemon-salmon", "", ports), true);
		assert.deepEqual(storedJSON(store, MADE_KEY), {
			"greek-turkey-patties": "2026-10-24",
		});
		assert.deepEqual(reported, []);
	});

	it("dates a mark by the local calendar day and labels only real dates", () => {
		assert.equal(madeDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
		assert.equal(madeDate(new Date(2026, 11, 31, 0, 0)), "2026-12-31");
		assert.equal(madeDateLabel("2026-10-24"), "Oct 24, 2026");
		for (const invalid of [
			"2026-02-30",
			"2026-13-01",
			"0050-03-01",
			"24/10/2026",
			"",
		]) {
			assert.equal(madeDateLabel(invalid), "", invalid);
		}
	});

	it("keeps a mark for a recipe id named like an Object property", () => {
		const store = memoryStore();
		const { ports, reported } = storagePorts(store);
		for (const id of ["__proto__", "constructor", "toString"]) {
			assert.equal(writeMadeRecipe(id, "2026-10-24", ports), true, id);
		}
		const expected = JSON.parse(
			'{"__proto__":"2026-10-24","constructor":"2026-10-24","toString":"2026-10-24"}',
		);
		assert.deepEqual(storedJSON(store, MADE_KEY), expected);
		const made = readMadeRecipes(ports);
		for (const id of ["__proto__", "constructor", "toString"]) {
			assert.equal(madeDateFor(made, id), "2026-10-24", id);
		}
		assert.equal(writeMadeRecipe("__proto__", "", ports), true);
		assert.deepEqual(
			storedJSON(store, MADE_KEY),
			JSON.parse('{"constructor":"2026-10-24","toString":"2026-10-24"}'),
		);
		assert.deepEqual(reported, []);
	});

	it("reports and drops stored marks that are not real dates, and reads only the record's own entries", () => {
		const { ports, reported } = storagePorts(
			memoryStore({
				[MADE_KEY]: JSON.stringify({
					salmon: "2026-10-24",
					patties: "2026-02-30",
					frittata: 3,
					soup: null,
				}),
			}),
		);
		const made = readMadeRecipes(ports);
		assert.deepEqual(made, { salmon: "2026-10-24" });
		assert.equal(madeDateFor(made, "salmon"), "2026-10-24");
		for (const id of ["patties", "constructor", "toString"]) {
			assert.equal(madeDateFor(made, id), "", id);
		}
		assert.deepEqual(reported, ["recipe-storage-read"]);
	});

	it("drops stored marks that are not real dates when marking another recipe, reporting them", () => {
		const store = memoryStore({
			[MADE_KEY]: JSON.stringify({
				salmon: "2026-10-24",
				patties: "2026-02-30",
				soup: null,
			}),
		});
		const { ports, reported } = storagePorts(store);
		assert.equal(writeMadeRecipe("frittata", "2026-10-25", ports), true);
		assert.deepEqual(storedJSON(store, MADE_KEY), {
			salmon: "2026-10-24",
			frittata: "2026-10-25",
		});
		assert.deepEqual(reported, ["recipe-storage-read"]);
	});

	it("reads a made record that is not a JSON object as no marks, reporting it", () => {
		for (const shape of ["{not json", "[]", '"made"', "null"]) {
			const { ports, reported } = storagePorts(
				memoryStore({ [MADE_KEY]: shape }),
			);
			assert.deepEqual(readMadeRecipes(ports), {}, shape);
			assert.deepEqual(reported, ["recipe-storage-read"], shape);
		}
	});

	it("replaces a malformed made record on the next mark, reporting the record it discards", () => {
		for (const shape of ["{not json", "[]", '"made"', "null"]) {
			const malformed = memoryStore({ [MADE_KEY]: shape });
			const { ports, reported } = storagePorts(malformed);
			assert.equal(writeMadeRecipe("salmon", "2026-10-24", ports), true, shape);
			assert.deepEqual(
				storedJSON(malformed, MADE_KEY),
				{ salmon: "2026-10-24" },
				shape,
			);
			assert.deepEqual(reported, ["recipe-storage-read"], shape);
		}
	});

	it("shows no marks and saves none where the browser blocks storage, reporting both", () => {
		const { ports, reported } = storagePorts(blockedStore);
		assert.deepEqual(readMadeRecipes(ports), {});
		assert.equal(writeMadeRecipe("salmon", "2026-10-24", ports), false);
		assert.deepEqual(reported, ["recipe-storage-read", "recipe-storage-write"]);
	});

	it("never overwrites a made record the browser refuses to read", () => {
		const kept = memoryStore({
			[MADE_KEY]: JSON.stringify({ patties: "2026-10-20" }),
		});
		const { ports, reported } = storagePorts({
			getItem: () => {
				throw new DOMException("The operation is insecure.", "SecurityError");
			},
			setItem: (key, value) => kept.setItem(key, value),
			removeItem: (key) => kept.removeItem(key),
		});
		assert.equal(writeMadeRecipe("salmon", "2026-10-24", ports), false);
		assert.deepEqual(storedJSON(kept, MADE_KEY), { patties: "2026-10-20" });
		assert.deepEqual(reported, ["recipe-storage-write"]);
	});

	it("keeps the stored record and reports when the browser refuses to save a mark", () => {
		const saved = JSON.stringify({ patties: "2026-10-20" });
		const kept = memoryStore({ [MADE_KEY]: saved });
		const { ports, reported } = storagePorts({
			getItem: (key) => kept.getItem(key),
			setItem: () => {
				throw new DOMException(
					"The quota has been exceeded.",
					"QuotaExceededError",
				);
			},
			removeItem: (key) => kept.removeItem(key),
		});
		assert.equal(writeMadeRecipe("salmon", "2026-10-24", ports), false);
		assert.equal(kept.getItem(MADE_KEY), saved);
		assert.deepEqual(reported, ["recipe-storage-write"]);
	});

	it("writeMadeRecipe rejects invalid calendar dates instead of persisting them", () => {
		const storage = memoryStore();
		assert.equal(
			writeMadeRecipe(
				"lemon-salmon",
				"2026-02-30",
				storagePorts(storage).ports,
			),
			false,
		);
		assert.equal(storage.getItem(MADE_KEY), null);

		const saved = JSON.stringify({ "lemon-salmon": "2026-10-24" });
		const existing = memoryStore({ [MADE_KEY]: saved });
		const { ports, reported } = storagePorts(existing);
		for (const invalid of ["2026-02-30", "2026-13-01", "24/10/2026", "today"]) {
			assert.equal(writeMadeRecipe("lemon-salmon", invalid, ports), false);
		}
		assert.equal(existing.getItem(MADE_KEY), saved);
		assert.deepEqual(reported, []);
	});

	it("re-reads made marks when another tab saves them, Back restores the page, or the tab shows again", () => {
		const dom = new JSDOM("<!doctype html><title>Recipe</title>", {
			pretendToBeVisual: true,
		});
		onTestFinished(() => dom.window.close());
		const { window } = dom;
		const changes: string[] = [];
		const stop = watchMadeRecipes(() => changes.push("changed"), {
			window,
			document: window.document,
		});
		const storage = (key: string | null) =>
			window.dispatchEvent(new window.StorageEvent("storage", { key }));
		const pageShow = (persisted: boolean) =>
			window.dispatchEvent(
				new window.PageTransitionEvent("pageshow", { persisted }),
			);
		const shown = () =>
			window.document.dispatchEvent(new window.Event("visibilitychange"));

		storage(MADE_KEY);
		storage(SETTINGS_KEY);
		storage(null);
		pageShow(false);
		pageShow(true);
		shown();
		assert.equal(changes.length, 4);

		stop();
		storage(MADE_KEY);
		pageShow(true);
		shown();
		assert.equal(changes.length, 4);
	});

	it("ignores a tab that becomes hidden", () => {
		const { window } = new JSDOM("<!doctype html><title>Recipe</title>");
		onTestFinished(() => window.close());
		const visibilityState: DocumentVisibilityState = "hidden";
		const hidden = Object.assign(new EventTarget(), { visibilityState });
		let changes = 0;
		const stop = watchMadeRecipes(
			() => {
				changes += 1;
			},
			{ window, document: hidden },
		);
		hidden.dispatchEvent(new Event("visibilitychange"));
		stop();
		assert.equal(changes, 0);
	});
});

describe("navigation return", () => {
	it("validates collection return URLs", () => {
		const current = new URL("/recipes/salmon/", "https://example.test");
		current.searchParams.set("servings", "6");
		current.searchParams.set("units", "metric");

		assert.equal(
			collectionReturn(
				null,
				"https://example.test/recipes/meals/?units=metric#meal-results",
				current,
				"meal",
			),
			"/recipes/meals/?units=metric#meal-results",
		);
		assert.equal(
			collectionReturn(
				{ recipeReturn: "/recipes/meals/?units=grams" },
				current.href,
				current,
				"meal",
			),
			"/recipes/meals/?units=grams",
		);
		assert.equal(
			collectionReturn(null, "https://example.test/recipes/", current, "meal"),
			"/recipes/",
		);
		assert.equal(
			collectionReturn(
				{ recipeReturn: "/recipes/saved/?collection=smoothie" },
				"",
				current,
				"meal",
			),
			"/recipes/saved/?collection=smoothie",
		);
		assert.equal(
			collectionReturn(
				null,
				"https://example.test/recipes/saved/",
				current,
				"smoothie",
			),
			"/recipes/saved/",
		);
		for (const rejected of [
			"",
			"https://foreign.test/recipes/meals/",
			"javascript:alert(1)",
			"https://example.test/about/",
			"https://example.test/recipes/smoothies/",
			"http://[::1",
		]) {
			assert.equal(collectionReturn(null, rejected, current, "meal"), "");
		}
		for (const state of [
			{ recipeReturn: "//foreign.test/recipes/meals/" },
			{ recipeReturn: 7 },
			"recipeReturn",
		]) {
			assert.equal(collectionReturn(state, "", current, "meal"), "");
		}
	});

	it("consumes or clears legacy redirect marks, reporting refused storage", () => {
		const session = memoryStore();
		const { ports, reported } = storagePorts(session);
		markLegacyRedirect("salmon", ports);
		assert.equal(session.getItem(LEGACY_REDIRECT_KEY), "salmon");
		assert.equal(takeLegacyRedirect("frittata", ports), false);
		assert.equal(takeLegacyRedirect("salmon", ports), true);
		assert.equal(takeLegacyRedirect("salmon", ports), false);
		markLegacyRedirect("salmon", ports);
		clearLegacyRedirect(ports);
		assert.equal(takeLegacyRedirect("salmon", ports), false);
		assert.deepEqual(reported, []);

		const blocked = storagePorts(blockedStore);
		markLegacyRedirect("salmon", blocked.ports);
		assert.equal(takeLegacyRedirect("salmon", blocked.ports), false);
		clearLegacyRedirect(blocked.ports);
		assert.deepEqual(blocked.reported, [
			"recipe-storage-write",
			"recipe-storage-read",
			"recipe-storage-write",
		]);
	});
});

describe("browser print session", () => {
	/** A page whose print dialog records the document's mark at the moment it opens. */
	function printPage(initialMark: string | null = null) {
		const dom = new JSDOM("<!doctype html><title>Recipes</title>");
		onTestFinished(() => dom.window.close());
		const root = dom.window.document.documentElement;
		if (initialMark !== null)
			root.setAttribute("data-recipe-print", initialMark);
		const events = new EventTarget();
		const dialogs: (string | null)[] = [];
		const failures: { category: RecipeFailureCategory; cause: unknown }[] = [];
		let refusal: Error | null = null;
		const ports: PrintPorts = {
			root,
			window: {
				print: () => {
					if (refusal) throw refusal;
					dialogs.push(root.getAttribute("data-recipe-print"));
				},
				addEventListener: (type, listener) =>
					events.addEventListener(type, listener),
				removeEventListener: (type, listener) =>
					events.removeEventListener(type, listener),
			},
			reportFailure: (category, _message, cause) => {
				failures.push({ category, cause });
			},
		};
		return {
			ports,
			dialogs,
			failures,
			mark: () => root.getAttribute("data-recipe-print"),
			fire: (type: "beforeprint" | "afterprint") =>
				events.dispatchEvent(new Event(type)),
			/** From now on the print dialog throws `error`, as a blocked browser's does. */
			refuse: (error: Error) => {
				refusal = error;
			},
		};
	}

	it("marks the document for the browser's own print command and restores the prior mark", () => {
		const { ports, mark, fire } = printPage("library");
		const calls: string[] = [];
		const session = createRecipePrintSession(ports, {
			prepared: () => calls.push("prepared"),
			restored: () => calls.push("restored"),
		});
		const stop = session.listen();
		fire("beforeprint");
		const during = mark();
		fire("afterprint");
		const after = mark();
		stop();
		fire("beforeprint");
		assert.deepEqual(
			{ during, after, afterStop: mark(), calls },
			{
				during: "recipe",
				after: "library",
				afterStop: "library",
				calls: ["prepared", "restored", "restored"],
			},
		);

		const unmarked = printPage();
		const twice = createRecipePrintSession(unmarked.ports);
		twice.prepare();
		twice.prepare();
		const preparedMark = unmarked.mark();
		twice.restore();
		assert.deepEqual(
			{ during: preparedMark, after: unmarked.mark() },
			{ during: "recipe", after: null },
		);
	});

	it("prints once the island settles, and reports a browser that cannot print", async () => {
		const { ports, refuse, dialogs, failures, mark } = printPage();
		const steps: string[] = [];
		const session = createRecipePrintSession(ports, {
			prepared: () => steps.push("prepared"),
			restored: () => steps.push("restored"),
		});
		const printed = await session.print(() => {
			steps.push("settled");
			return Promise.resolve();
		});
		session.restore();
		const refusal = new Error("printing blocked");
		refuse(refusal);
		const failed = await session.print();
		assert.deepEqual(
			{ printed, failed, after: mark(), steps, dialogs, failures },
			{
				printed: "",
				failed: PRINT_FAILED,
				after: null,
				steps: ["prepared", "settled", "restored", "prepared", "restored"],
				dialogs: ["recipe"],
				failures: [{ category: "recipe-print", cause: refusal }],
			},
		);
	});

	for (const failure of ["prepare", "settle"] as const) {
		it(`restores the prior mark and reports when the ${failure} step fails`, async () => {
			const { ports, dialogs, failures, mark } = printPage("library");
			const cause = new Error(`${failure} failed`);
			let preparations = 0;
			let restores = 0;
			const session = createRecipePrintSession(ports, {
				prepared: () => {
					preparations += 1;
					if (preparations === 1 && failure === "prepare") throw cause;
				},
				restored: () => {
					restores += 1;
				},
			});
			const result = await session.print(() =>
				failure === "settle" ? Promise.reject(cause) : Promise.resolve(),
			);
			assert.deepEqual(
				{ result, mark: mark(), restores, dialogs, failures },
				{
					result: PRINT_FAILED,
					mark: "library",
					restores: 1,
					dialogs: [],
					failures: [{ category: "recipe-print", cause }],
				},
			);
			assert.equal(await session.print(), "");
			assert.deepEqual(dialogs, ["recipe"]);
			session.restore();
			assert.equal(mark(), "library");
		});
	}
});

describe("recipe packs and collection print loader", () => {
	it("loads every published recipe from its release's pack, as the page would render it", async () => {
		const requests: { url: string; release: string | null }[] = [];
		const load = createRecipePackLoader(
			packPorts((url, init) => {
				requests.push({
					url,
					release: new Headers(init.headers).get("X-Recipe-Release"),
				});
				return servePacks(data.recipes)(url);
			}),
			RELEASE,
		);
		for (const recipe of data.recipes) {
			// biome-ignore lint/performance/noAwaitInLoops: one pack at a time keeps the requests in recipe order.
			const restored = await load(recipe.id);
			assert.ok(
				restored.calculation.rows.every((row) =>
					restored.ingredients.some(
						(ingredient) => ingredient.id === row.ingredientId,
					),
				),
			);
			assert.equal("recipes" in restored.calculation, false);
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
		assert.deepEqual(
			requests,
			data.recipes.map(({ id }) => ({
				url: `/recipes/data/packs/${id}.json`,
				release: RELEASE,
			})),
		);
	});

	it("shares one request per recipe within a loader, forgets a failed one, and none across loaders", async () => {
		const [first, second] = data.recipes;
		assert.ok(first);
		assert.ok(second);
		const deferred = createDeferred<Response>();
		let calls = 0;
		const ports = packPorts(() => {
			calls += 1;
			return calls === 1
				? deferred.promise
				: servePacks(data.recipes)(`/recipes/data/packs/${first.id}.json`);
		});
		const load = createRecipePackLoader(ports, RELEASE);
		const [one, two] = [load(first.id), load(first.id)];
		deferred.resolve(Response.json(packOf(first)));
		assert.equal(await one, await two);
		assert.equal(await load(first.id), await one);
		assert.equal(calls, 1);
		assert.notEqual(
			await createRecipePackLoader(ports, RELEASE)(first.id),
			await one,
		);
		assert.equal(calls, 2);

		const responses = [
			new Response("unavailable", { status: 503 }),
			Response.json(packOf(second)),
		];
		const retrying = createRecipePackLoader(
			packPorts(() => {
				const response = responses.shift();
				if (!response) throw new Error("Unexpected pack request");
				return Promise.resolve(response);
			}),
			RELEASE,
		);
		await assert.rejects(
			retrying(second.id),
			failsWith("RECIPE_PACK_UNAVAILABLE"),
		);
		assert.equal((await retrying(second.id)).id, second.id);
		assert.equal(responses.length, 0);
	});

	it("admits only this release's pack of the requested recipe", async () => {
		const [recipe] = data.recipes;
		assert.ok(recipe);
		const answering = (response: () => Response | Promise<Response>) =>
			createRecipePackLoader(
				packPorts(() => Promise.resolve(response())),
				RELEASE,
			)(recipe.id);

		const otherRelease = answering(() =>
			Response.json(packOf(recipe, OTHER_RELEASE)),
		);
		await assert.rejects(otherRelease, failsWith("RECIPE_RELEASE_MISMATCH"));
		await assert.rejects(otherRelease, {
			message:
				"This recipe belongs to a different site version. Reload to get the current recipe.",
		});
		await assert.rejects(
			answering(() => new Response("retired", { status: 409 })),
			failsWith("RECIPE_RELEASE_MISMATCH"),
		);
		for (const pack of [
			packOf({ ...recipe, id: "another-recipe" }),
			packOf({ ...recipe, calculation: undefined }),
			packOf({ ...recipe, ingredients: [{ name: "No id" }] }),
			{ ...packOf(recipe), schemaVersion: 2 },
		]) {
			// biome-ignore lint/performance/noAwaitInLoops: each malformed pack is checked on its own.
			await assert.rejects(
				answering(() => Response.json(pack)),
				failsWith("RECIPE_PACK_INCOMPLETE"),
			);
		}
		await assert.rejects(
			answering(() => new Response("<!doctype html><title>Not JSON</title>")),
			failsWith("RECIPE_PACK_INCOMPLETE"),
		);
		await assert.rejects(
			answering(() => Promise.reject(new TypeError("Failed to fetch"))),
			failsWith("RECIPE_PACK_UNAVAILABLE"),
		);
	});

	it("aborts a pack request still pending after fifteen seconds", async () => {
		const [recipe] = data.recipes;
		assert.ok(recipe);
		const time = createFakeTime();
		const load = createRecipePackLoader(
			{
				timers: time,
				fetch: (_url, { signal }) =>
					new Promise((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason));
					}),
			},
			RELEASE,
		);
		const outcome = assert.rejects(
			load(recipe.id),
			failsWith("RECIPE_PACK_UNAVAILABLE"),
		);
		await time.advance(14_999);
		assert.equal(time.pending, 1);
		await time.advance(1);
		await outcome;
		assert.equal(time.pending, 0);
	});

	it("rejects an id that is not a recipe id without a request", async () => {
		let calls = 0;
		const load = createRecipePackLoader(
			packPorts(() => {
				calls += 1;
				return Promise.reject(new Error("Unexpected pack request"));
			}),
			RELEASE,
		);
		for (const id of ["", "../secrets", "Greek-Turkey", "a/b"]) {
			// biome-ignore lint/performance/noAwaitInLoops: each id is checked on its own.
			await assert.rejects(load(id), /Not a recipe id/u);
		}
		assert.equal(calls, 0);
	});

	it("loads collection packs with bounded concurrency, stops on errors or aborts without stale progress, and formats collection labels", async () => {
		const chosen = data.recipes.slice(0, 9);
		let open = 0;
		let peak = 0;
		const progress: [number, number][] = [];
		const pending: (() => void)[] = [];
		const load = createRecipePackLoader(
			packPorts((url) => {
				open += 1;
				peak = Math.max(peak, open);
				const gate = createDeferred<Response>();
				pending.push(() => {
					open -= 1;
					gate.resolve(servePacks(chosen)(url));
				});
				return gate.promise;
			}),
			RELEASE,
		);
		const loadingAll = loadRecipePacks(
			chosen.map((recipe) => recipe.id),
			load,
			{
				concurrency: 3,
				onProgress: (loaded, total) => progress.push([loaded, total]),
			},
		);
		await settle();
		for (let next = pending.shift(); next; next = pending.shift()) {
			assert.ok(open <= 3);
			next();
			// biome-ignore lint/performance/noAwaitInLoops: each download settles before the next is released.
			await settle();
		}
		assert.deepEqual(
			(await loadingAll).map((recipe) => recipe.id),
			chosen.map((recipe) => recipe.id),
		);
		assert.equal(peak, 3);
		assert.deepEqual(
			progress,
			chosen.map((_, index) => [index + 1, chosen.length]),
		);

		// Stops starting downloads after the first failure.
		const stopChosen = data.recipes.slice(0, 8);
		const stopRequested: string[] = [];
		await assert.rejects(
			loadRecipePacks(
				stopChosen.map((recipe) => recipe.id),
				createRecipePackLoader(
					packPorts((url) => {
						stopRequested.push(url);
						return stopRequested.length === 2
							? Promise.resolve(new Response("", { status: 503 }))
							: servePacks(stopChosen)(url);
					}),
					RELEASE,
				),
				{ concurrency: 1 },
			),
			/could not be loaded/u,
		);
		assert.equal(stopRequested.length, 2);

		// Reports no progress after failure even when in-flight downloads settle later.
		const lateChosen = data.recipes.slice(0, 4);
		const lateRequested: string[] = [];
		const lateProgress: [number, number][] = [];
		const inFlight = new Map<
			string,
			ReturnType<typeof createDeferred<Response>>
		>();
		const lateLoad = createRecipePackLoader(
			packPorts((url) => {
				lateRequested.push(url);
				const id = packId(url);
				if (id === lateChosen[0]?.id)
					return Promise.resolve(new Response("", { status: 503 }));
				const deferred = createDeferred<Response>();
				inFlight.set(id, deferred);
				return deferred.promise;
			}),
			RELEASE,
		);
		await assert.rejects(
			loadRecipePacks(
				lateChosen.map((recipe) => recipe.id),
				lateLoad,
				{
					concurrency: 3,
					onProgress: (loaded, total) => lateProgress.push([loaded, total]),
				},
			),
			/could not be loaded/u,
		);
		for (const recipe of lateChosen.slice(1, 3)) {
			inFlight.get(recipe.id)?.resolve(Response.json(packOf(recipe)));
		}
		await Promise.all(
			lateChosen.slice(1, 3).map((recipe) => lateLoad(recipe.id)),
		);
		await settle();
		assert.deepEqual(lateProgress, []);
		assert.equal(lateRequested.length, 3);

		// An aborted collection print starts no more downloads and reports no progress.
		const abortChosen = data.recipes.slice(0, 4);
		const abortRequested: string[] = [];
		const abortProgress: [number, number][] = [];
		const controller = new AbortController();
		await assert.rejects(
			loadRecipePacks(
				abortChosen.map((recipe) => recipe.id),
				createRecipePackLoader(
					packPorts((url) => {
						abortRequested.push(url);
						controller.abort();
						return servePacks(abortChosen)(url);
					}),
					RELEASE,
				),
				{
					concurrency: 1,
					signal: controller.signal,
					onProgress: (loaded, total) => abortProgress.push([loaded, total]),
				},
			),
			{ name: "AbortError" },
		);
		assert.equal(abortRequested.length, 1);
		assert.deepEqual(abortProgress, []);

		await assert.rejects(
			loadRecipePacks(["a"], () => Promise.resolve("a"), { concurrency: 0 }),
			RangeError,
		);

		// Collection words and the already-aborted short-circuit.
		const loadIndex = (id: string) => Promise.resolve({ id });
		const meals = data.recipes.filter((recipe) => recipe.type === "meal");
		const mealMessages: string[] = [];
		const loadedMeals = await loadCollection(data.recipes, "meal", loadIndex, {
			onMessage: (text) => mealMessages.push(text),
		});
		assert.deepEqual(
			loadedMeals.map((recipe) => recipe.id),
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
			{ onMessage: (text) => smoothieMessages.push(text) },
		);
		assert.deepEqual(
			loadedSmoothies.map((recipe) => recipe.id),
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
				(id) => {
					stoppedRequests.push(id);
					return loadIndex(id);
				},
				{
					signal: stopped.signal,
					onMessage: (text) => stoppedMessages.push(text),
				},
			),
			{ name: "AbortError" },
		);
		assert.deepEqual(stoppedMessages, []);
		assert.deepEqual(stoppedRequests, []);
	});
});

describe("offline recipe storage", () => {
	/** A service worker whose storage answers each request with `answer(request)`. */
	function recipeWorker(answer: (request: RecipeStorageRequest) => unknown) {
		const received: RecipeStorageRequest[] = [];
		const worker: RecipeWorker = {
			postMessage(message, transfer) {
				received.push(message);
				const [port] = transfer;
				if (!(port instanceof MessagePort))
					throw new TypeError("A storage request carries its reply port");
				port.postMessage(answer(message));
			},
		};
		return { worker, received };
	}

	const controlledBy = (
		worker: RecipeWorker,
		timers = createFakeTime(),
	): RecipeStoragePorts => ({
		container: { ready: Promise.resolve({ active: null }), controller: worker },
		timers,
	});

	it("saves a recipe through the worker that controls the page and resolves to its receipt", async () => {
		const { worker, received } = recipeWorker((request) =>
			request.type === "SAVE_RECIPE"
				? { saved: true, id: request.id, release: request.release }
				: { error: "Unexpected request" },
		);
		assert.deepEqual(
			await saveRecipeOffline(controlledBy(worker), RELEASE, "lemon-salmon"),
			{ id: "lemon-salmon", release: RELEASE },
		);
		const activeOnly: RecipeStoragePorts = {
			container: {
				ready: Promise.resolve({ active: worker }),
				controller: null,
			},
			timers: createFakeTime(),
		};
		await saveRecipeOffline(activeOnly, RELEASE, "lemon-salmon");
		assert.deepEqual(received, [
			{ type: "SAVE_RECIPE", id: "lemon-salmon", release: RELEASE },
			{ type: "SAVE_RECIPE", id: "lemon-salmon", release: RELEASE },
		]);
	});

	it("rejects a save the worker refuses or answers unreadably", async () => {
		const refusal =
			"This recipe could not be saved offline. Reconnect and reopen it to retry.";
		for (const [reply, expected] of [
			[
				{ saved: false, error: refusal },
				{ name: "RecipeStorageError", message: refusal },
			],
			[
				{ saved: true, id: "another-recipe", release: RELEASE },
				{ name: "RecipeStorageError" },
			],
			[
				{ saved: true, id: "lemon-salmon", release: OTHER_RELEASE },
				{ name: "RecipeStorageError" },
			],
			[{ recipes: [] }, { name: "RecipeStorageError" }],
			["saved", { name: "RecipeStorageError" }],
		] as const) {
			// biome-ignore lint/performance/noAwaitInLoops: each reply is checked on its own.
			await assert.rejects(
				saveRecipeOffline(
					controlledBy(recipeWorker(() => reply).worker),
					RELEASE,
					"lemon-salmon",
				),
				expected,
			);
		}
	});

	it("lists the keto recipes saved on this device, apart from those in an older pack format", async () => {
		const [published] = data.recipes;
		assert.ok(published);
		const olderSoup = {
			id: "old-soup",
			type: "meal",
			title: "Old soup",
			nutrition: {
				kcal: 300,
				protein_g: 20,
				carbs_g: 8,
				fiber_g: 4,
				net_carbs_g: 4,
			},
		};
		const pastaBake = {
			...olderSoup,
			id: "pasta-bake",
			title: "Pasta bake",
			nutrition: {
				kcal: 600,
				protein_g: 20,
				carbs_g: 70,
				fiber_g: 4,
				net_carbs_g: 66,
			},
		};
		const { worker, received } = recipeWorker(() => ({
			recipes: [
				{
					schemaVersion: 1,
					id: published.id,
					release: RELEASE,
					savedAt: 1,
					recipe: published,
				},
				{
					schemaVersion: 0,
					id: "old-soup",
					release: OTHER_RELEASE,
					savedAt: 2,
					recipe: olderSoup,
				},
				{
					schemaVersion: 0,
					id: "pasta-bake",
					release: OTHER_RELEASE,
					savedAt: 3,
					recipe: pastaBake,
				},
			],
		}));
		const saved = await listSavedRecipes(controlledBy(worker));
		assert.deepEqual(
			{
				current: saved.current.map(({ id, release }) => ({ id, release })),
				older: saved.older,
			},
			{
				current: [{ id: published.id, release: RELEASE }],
				older: [{ id: "old-soup", title: "Old soup" }],
			},
		);
		const [current] = saved.current;
		assert.ok(current);
		assert.deepEqual(current.recipe, published);
		assert.deepEqual(received, [{ type: "LIST_SAVED_RECIPES" }]);

		const empty = recipeWorker(() => ({ recipes: [] }));
		assert.deepEqual(await listSavedRecipes(controlledBy(empty.worker)), {
			current: [],
			older: [],
		});
	});

	it("rejects a list the worker refuses or answers unreadably", async () => {
		const [published] = data.recipes;
		assert.ok(published);
		for (const reply of [
			{ error: "Saved recipes could not be read." },
			{ recipes: [{ id: published.id, release: RELEASE, recipe: published }] },
			{
				recipes: [
					{
						schemaVersion: 1,
						id: published.id,
						release: RELEASE,
						recipe: { ...published, id: "another-recipe" },
					},
				],
			},
			{ recipes: "none" },
			null,
		]) {
			// biome-ignore lint/performance/noAwaitInLoops: each reply is checked on its own.
			await assert.rejects(
				listSavedRecipes(controlledBy(recipeWorker(() => reply).worker)),
				{ name: "RecipeStorageError" },
			);
		}
	});

	it("fails without a service worker, when none becomes ready in 20 seconds, or when it does not answer in a minute", async () => {
		await assert.rejects(
			listSavedRecipes({ container: null, timers: createFakeTime() }),
			/unavailable in this browser/u,
		);
		await assert.rejects(
			listSavedRecipes({
				container: {
					ready: Promise.resolve({ active: null }),
					controller: null,
				},
				timers: createFakeTime(),
			}),
			/not ready/u,
		);

		const waiting = createFakeTime();
		const neverReady = assert.rejects(
			listSavedRecipes({
				container: { ready: new Promise(() => undefined), controller: null },
				timers: waiting,
			}),
			/not ready/u,
		);
		await waiting.advance(20_000);
		await neverReady;
		assert.equal(waiting.pending, 0);

		const silent = createFakeTime();
		const unanswered = assert.rejects(
			saveRecipeOffline(
				controlledBy({ postMessage: () => undefined }, silent),
				RELEASE,
				"lemon-salmon",
			),
			/did not answer SAVE_RECIPE/u,
		);
		await silent.advance(59_999);
		assert.equal(silent.pending, 1);
		await silent.advance(1);
		await unanswered;
		assert.equal(silent.pending, 0);
	});

	it("reads the page's release from the site update notice, and fails on a page without one", () => {
		const page = (body: string) => {
			const dom = new JSDOM(`<!doctype html><body>${body}</body>`);
			onTestFinished(() => dom.window.close());
			return dom.window.document;
		};
		assert.equal(
			pageRelease(
				page(
					`<aside id="site-update-notice" data-release="${RELEASE}" hidden></aside>`,
				),
			),
			RELEASE,
		);
		for (const body of [
			"",
			'<aside id="site-update-notice" hidden></aside>',
			'<aside id="site-update-notice" data-release="main" hidden></aside>',
		]) {
			assert.throws(() => pageRelease(page(body)), /needs the page's release/u);
		}
	});
});
