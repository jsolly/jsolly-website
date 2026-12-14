// The recipe library's browsing, driven through its controller with the
// release's real downloads, fake time and a fake browser around it. The
// expected cards come from the canonical recipes; the ports are the ones the
// island binds to a browser window.
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	DEFAULT_FILTERS,
	RECIPE_BATCH_SIZE,
} from "../../src/components/recipes/constants.ts";
import { parseBrowseParams } from "../../src/components/recipes/recipe-browse.ts";
import { BrowseDownloadError } from "../../src/components/recipes/recipe-browse-download.ts";
import {
	buildBrowseLibrary,
	buildBrowseSearch,
} from "../../src/components/recipes/recipe-browse-library.server.ts";
import {
	type BrowseLibrary,
	browseLibraryPath,
} from "../../src/components/recipes/recipe-browse-library.ts";
import { parseBrowseSearch } from "../../src/components/recipes/recipe-browse-search.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import type { RecipeFailureCategory } from "../../src/components/recipes/recipe-failures.ts";
import {
	canCheck,
	canChoose,
	createLibraryController,
	DEFAULT_SETTINGS,
	type LibraryController,
	type LibraryPage,
	type LibraryPorts,
	type LibraryStart,
	type LibraryView,
	legacyRedirect,
	type NetworkConditions,
} from "../../src/components/recipes/recipe-library-controller.ts";
import {
	readLibraryVisit,
	withLibraryVisit,
} from "../../src/components/recipes/recipe-library-visit.ts";
import type { SavedRecipes } from "../../src/components/recipes/recipe-offline-protocol.ts";
import { createBrowsePage } from "../../src/components/recipes/recipe-summary.ts";
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type {
	Recipe,
	RecipeIndexEntry,
	RecipeType,
	SavedSettings,
} from "../../src/components/recipes/types.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import { createFakeTime, settle } from "../support/fake-ports.ts";

function releaseId(id: string): ReleaseId {
	if (!isReleaseId(id)) throw new Error(`${id} is not a release id`);
	return id;
}

const release = releaseId("3".repeat(40));
const { recipes } = loadRecipeLibrary();
const MEALS = recipes.filter((recipe) => recipe.type === "meal");
const SMOOTHIES = recipes.filter((recipe) => recipe.type === "smoothie");
const RECIPE_INDEX: readonly RecipeIndexEntry[] = recipes.map(
	({ id, type, familyOptions }) => ({
		id,
		type,
		familyOptions: familyOptions.map((option) => ({ id: option.id })),
	}),
);
// The release's downloads, as the build writes them and the browser admits them.
const LIBRARY = buildBrowseLibrary(recipes, release);
const SEARCH_FILE: unknown = JSON.parse(
	JSON.stringify(buildBrowseSearch(recipes, release)),
);
const SEARCH = parseBrowseSearch(SEARCH_FILE, release);
const NOTHING_SAVED: SavedRecipes = { current: [], older: [] };
const UNAVAILABLE =
	"Recipes could not be loaded. Your current results are still here.";

const ids = (view: LibraryView) => view.shown.map(({ id }) => id);
const idsOf = (list: readonly Recipe[]) => list.map(({ id }) => id);
const withFilters = (
	filters: Partial<SavedSettings["filters"]>,
): SavedSettings => ({
	...DEFAULT_SETTINGS,
	filters: { ...DEFAULT_FILTERS, ...filters },
});
const start = (overrides: Partial<LibraryStart> = {}): LibraryStart => ({
	settings: DEFAULT_SETTINGS,
	savedCollection: null,
	visit: null,
	...overrides,
});
const savedCopies = (list: readonly Recipe[]): SavedRecipes => ({
	current: list.map((recipe) => ({ id: recipe.id, release, recipe })),
	older: [],
});

/** The page RecipeExperience renders for `collection`: its first six cards, or none on the saved page. */
function libraryPage(collection: RecipeType, saved = false): LibraryPage {
	const state = parseBrowseParams(new URLSearchParams(), recipes);
	const first = createBrowsePage(
		saved ? [] : recipes,
		collection,
		state,
		release,
	);
	const { filterChoices } = createBrowsePage(
		recipes,
		collection,
		state,
		release,
	);
	return {
		collection,
		saved,
		initial: {
			...first,
			filterChoices,
			summaryURL: browseLibraryPath(release),
		},
		recipeIndex: RECIPE_INDEX,
	};
}

/**
 * A fake browser around the library: downloads answer at once with the
 * release's real artifacts unless a test holds or fails them, network
 * conditions change on demand, and every request, seed and report is kept.
 */
function fakeBrowser(conditions: Partial<NetworkConditions> = {}) {
	const time = createFakeTime();
	const asked = { library: 0, search: 0, listSaved: 0, seeds: 0 };
	const failures: { category: RecipeFailureCategory; cause: unknown }[] = [];
	const signals: AbortSignal[] = [];
	const watchers = new Set<() => void>();
	let network: NetworkConditions = {
		online: true,
		hidden: false,
		saveData: false,
		effectiveType: "4g",
		...conditions,
	};
	let library = (): Promise<BrowseLibrary> => Promise.resolve(LIBRARY);
	let saved = (): Promise<SavedRecipes> => Promise.resolve(NOTHING_SAVED);
	const ports: LibraryPorts = {
		library: () => {
			asked.library += 1;
			return library();
		},
		search: () => {
			asked.search += 1;
			return Promise.resolve(SEARCH);
		},
		listSaved: () => {
			asked.listSaved += 1;
			return saved();
		},
		browseLock: (signal, run) => {
			signals.push(signal);
			return run();
		},
		newSeed: () => {
			asked.seeds += 1;
			return `seed-${asked.seeds}`;
		},
		timers: time,
		network: {
			read: () => network,
			watch(changed) {
				watchers.add(changed);
				return () => {
					watchers.delete(changed);
				};
			},
		},
		reportFailure: (category, _message, cause) => {
			failures.push({ category, cause });
		},
	};
	return {
		ports,
		time,
		asked,
		failures,
		signals,
		answerLibrary(answer: () => Promise<BrowseLibrary>) {
			library = answer;
		},
		answerSaved(answer: () => Promise<SavedRecipes>) {
			saved = answer;
		},
		/** Holds each library download until the test answers it, in the order asked. */
		holdLibrary() {
			const held: PromiseWithResolvers<BrowseLibrary>[] = [];
			library = () => {
				const download = Promise.withResolvers<BrowseLibrary>();
				held.push(download);
				return download.promise;
			};
			return held;
		},
		setNetwork(change: Partial<NetworkConditions>) {
			network = { ...network, ...change };
			for (const changed of watchers) changed();
		},
		get watching() {
			return watchers.size;
		},
	};
}

function open(page: LibraryPage, browser: ReturnType<typeof fakeBrowser>) {
	return createLibraryController(page, browser.ports, () => undefined);
}

/** The view once nothing more is under way. */
async function settled(controller: LibraryController): Promise<LibraryView> {
	for (let turn = 0; turn < 100; turn += 1) {
		if (!controller.view.busy) return controller.view;
		// biome-ignore lint/performance/noAwaitInLoops: each turn lets the pending work move on.
		await settle();
	}
	throw new Error("The library stayed busy.");
}

function firstOf<T>(list: readonly T[], what: string): T {
	const [item] = list;
	if (item === undefined) throw new Error(`The release has no ${what}.`);
	return item;
}

const failed = (code: ConstructorParameters<typeof BrowseDownloadError>[0]) =>
	Promise.reject(new BrowseDownloadError(code));

describe("browsing the release's library", () => {
	it("shows the server's first page, then downloads the rest once idle", async () => {
		const browser = fakeBrowser();
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		assert.equal(library.view.started, true);
		assert.deepEqual(
			ids(library.view),
			idsOf(MEALS.slice(0, RECIPE_BATCH_SIZE)),
		);
		assert.equal(library.view.total, MEALS.length);
		assert.equal(library.view.hasMore, true);
		await browser.time.advance(399);
		assert.equal(
			browser.asked.library,
			0,
			"no download while the page settles",
		);
		await browser.time.advance(1);
		await settled(library);
		assert.equal(browser.asked.library, 1);
		assert.equal(await library.loadMore(), true);
		assert.deepEqual(
			ids(library.view),
			idsOf(MEALS.slice(0, 2 * RECIPE_BATCH_SIZE)),
		);
		assert.equal(browser.asked.library, 1, "the next batch is already here");
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 1, "nothing is left to download");
	});

	for (const [reason, conditions] of [
		["the reader saves data", { saveData: true }],
		["the connection is 3g", { effectiveType: "3g" }],
		["the connection is 2g", { effectiveType: "2g" }],
		["the connection is slow-2g", { effectiveType: "slow-2g" }],
		["the page is hidden", { hidden: true }],
	] as const) {
		it(`waits to download in the background while ${reason}`, async () => {
			const browser = fakeBrowser(conditions);
			const library = open(libraryPage("meal"), browser);
			await library.start(start());
			await browser.time.advance(10_000);
			assert.equal(browser.asked.library, 0);
			browser.setNetwork({
				saveData: false,
				effectiveType: "4g",
				hidden: false,
			});
			await browser.time.advance(400);
			await settled(library);
			assert.equal(browser.asked.library, 1);
			assert.equal(library.view.total, MEALS.length);
		});
	}

	it("drops a background download the page hides before it starts", async () => {
		const browser = fakeBrowser();
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		await browser.time.advance(200);
		browser.setNetwork({ hidden: true });
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 0);
		assert.equal(browser.time.pending, 0);
	});

	it("browses the reader's saved filters at once, as the canonical recipes match them", async () => {
		const browser = fakeBrowser();
		const library = open(libraryPage("meal"), browser);
		await library.start(
			start({ settings: withFilters({ vegetarianOnly: true }) }),
		);
		assert.equal(library.view.busy, true);
		const view = await settled(library);
		const vegetarian = MEALS.filter((recipe) => recipe.vegetarian);
		assert.equal(view.total, vegetarian.length);
		assert.deepEqual(ids(view), idsOf(vegetarian.slice(0, RECIPE_BATCH_SIZE)));
		assert.equal(browser.asked.library, 1);
	});

	it("searches with the release's search download only once there are words", async () => {
		const browser = fakeBrowser();
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		library.update({ query: "   " });
		await settled(library);
		assert.equal(browser.asked.search, 0);
		library.update({ query: "salmon" });
		await settled(library);
		assert.equal(browser.asked.search, 1);
		while (library.view.hasMore) {
			// biome-ignore lint/performance/noAwaitInLoops: each batch follows the last.
			assert.equal(await library.loadMore(), true);
		}
		const found = ids(library.view);
		const titled = idsOf(
			MEALS.filter(({ title }) => title.toLowerCase().includes("salmon")),
		);
		assert.ok(titled.length > 0, "the canonical meals include salmon");
		for (const id of titled) assert.ok(found.includes(id), `${id} is found`);
		assert.equal(library.view.total, found.length);
		assert.ok(found.length < MEALS.length);
	});

	it("ignores a download a newer change has superseded, and aborts its lock request", async () => {
		const browser = fakeBrowser();
		const held = browser.holdLibrary();
		const library = open(libraryPage("meal"), browser);
		await library.start(
			start({ settings: withFilters({ vegetarianOnly: true }) }),
		);
		library.update({ settings: withFilters({ proteinChoice: ["fish"] }) });
		const [first, second] = held;
		assert.ok(first && second);
		second.resolve(LIBRARY);
		const fish = MEALS.filter((recipe) => recipe.proteinType === "fish");
		assert.equal((await settled(library)).total, fish.length);
		first.resolve(LIBRARY);
		await settle();
		await settle();
		assert.equal(library.view.total, fish.length);
		assert.deepEqual(
			ids(library.view),
			idsOf(fish.slice(0, RECIPE_BATCH_SIZE)),
		);
		assert.deepEqual(
			browser.signals.map((signal) => signal.aborted),
			[true, false],
		);
	});

	it("clears saved filters that rule out every recipe in the usual kitchen", async () => {
		assert.equal(
			MEALS.some(
				(recipe) => recipe.vegetarian && recipe.proteinType === "chicken",
			),
			false,
			"no canonical meal is vegetarian chicken",
		);
		const browser = fakeBrowser();
		const library = open(libraryPage("meal"), browser);
		await library.start(
			start({
				settings: withFilters({
					vegetarianOnly: true,
					proteinChoice: ["chicken"],
				}),
			}),
		);
		const view = await settled(library);
		assert.deepEqual(view.settings.filters, DEFAULT_FILTERS);
		assert.equal(view.total, MEALS.length);
		assert.equal(browser.asked.library, 2);
	});

	it("says which filter choices can still match", async () => {
		const browser = fakeBrowser();
		const library = open(libraryPage("meal"), browser);
		const settings = withFilters({ vegetarianOnly: true });
		await library.start(start({ settings }));
		const { filterChoices } = await settled(library);
		const vegetarianProtein = MEALS.find(
			(recipe) => recipe.vegetarian,
		)?.proteinType;
		assert.ok(vegetarianProtein);
		const { filters } = settings;
		assert.equal(
			canChoose(filterChoices, filters, "proteinChoice", ["chicken"]),
			false,
		);
		assert.equal(
			canChoose(filterChoices, filters, "proteinChoice", [vegetarianProtein]),
			true,
		);
		assert.equal(canCheck(filterChoices, "vegetarianOnly"), true);
	});
});

describe("failures, as the reader is offered a way past them", () => {
	it("keeps the shown cards and retries the failed browse", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_DOWNLOAD_UNAVAILABLE"));
		const library = open(libraryPage("meal"), browser);
		await library.start(
			start({ settings: withFilters({ vegetarianOnly: true }) }),
		);
		const view = await settled(library);
		assert.deepEqual(view.failure, { message: UNAVAILABLE, remedy: "retry" });
		assert.deepEqual(ids(view), idsOf(MEALS.slice(0, RECIPE_BATCH_SIZE)));
		assert.deepEqual(
			browser.failures.map(({ category }) => category),
			["recipe-browse"],
		);
		browser.answerLibrary(() => Promise.resolve(LIBRARY));
		assert.equal(
			await library.retry(),
			false,
			"a retried first page adds no batch",
		);
		const vegetarian = MEALS.filter((recipe) => recipe.vegetarian);
		assert.equal(library.view.failure, null);
		assert.deepEqual(
			ids(library.view),
			idsOf(vegetarian.slice(0, RECIPE_BATCH_SIZE)),
		);
	});

	it("retries a failed background download as the next batch", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_LIBRARY_INCOMPLETE"));
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		await browser.time.advance(400);
		assert.deepEqual((await settled(library)).failure, {
			message: "The recipe library download is incomplete. Try again.",
			remedy: "retry",
		});
		assert.equal(
			await library.loadMore(),
			false,
			"nothing more shows while it fails",
		);
		await browser.time.advance(10_000);
		assert.equal(
			browser.asked.library,
			1,
			"a failure stops background downloads",
		);
		browser.answerLibrary(() => Promise.resolve(LIBRARY));
		assert.equal(await library.retry(), true);
		assert.deepEqual(
			ids(library.view),
			idsOf(MEALS.slice(0, 2 * RECIPE_BATCH_SIZE)),
		);
	});

	it("asks for an update once the release is outdated, whatever fails next", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_RELEASE_MISMATCH"));
		const library = open(libraryPage("meal"), browser);
		await library.start(
			start({ settings: withFilters({ vegetarianOnly: true }) }),
		);
		assert.deepEqual((await settled(library)).failure, {
			message:
				"A newer recipe library is available. Update and reload to continue.",
			remedy: "update",
		});
		browser.answerLibrary(() => Promise.reject(new Error("offline")));
		await library.retry();
		assert.deepEqual(library.view.failure, {
			message: UNAVAILABLE,
			remedy: "update",
		});
	});

	it("names a retired release's library", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_RELEASE_RETIRED"));
		const library = open(libraryPage("meal"), browser);
		await library.start(start({ settings: withFilters({ omega3: true }) }));
		assert.deepEqual((await settled(library)).failure, {
			message:
				"This recipe library version is no longer available. Update and reload to continue.",
			remedy: "update",
		});
	});
});

describe("the saved collection", () => {
	const savedMeals = MEALS.slice(0, 2);
	const savedSmoothie = SMOOTHIES.slice(0, 1);

	it("starts before the saved list answers, busy until it does", async () => {
		const browser = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		browser.answerSaved(() => listing.promise);
		const library = open(libraryPage("meal", true), browser);
		await library.start(start());
		assert.equal(library.view.started, true);
		assert.equal(library.view.busy, true);
		assert.deepEqual(library.view.shown, []);
		listing.resolve({
			...savedCopies([...savedMeals, ...savedSmoothie]),
			older: [{ id: "old-recipe", title: "Old recipe" }],
		});
		const view = await settled(library);
		assert.deepEqual(ids(view), idsOf(savedMeals));
		assert.deepEqual(view.olderSaved, [
			{ id: "old-recipe", title: "Old recipe" },
		]);
		assert.equal(
			browser.asked.library,
			0,
			"the saved view downloads no library",
		);
		assert.equal(
			library.savedRecipe(savedMeals[0]?.id ?? "")?.recipe,
			savedMeals[0],
		);
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 0);
	});

	it("opens on the collection its link names", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() =>
			Promise.resolve(savedCopies([...savedMeals, ...savedSmoothie])),
		);
		const library = open(libraryPage("meal", true), browser);
		await library.start(start({ savedCollection: "smoothie" }));
		const view = await settled(library);
		assert.equal(view.collection, "smoothie");
		assert.deepEqual(ids(view), idsOf(savedSmoothie));
	});

	it("asks the reader to retry when the saved list cannot be read", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() => Promise.reject(new Error("storage closed")));
		const library = open(libraryPage("meal", true), browser);
		await library.start(start());
		assert.deepEqual((await settled(library)).failure, {
			message:
				"Saved recipes could not be read. Retry when storage is available.",
			remedy: "retry",
		});
		assert.deepEqual(
			browser.failures.map(({ category }) => category),
			["recipe-offline"],
		);
		browser.answerSaved(() => Promise.resolve(savedCopies(savedMeals)));
		await library.retry();
		assert.deepEqual(ids(await settled(library)), idsOf(savedMeals));
	});

	it("takes over while the reader is offline and gives way when they reconnect", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() => Promise.resolve(savedCopies(savedMeals)));
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		browser.setNetwork({ online: false });
		assert.equal(library.view.saved, true);
		assert.deepEqual(ids(await settled(library)), idsOf(savedMeals));
		browser.setNetwork({ online: true });
		assert.equal(library.view.saved, false);
		const view = await settled(library);
		assert.deepEqual(ids(view), idsOf(MEALS.slice(0, RECIPE_BATCH_SIZE)));
		assert.equal(view.total, MEALS.length);
	});

	it("ignores a saved list the reader reconnected before it answered", async () => {
		const browser = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		browser.answerSaved(() => listing.promise);
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		browser.setNetwork({ online: false });
		browser.setNetwork({ online: true });
		await settled(library);
		listing.resolve(savedCopies(savedMeals));
		await settle();
		await settle();
		assert.equal(library.view.saved, false);
		assert.deepEqual(
			ids(library.view),
			idsOf(MEALS.slice(0, RECIPE_BATCH_SIZE)),
		);
	});
});

describe("shuffling", () => {
	it("reorders locally once every match is here, as a download with the same seed orders them", async () => {
		const local = fakeBrowser();
		const loaded = open(libraryPage("meal"), local);
		await loaded.start(start());
		await local.time.advance(400);
		const before = ids(await settled(loaded));
		assert.equal(await loaded.shuffle(), true);
		assert.equal(local.asked.library, 1, "a local shuffle downloads nothing");
		assert.notDeepEqual(ids(loaded.view), before);
		assert.equal(loaded.view.total, MEALS.length);

		const remote = fakeBrowser();
		const partial = open(libraryPage("meal"), remote);
		await partial.start(start());
		assert.equal(await partial.shuffle(), true);
		assert.equal(
			remote.asked.library,
			1,
			"a partial library downloads to shuffle",
		);
		assert.deepEqual(ids(partial.view), ids(loaded.view));
	});

	it("does nothing with fewer than two matches", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() => Promise.resolve(savedCopies(MEALS.slice(0, 1))));
		const library = open(libraryPage("meal", true), browser);
		await library.start(start());
		await settled(library);
		assert.equal(await library.shuffle(), false);
		assert.equal(browser.asked.seeds, 0);
	});
});

describe("returning with Back", () => {
	it("restores the cards, order and position the reader left, without downloading", async () => {
		const first = fakeBrowser();
		const left = open(libraryPage("meal"), first);
		await left.start(start());
		await first.time.advance(400);
		await settled(left);
		await left.shuffle();
		await left.loadMore();
		assert.equal(left.view.shown.length, 2 * RECIPE_BATCH_SIZE);
		const openedId = left.view.shown[7]?.id ?? "";
		// History entries are structured clones of what the page stored.
		const entry = structuredClone(
			withLibraryVisit(
				{ recipeReturn: "/recipes/meals/" },
				left.visit({ scrollY: 640, openedId }),
			),
		);
		const { recipeReturn } = entry;
		assert.equal(
			recipeReturn,
			"/recipes/meals/",
			"the entry keeps what else it held",
		);

		const back = fakeBrowser();
		const returned = open(libraryPage("meal"), back);
		const position = await returned.start(
			start({ visit: readLibraryVisit(entry, release) }),
		);
		assert.equal(position?.scrollY, 640);
		assert.equal(position?.openedId, openedId);
		assert.notEqual(openedId, "");
		assert.deepEqual(ids(returned.view), ids(left.view));
		await back.time.advance(10_000);
		assert.equal(back.asked.library, 0);
	});

	it("restores a saved visit once the saved list answers", async () => {
		const savedMeals = MEALS.slice(0, 8);
		const first = fakeBrowser();
		first.answerSaved(() => Promise.resolve(savedCopies(savedMeals)));
		const left = open(libraryPage("meal", true), first);
		await left.start(start());
		await settled(left);
		await left.loadMore();
		const entry = withLibraryVisit(
			null,
			left.visit({ scrollY: 90, openedId: "" }),
		);

		const back = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		back.answerSaved(() => listing.promise);
		const returned = open(libraryPage("meal", true), back);
		let position: unknown = "pending";
		void returned
			.start(start({ visit: readLibraryVisit(entry, release) }))
			.then((value) => {
				position = value?.scrollY;
			});
		await settle();
		assert.equal(position, "pending");
		listing.resolve(savedCopies(savedMeals));
		await settled(returned);
		await settle();
		assert.equal(position, 90);
		assert.deepEqual(ids(returned.view), idsOf(savedMeals));
	});

	it("keeps no visit from another release and refuses one this release cannot read", () => {
		const other = releaseId("4".repeat(40));
		assert.equal(readLibraryVisit(null, release), null);
		assert.equal(readLibraryVisit({ other: true }, release), null);
		assert.equal(
			readLibraryVisit({ recipeList: { result: { release: other } } }, release),
			null,
		);
		assert.throws(
			() =>
				readLibraryVisit(
					{ recipeList: { result: { release }, cards: "all of them" } },
					release,
				),
			/unreadable/u,
		);
	});
});

describe("old blogthedata.com links", () => {
	const recipe = firstOf(MEALS, "published meal");
	const notice = firstOf(retired, "retired recipe");
	const link = {
		recipeId: recipe.id,
		servings: 4,
		units: "us",
		familyDiners: 0,
		familyChoice: {},
	} as const;

	it("leads a retired recipe's fragment to its notice", () => {
		assert.deepEqual(
			legacyRedirect(
				new URL(`https://example.test/recipes/#${notice.id}`),
				RECIPE_INDEX,
				{ ...link, recipeId: "" },
			),
			{ href: `/recipes/${notice.id}/`, recipeId: null },
		);
	});

	it("leads a published recipe's fragment to its page, spelling out the link's settings", () => {
		assert.deepEqual(
			legacyRedirect(
				new URL(`https://example.test/recipes/#${recipe.id}`),
				RECIPE_INDEX,
				link,
			),
			{ href: `/recipes/${recipe.id}/`, recipeId: recipe.id },
		);
		assert.deepEqual(
			legacyRedirect(
				new URL(
					`https://example.test/recipes/?servings=4&units=us&starch=&sideDiners=0#${recipe.id}`,
				),
				RECIPE_INDEX,
				link,
			),
			{
				href: `/recipes/${recipe.id}/?servings=4&units=us&starch=`,
				recipeId: recipe.id,
			},
		);
	});

	it("keeps the library's own fragments on the library", () => {
		assert.equal(
			legacyRedirect(
				new URL("https://example.test/recipes/#meal-results"),
				RECIPE_INDEX,
				{ ...link, recipeId: "" },
			),
			null,
		);
	});
});

describe("its lifetime", () => {
	it("starts once, and stops watching, timing and answering when disposed", async () => {
		const browser = fakeBrowser();
		const held = browser.holdLibrary();
		const library = open(libraryPage("meal"), browser);
		await library.start(start());
		assert.throws(() => library.start(start()), /already started/u);
		assert.equal(browser.watching, 1);
		assert.equal(browser.time.pending, 1);
		library.update({ query: "salmon" });
		library.dispose();
		assert.equal(browser.watching, 0);
		assert.equal(browser.time.pending, 0);
		assert.equal(browser.signals[0]?.aborted, true);
		held[0]?.resolve(LIBRARY);
		await settle();
		assert.equal(library.view.query, "salmon");
		assert.deepEqual(
			ids(library.view),
			idsOf(MEALS.slice(0, RECIPE_BATCH_SIZE)),
		);
		assert.throws(() => library.update({ query: "" }), /unless it is running/u);
	});

	it("refuses changes before it starts", () => {
		const library = open(libraryPage("meal"), fakeBrowser());
		assert.throws(
			() => library.update({ query: "salmon" }),
			/unless it is running/u,
		);
	});
});
