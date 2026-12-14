// The recipe library's browsing, driven through its controller with the
// release's real downloads, fake time, fake Web Locks and a fake browser
// around it, and its rules stepped through one event at a time. The expected
// cards come from the canonical recipes; the ports are the ones the island
// binds to a browser window.
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { DEFAULT_FILTERS } from "../../src/components/recipes/constants.ts";
import { parseBrowseParams } from "../../src/components/recipes/recipe-browse.ts";
import {
	withRecipeActivation,
	withRecipeBrowse,
} from "../../src/components/recipes/recipe-browse-coordination.ts";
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
	createLibraryController,
	type LibraryPorts,
	lazySearchPort,
	legacyRedirect,
} from "../../src/components/recipes/recipe-library-controller.ts";
import {
	canCheck,
	canChoose,
	DEFAULT_SETTINGS,
	initialLibraryState,
	type LibraryEffect,
	type LibraryPage,
	type LibraryStart,
	type LibraryState,
	type LibraryView,
	libraryView,
	type NetworkConditions,
	transition,
} from "../../src/components/recipes/recipe-library-state.ts";
import {
	readLibraryVisit,
	withLibraryVisit,
} from "../../src/components/recipes/recipe-library-visit.ts";
import type { SavedRecipes } from "../../src/components/recipes/recipe-offline-protocol.ts";
import {
	createBrowseLibraryPage,
	createBrowsePage,
} from "../../src/components/recipes/recipe-summary.ts";
import retired from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import type {
	Recipe,
	RecipeIndexEntry,
	RecipeType,
	SavedSettings,
} from "../../src/components/recipes/types.ts";
import { createFakeLocks } from "../support/fake-locks.ts";
import { createFakeTime, settle } from "../support/fake-ports.ts";
import { releaseId } from "../support/release-id.ts";

/** docs/recipe-performance.md: collection pages start with six card summaries, and each batch adds as many. */
const PAGE = 6;
const release = releaseId("3".repeat(40));
const { recipes } = loadRecipeLibrary();
const MEALS = recipes.filter((recipe) => recipe.type === "meal");
const SMOOTHIES = recipes.filter((recipe) => recipe.type === "smoothie");
const VEGETARIAN = MEALS.filter((recipe) => recipe.vegetarian);
const FISH = MEALS.filter((recipe) => recipe.proteinType === "fish");
const BEEF = MEALS.filter((recipe) => recipe.proteinType === "beef");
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
const ONLINE: NetworkConditions = {
	online: true,
	hidden: false,
	saveData: false,
	effectiveType: "4g",
};

const ids = (view: LibraryView) => view.shown.map(({ id }) => id);
const idsOf = (list: readonly Recipe[]) => list.map(({ id }) => id);
const withFilters = (
	filters: Partial<SavedSettings["filters"]>,
): SavedSettings => ({
	...DEFAULT_SETTINGS,
	filters: { ...DEFAULT_FILTERS, ...filters },
});
const VEGETARIAN_ONLY = withFilters({ vegetarianOnly: true });
const FISH_ONLY = withFilters({ proteinChoice: ["fish"] });
const BEEF_ONLY = withFilters({ proteinChoice: ["beef"] });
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
 * release's real artifacts unless a test holds or fails them, browses share
 * Web Locks with any recipe worker activation a test starts, network
 * conditions change and the reader leaves or returns on demand, and every
 * request, seed and report is kept.
 */
function fakeBrowser(conditions: Partial<NetworkConditions> = {}) {
	const time = createFakeTime();
	const locks = createFakeLocks();
	const asked = { library: 0, search: 0, listSaved: 0, seeds: 0 };
	// The console text of a report is not a documented contract; its category and cause are.
	const failures: { category: RecipeFailureCategory; cause: unknown }[] = [];
	const faults: unknown[] = [];
	const watchers = new Set<() => void>();
	const pageWatchers = new Set<{ left: () => void; shown: () => void }>();
	let network: NetworkConditions = { ...ONLINE, ...conditions };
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
		browseLock: (signal, run) => withRecipeBrowse(locks, signal, run),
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
		page: {
			watch(left, shown) {
				const watcher = { left, shown };
				pageWatchers.add(watcher);
				return () => {
					pageWatchers.delete(watcher);
				};
			},
		},
		reportFailure: (category, _message, cause) => {
			failures.push({ category, cause });
		},
		reportFault: (error) => {
			faults.push(error);
		},
	};
	return {
		ports,
		time,
		locks,
		asked,
		failures,
		faults,
		answerLibrary(answer: () => Promise<BrowseLibrary>) {
			library = answer;
		},
		answerSaved(answer: () => Promise<SavedRecipes>) {
			saved = answer;
		},
		/**
		 * Holds each library download until the test answers it. Returns the
		 * `index`th download asked for (from 0), once the library asks for it.
		 */
		holdLibrary() {
			const downloads: PromiseWithResolvers<
				PromiseWithResolvers<BrowseLibrary>
			>[] = [];
			let count = 0;
			const slot = (index: number) => {
				downloads[index] ??= Promise.withResolvers();
				return downloads[index];
			};
			library = () => {
				const download = Promise.withResolvers<BrowseLibrary>();
				slot(count).resolve(download);
				count += 1;
				return download.promise;
			};
			return (index: number) => slot(index).promise;
		},
		/** A new recipe worker activating: browses wait until `finish` is called. */
		activateWorker() {
			const activation = Promise.withResolvers<void>();
			void withRecipeActivation(locks, () => activation.promise);
			return { finish: () => activation.resolve() };
		},
		setNetwork(change: Partial<NetworkConditions>) {
			network = { ...network, ...change };
			for (const changed of watchers) changed();
		},
		/** The reader leaves the page: pagehide. */
		leave() {
			for (const { left } of pageWatchers) left();
		},
		/** The page shows: pageshow, on load or from the back/forward cache. */
		show() {
			for (const { shown } of pageWatchers) shown();
		},
		get watching() {
			return watchers.size;
		},
		get watchingPage() {
			return pageWatchers.size;
		},
	};
}

/** The library on `page` in `browser`, with every view it emits and a way to wait until it settles. */
function open(page: LibraryPage, browser: ReturnType<typeof fakeBrowser>) {
	const seen: LibraryView[] = [];
	const waiting = new Set<() => void>();
	const library = createLibraryController(page, browser.ports, (view) => {
		seen.push(view);
		for (const notify of waiting) notify();
	});
	/** Resolves with the view once nothing more is under way: at once, or when the library next emits that view. */
	const settled = () =>
		new Promise<LibraryView>((resolve) => {
			const check = () => {
				if (library.view.busy) return;
				waiting.delete(check);
				resolve(library.view);
			};
			waiting.add(check);
			check();
		});
	return { library, seen, settled };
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
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start());
		assert.equal(library.view.started, true);
		assert.deepEqual(ids(library.view), idsOf(MEALS.slice(0, PAGE)));
		assert.equal(library.view.total, MEALS.length);
		assert.equal(library.view.hasMore, true);
		await browser.time.advance(399);
		assert.equal(
			browser.asked.library,
			0,
			"no download while the page settles",
		);
		await browser.time.advance(1);
		await settled();
		assert.equal(browser.asked.library, 1);
		assert.equal(await library.loadMore(), true);
		assert.deepEqual(ids(library.view), idsOf(MEALS.slice(0, 2 * PAGE)));
		assert.equal(browser.asked.library, 1, "the next batch is already here");
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 1, "nothing is left to download");
	});

	for (const [reason, conditions] of [
		["the reader saves data", { saveData: true }],
		["the connection is 3g", { effectiveType: "3g" }],
		["the connection is 2g", { effectiveType: "2g" }],
		["the connection is slow-2g", { effectiveType: "slow-2g" }],
		["the page is out of sight", { hidden: true }],
	] as const) {
		it(`waits to download in the background while ${reason}`, async () => {
			const browser = fakeBrowser(conditions);
			const { library, settled } = open(libraryPage("meal"), browser);
			await library.start(start());
			await browser.time.advance(10_000);
			assert.equal(browser.asked.library, 0);
			browser.setNetwork(ONLINE);
			await browser.time.advance(400);
			await settled();
			assert.equal(browser.asked.library, 1);
			assert.equal(library.view.total, MEALS.length);
		});
	}

	it("drops a background download the page leaves sight of before it starts", async () => {
		const browser = fakeBrowser();
		const { library } = open(libraryPage("meal"), browser);
		await library.start(start());
		await browser.time.advance(200);
		browser.setNetwork({ hidden: true });
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 0);
		assert.equal(browser.time.pending, 0);
	});

	it("browses the reader's saved filters at once, as the canonical recipes match them", async () => {
		const browser = fakeBrowser();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: BEEF_ONLY }));
		assert.equal(library.view.busy, true);
		const view = await settled();
		assert.equal(view.total, BEEF.length);
		assert.deepEqual(ids(view), idsOf(BEEF.slice(0, PAGE)));
		assert.equal(browser.asked.library, 1);
	});

	it("searches with the release's search download only once there are words", async () => {
		const browser = fakeBrowser();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start());
		library.update({ query: "   " });
		await settled();
		assert.equal(browser.asked.search, 0);
		library.update({ query: "salmon" });
		await settled();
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

	it("ignores a download a newer change has superseded", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library, seen, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		library.update({ settings: FISH_ONLY });
		const [first, second] = await Promise.all([download(0), download(1)]);
		second.resolve(LIBRARY);
		assert.equal((await settled()).total, FISH.length);
		const shown = seen.length;
		first.resolve(LIBRARY);
		await browser.locks.idle();
		assert.equal(seen.length, shown, "the late answer changes nothing");
		assert.deepEqual(ids(library.view), idsOf(FISH.slice(0, PAGE)));
	});

	it("never starts a browse that waits behind a worker activation once a newer change supersedes it", async () => {
		const browser = fakeBrowser();
		const worker = browser.activateWorker();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		library.update({ settings: FISH_ONLY });
		worker.finish();
		const view = await settled();
		assert.equal(browser.asked.library, 1, "only the newer browse downloads");
		assert.deepEqual(ids(view), idsOf(FISH.slice(0, PAGE)));
		assert.equal(view.failure, null);
		assert.deepEqual(browser.failures, [], "an abandoned wait is no failure");
	});

	it("shows a shuffle asked for while a download is held, and the batch asked for after it", async () => {
		const reference = fakeBrowser();
		const loaded = open(libraryPage("meal"), reference);
		await loaded.library.start(start({ settings: BEEF_ONLY }));
		await loaded.settled();
		assert.equal(await loaded.library.shuffle(), true);
		assert.equal(await loaded.library.loadMore(), true);
		// Every beef meal was here, so seed-1 reordered them without a download.
		const shuffled = ids(loaded.library.view);
		assert.equal(reference.asked.library, 1);

		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: BEEF_ONLY }));
		const replaced = await download(0);
		const shuffling = library.shuffle();
		const more = library.loadMore();
		assert.equal(library.view.shuffling, true);
		(await download(1)).resolve(LIBRARY);
		replaced.resolve(LIBRARY);
		assert.equal(await shuffling, true);
		assert.equal(await more, true);
		await browser.locks.idle();
		assert.deepEqual(ids(library.view), shuffled);
		assert.equal(library.view.total, BEEF.length);
		assert.notDeepEqual(
			shuffled.slice(0, PAGE),
			idsOf(BEEF.slice(0, PAGE)),
			"seed-1 orders them differently from the canonical order",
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
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(
			start({
				settings: withFilters({
					vegetarianOnly: true,
					proteinChoice: ["chicken"],
				}),
			}),
		);
		const view = await settled();
		assert.deepEqual(view.settings.filters, DEFAULT_FILTERS);
		assert.equal(view.total, MEALS.length);
		assert.equal(browser.asked.library, 2);
	});

	it("says which filter choices can still match", async () => {
		const browser = fakeBrowser();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const { filterChoices } = await settled();
		const vegetarianProtein = VEGETARIAN[0]?.proteinType;
		assert.ok(vegetarianProtein);
		const { filters } = VEGETARIAN_ONLY;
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
		const failure = new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE");
		browser.answerLibrary(() => Promise.reject(failure));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const view = await settled();
		assert.deepEqual(view.failure, { message: UNAVAILABLE, remedy: "retry" });
		assert.deepEqual(ids(view), idsOf(MEALS.slice(0, PAGE)));
		assert.deepEqual(browser.failures, [
			{ category: "recipe-browse", cause: failure },
		]);
		browser.answerLibrary(() => Promise.resolve(LIBRARY));
		assert.equal(
			await library.retry(),
			false,
			"a retried first page adds no batch",
		);
		assert.equal(library.view.failure, null);
		assert.deepEqual(ids(library.view), idsOf(VEGETARIAN.slice(0, PAGE)));
	});

	it("retries a failed background download as the next batch", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_LIBRARY_INCOMPLETE"));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start());
		await browser.time.advance(400);
		assert.deepEqual((await settled()).failure, {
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
		assert.deepEqual(ids(library.view), idsOf(MEALS.slice(0, 2 * PAGE)));
	});

	it("asks for an update once the release is outdated, whatever fails next", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_RELEASE_MISMATCH"));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		assert.deepEqual((await settled()).failure, {
			message:
				"A newer recipe library is available. Update and reload to continue.",
			remedy: "update",
		});
		browser.answerLibrary(() => failed("RECIPE_DOWNLOAD_UNAVAILABLE"));
		await library.retry();
		assert.deepEqual(library.view.failure, {
			message: UNAVAILABLE,
			remedy: "update",
		});
	});

	it("names a retired release's library", async () => {
		const browser = fakeBrowser();
		browser.answerLibrary(() => failed("RECIPE_RELEASE_RETIRED"));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: withFilters({ omega3: true }) }));
		assert.deepEqual((await settled()).failure, {
			message:
				"This recipe library version is no longer available. Update and reload to continue.",
			remedy: "update",
		});
	});

	it("raises an error no download explains as a fault, and keeps the reader's results", async () => {
		const browser = fakeBrowser();
		const bug = new TypeError("recipes is not iterable");
		browser.answerLibrary(() => Promise.reject(bug));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const view = await settled();
		assert.deepEqual(browser.faults, [bug]);
		assert.deepEqual(browser.failures, [], "a fault is no download failure");
		assert.deepEqual(view.failure, { message: UNAVAILABLE, remedy: "retry" });
		assert.deepEqual(ids(view), idsOf(MEALS.slice(0, PAGE)));
	});

	it("fails a search whose module cannot load as a download to retry, not as a page fault", async () => {
		const browser = fakeBrowser();
		const chunk = new TypeError(
			"Failed to fetch dynamically imported module: recipe-browse-search.js",
		);
		let loads = 0;
		let load: Parameters<typeof lazySearchPort>[0] = () => {
			loads += 1;
			return Promise.reject(chunk);
		};
		const requested: string[] = [];
		const search = lazySearchPort(
			() => load(),
			{
				fetch: (url) => {
					requested.push(url);
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve(SEARCH_FILE),
					});
				},
				timers: browser.time,
			},
			release,
			"",
		);
		const { library, settled } = open(libraryPage("meal"), {
			...browser,
			ports: { ...browser.ports, search },
		});
		await library.start(start());
		library.update({ query: "salmon" });
		const view = await settled();
		assert.deepEqual(
			{
				failure: view.failure,
				faults: browser.faults,
				failures: browser.failures.map(({ category, cause }) => ({
					category,
					code: cause instanceof BrowseDownloadError ? cause.code : cause,
					cause: cause instanceof Error ? cause.cause : undefined,
				})),
				loads,
				requested,
			},
			{
				failure: { message: UNAVAILABLE, remedy: "retry" },
				faults: [],
				failures: [
					{
						category: "recipe-browse",
						code: "RECIPE_DOWNLOAD_UNAVAILABLE",
						cause: chunk,
					},
				],
				loads: 1,
				requested: [],
			},
		);
		load = () => import("../../src/components/recipes/recipe-browse-search.ts");
		await library.retry();
		assert.equal(library.view.failure, null);
		assert.deepEqual(requested, [`/recipes/data/search/index-${release}.json`]);
		assert.ok(library.view.total > 0, "the retried search finds salmon");
	});

	it("logs and reports a failure once, while the reader stays on the page", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const failure = new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE", {
			cause: new TypeError("Failed to fetch"),
		});
		(await download(0)).reject(failure);
		assert.deepEqual((await settled()).failure, {
			message: UNAVAILABLE,
			remedy: "retry",
		});
		browser.leave();
		library.dispose();
		assert.deepEqual(browser.failures, [
			{ category: "recipe-browse", cause: failure },
		]);
		assert.deepEqual(browser.faults, []);
	});

	it("refuses a retry when nothing failed", async () => {
		const { library } = open(libraryPage("meal"), fakeBrowser());
		await library.start(start());
		await assert.rejects(library.retry(), /no failure to retry/u);
	});
});

describe("the saved collection", () => {
	const savedMeals = MEALS.slice(0, 2);
	const savedSmoothie = SMOOTHIES.slice(0, 1);

	it("starts before the saved list answers, busy until it does", async () => {
		const browser = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		browser.answerSaved(() => listing.promise);
		const { library, settled } = open(libraryPage("meal", true), browser);
		await library.start(start());
		assert.equal(library.view.started, true);
		assert.equal(library.view.busy, true);
		assert.deepEqual(library.view.shown, []);
		listing.resolve({
			...savedCopies([...savedMeals, ...savedSmoothie]),
			older: [{ id: "old-recipe", title: "Old recipe" }],
		});
		const view = await settled();
		assert.deepEqual(ids(view), idsOf(savedMeals));
		assert.deepEqual(view.olderSaved, [
			{ id: "old-recipe", title: "Old recipe" },
		]);
		assert.equal(
			browser.asked.library,
			0,
			"the saved view downloads no library",
		);
		const meal = firstOf(savedMeals, "saved meal");
		assert.equal(library.savedRecipe(meal.id)?.recipe, meal);
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 0);
	});

	it("opens on the collection its link names", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() =>
			Promise.resolve(savedCopies([...savedMeals, ...savedSmoothie])),
		);
		const { library, settled } = open(libraryPage("meal", true), browser);
		await library.start(start({ savedCollection: "smoothie" }));
		const view = await settled();
		assert.equal(view.collection, "smoothie");
		assert.deepEqual(ids(view), idsOf(savedSmoothie));
	});

	it("asks the reader to retry when the saved list cannot be read", async () => {
		const browser = fakeBrowser();
		const closed = new Error("storage closed");
		browser.answerSaved(() => Promise.reject(closed));
		const { library, settled } = open(libraryPage("meal", true), browser);
		await library.start(start());
		assert.deepEqual((await settled()).failure, {
			message:
				"Saved recipes could not be read. Retry when storage is available.",
			remedy: "retry",
		});
		assert.deepEqual(browser.failures, [
			{ category: "recipe-offline", cause: closed },
		]);
		browser.answerSaved(() => Promise.resolve(savedCopies(savedMeals)));
		await library.retry();
		assert.deepEqual(ids(await settled()), idsOf(savedMeals));
	});

	it("takes over while the reader is offline and gives way when they reconnect", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() => Promise.resolve(savedCopies(savedMeals)));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start());
		browser.setNetwork({ online: false });
		assert.equal(library.view.saved, true);
		assert.deepEqual(ids(await settled()), idsOf(savedMeals));
		browser.setNetwork({ online: true });
		assert.equal(library.view.saved, false);
		const view = await settled();
		assert.deepEqual(ids(view), idsOf(MEALS.slice(0, PAGE)));
		assert.equal(view.total, MEALS.length);
	});

	it("ignores a saved list the reader reconnected before it answered", async () => {
		const browser = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		browser.answerSaved(() => listing.promise);
		const { library, seen, settled } = open(libraryPage("meal"), browser);
		await library.start(start());
		browser.setNetwork({ online: false });
		browser.setNetwork({ online: true });
		const online = await settled();
		const shown = seen.length;
		// An answer naming only older saved recipes needs no download, so it
		// arrives within one turn; were it shown, its older recipe would list.
		listing.resolve({
			current: [],
			older: [{ id: "old-recipe", title: "Old recipe" }],
		});
		await settle();
		assert.equal(seen.length, shown, "the late answer changes nothing");
		assert.equal(library.view, online);
		assert.deepEqual(ids(online), idsOf(MEALS.slice(0, PAGE)));
	});
});

describe("shuffling", () => {
	it("reorders locally once every match is here, as a download with the same seed orders them", async () => {
		const local = fakeBrowser();
		const loaded = open(libraryPage("meal"), local);
		await loaded.library.start(start());
		await local.time.advance(400);
		const before = ids(await loaded.settled());
		assert.equal(await loaded.library.shuffle(), true);
		assert.equal(local.asked.library, 1, "a local shuffle downloads nothing");
		assert.notDeepEqual(ids(loaded.library.view), before);
		assert.equal(loaded.library.view.total, MEALS.length);

		const remote = fakeBrowser();
		const { library: partial } = open(libraryPage("meal"), remote);
		await partial.start(start());
		assert.equal(await partial.shuffle(), true);
		assert.equal(
			remote.asked.library,
			1,
			"a partial library downloads to shuffle",
		);
		assert.deepEqual(ids(partial.view), ids(loaded.library.view));
	});

	it("does nothing with fewer than two matches", async () => {
		const browser = fakeBrowser();
		browser.answerSaved(() => Promise.resolve(savedCopies(MEALS.slice(0, 1))));
		const { library, settled } = open(libraryPage("meal", true), browser);
		await library.start(start());
		await settled();
		assert.equal(await library.shuffle(), false);
		assert.equal(browser.asked.seeds, 0);
	});
});

describe("returning with Back", () => {
	it("restores the cards, order and position the reader left, without downloading", async () => {
		const first = fakeBrowser();
		const { library: left, settled } = open(libraryPage("meal"), first);
		await left.start(start());
		await first.time.advance(400);
		await settled();
		await left.shuffle();
		await left.loadMore();
		assert.equal(left.view.shown.length, 2 * PAGE);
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
		const { library: returned } = open(libraryPage("meal"), back);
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

	it("restores the server's first page when the reader leaves before browsing", async () => {
		const first = fakeBrowser();
		const { library: left } = open(libraryPage("meal"), first);
		await left.start(start());
		const openedId = firstOf(MEALS, "published meal").id;
		const entry = structuredClone(
			withLibraryVisit(null, left.visit({ scrollY: 120, openedId })),
		);

		const back = fakeBrowser();
		const { library: returned } = open(libraryPage("meal"), back);
		const position = await returned.start(
			start({ visit: readLibraryVisit(entry, release) }),
		);
		assert.equal(position?.openedId, openedId);
		assert.deepEqual(ids(returned.view), idsOf(MEALS.slice(0, PAGE)));
		assert.equal(returned.view.hasMore, true);
	});

	it("restores a saved visit once the saved list answers", async () => {
		const savedMeals = MEALS.slice(0, 8);
		const first = fakeBrowser();
		first.answerSaved(() => Promise.resolve(savedCopies(savedMeals)));
		const { library: left, settled } = open(libraryPage("meal", true), first);
		await left.start(start());
		await settled();
		await left.loadMore();
		const entry = withLibraryVisit(
			null,
			left.visit({ scrollY: 90, openedId: "" }),
		);

		const back = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		back.answerSaved(() => listing.promise);
		const returned = open(libraryPage("meal", true), back);
		const position = returned.library.start(
			start({ visit: readLibraryVisit(entry, release) }),
		);
		assert.equal(returned.library.view.busy, true);
		listing.resolve(savedCopies(savedMeals));
		assert.equal((await position)?.scrollY, 90);
		assert.deepEqual(ids(returned.library.view), idsOf(savedMeals));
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
					{ recipeList: { result: { release }, limit: "all of them" } },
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

describe("leaving the page", () => {
	/** The failure a download rejects with when the browser cancels its request. */
	const cancelled = () =>
		new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE", {
			cause: new TypeError("Failed to fetch"),
		});

	it("reports nothing when the browser cancels the download the reader left during", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library, seen } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const shown = seen.length;
		browser.leave();
		(await download(0)).reject(cancelled());
		await browser.locks.idle();
		await browser.time.advance(10_000);
		assert.deepEqual(browser.failures, []);
		assert.deepEqual(browser.faults, []);
		assert.equal(seen.length, shown, "a page being left shows nothing new");
		assert.equal(browser.asked.library, 1, "nothing downloads once it is left");
		assert.equal(browser.time.pending, 0);
	});

	it("reports nothing when the saved list the reader left during fails", async () => {
		const browser = fakeBrowser();
		const listing = Promise.withResolvers<SavedRecipes>();
		browser.answerSaved(() => listing.promise);
		const { library } = open(libraryPage("meal", true), browser);
		await library.start(start());
		browser.leave();
		listing.reject(new DOMException("The page is unloading.", "AbortError"));
		await settle();
		assert.deepEqual(browser.failures, []);
		assert.deepEqual(browser.faults, []);
	});

	it("reports nothing for the download under way when the island unmounts", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		library.dispose();
		assert.equal(browser.watchingPage, 0);
		(await download(0)).reject(cancelled());
		await browser.locks.idle();
		assert.deepEqual(browser.failures, []);
		assert.deepEqual(browser.faults, []);
	});

	it("starts the work it dropped again when the page shows from the back/forward cache", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const more = library.loadMore();
		browser.leave();
		assert.equal(await more, false, "the batch asked for waits for the page");
		(await download(0)).reject(cancelled());
		browser.show();
		assert.equal(library.view.busy, true);
		(await download(1)).resolve(LIBRARY);
		const view = await settled();
		assert.deepEqual(ids(view), idsOf(VEGETARIAN.slice(0, 2 * PAGE)));
		assert.equal(view.failure, null);
		assert.deepEqual(browser.failures, []);
	});

	it("goes back to background downloads when the page shows again with nothing under way", async () => {
		const browser = fakeBrowser();
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start());
		browser.leave();
		await browser.time.advance(10_000);
		assert.equal(browser.asked.library, 0);
		browser.show();
		await browser.time.advance(400);
		await settled();
		assert.equal(browser.asked.library, 1);
		assert.equal(library.view.total, MEALS.length);
	});

	it("opens the saved collection when the page shows again offline", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const savedVegetarian = VEGETARIAN.slice(0, 2);
		browser.answerSaved(() => Promise.resolve(savedCopies(savedVegetarian)));
		const { library, settled } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		browser.leave();
		browser.setNetwork({ online: false });
		browser.show();
		assert.equal(library.view.saved, true);
		assert.deepEqual(ids(await settled()), idsOf(savedVegetarian));
		assert.equal(browser.asked.library, 1, "the left download is not repeated");
		(await download(0)).reject(cancelled());
		await browser.locks.idle();
		assert.deepEqual(browser.failures, []);
	});

	it("ignores a page showing that it never left, as on first load", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library, seen } = open(libraryPage("meal"), browser);
		await library.start(start({ settings: VEGETARIAN_ONLY }));
		const shown = seen.length;
		browser.show();
		assert.equal(seen.length, shown);
		assert.equal(browser.asked.library, 1);
		(await download(0)).resolve(LIBRARY);
		await browser.locks.idle();
		assert.deepEqual(ids(library.view), idsOf(VEGETARIAN.slice(0, PAGE)));
	});
});

describe("its lifetime", () => {
	it("starts once, and stops watching, timing and answering when disposed", async () => {
		const browser = fakeBrowser();
		const download = browser.holdLibrary();
		const { library, seen } = open(libraryPage("meal"), browser);
		await library.start(start());
		assert.throws(() => library.start(start()), /already started/u);
		assert.equal(browser.watching, 1);
		assert.equal(browser.watchingPage, 1);
		assert.equal(browser.time.pending, 1);
		library.update({ query: "salmon" });
		library.dispose();
		assert.equal(browser.watching, 0);
		assert.equal(browser.watchingPage, 0);
		assert.equal(browser.time.pending, 0);
		const shown = seen.length;
		(await download(0)).resolve(LIBRARY);
		await browser.locks.idle();
		assert.equal(seen.length, shown, "a disposed library emits nothing");
		assert.equal(library.view.query, "salmon");
		assert.deepEqual(ids(library.view), idsOf(MEALS.slice(0, PAGE)));
		assert.throws(() => library.update({ query: "" }), /unless it is running/u);
	});

	it("refuses changes before it starts", () => {
		const { library } = open(libraryPage("meal"), fakeBrowser());
		assert.throws(
			() => library.update({ query: "salmon" }),
			/unless it is running/u,
		);
	});
});

/**
 * The browsing rules one event at a time: each step's state and effects, with
 * no downloads, time or ports, so the order of answers is the test's to choose.
 */
describe("the browsing rules, step by step", () => {
	const page = libraryPage("meal");
	/** The release's answer to a browse of `settings`, as a download would compute it. */
	const answer = (settings: SavedSettings) =>
		createBrowseLibraryPage(
			LIBRARY.recipes,
			"meal",
			{ settings, query: "", seed: "" },
			release,
		);
	const startTickets = (effects: readonly LibraryEffect[]) =>
		effects.flatMap((effect) =>
			effect.type === "start" ? [effect.work.ticket] : [],
		);

	function started(settings: SavedSettings) {
		const step = transition(page, initialLibraryState(page), {
			type: "start",
			start: start({ settings }),
			network: ONLINE,
		});
		const [ticket] = startTickets(step.effects);
		if (ticket === undefined)
			throw new Error("The reader's settings were not browsed.");
		return { state: step.state, ticket };
	}

	function changed(state: LibraryState, settings: SavedSettings) {
		const step = transition(page, state, {
			type: "change",
			change: { settings },
		});
		const [ticket] = startTickets(step.effects);
		if (ticket === undefined) throw new Error("The change was not browsed.");
		return { ...step, ticket };
	}

	it("drops the work a change supersedes, and its answer or failure changes nothing", () => {
		const vegetarian = started(VEGETARIAN_ONLY);
		const fish = changed(vegetarian.state, FISH_ONLY);
		assert.deepEqual(fish.effects.slice(0, 2), [
			{ type: "abort", ticket: vegetarian.ticket },
			{ type: "finish", ticket: vegetarian.ticket, outcome: "dropped" },
		]);
		for (const late of [
			{
				type: "browsed",
				ticket: vegetarian.ticket,
				result: answer(VEGETARIAN_ONLY),
			},
			{ type: "failed", ticket: vegetarian.ticket, error: new Error("late") },
		] as const) {
			const step = transition(page, fish.state, late);
			assert.equal(
				step.state,
				fish.state,
				`a late ${late.type} answer is ignored`,
			);
			assert.deepEqual(step.effects, []);
		}
	});

	it("brings the next batch with the work under way rather than starting more", () => {
		const beef = started(BEEF_ONLY);
		const more = transition(page, beef.state, { type: "more" });
		assert.deepEqual(more.effects, [], "no second download starts");
		const shown = transition(page, more.state, {
			type: "browsed",
			ticket: beef.ticket,
			result: answer(BEEF_ONLY),
		});
		assert.deepEqual(shown.effects, [
			{ type: "finish", ticket: beef.ticket, outcome: "shown" },
		]);
		const view = libraryView(shown.state);
		assert.deepEqual(ids(view), idsOf(BEEF.slice(0, 2 * PAGE)));
		assert.equal(view.busy, false);
	});

	it("replaces a download under way with the shuffle asked for", () => {
		const vegetarian = started(VEGETARIAN_ONLY);
		const shuffle = transition(page, vegetarian.state, {
			type: "shuffle",
			seed: "seed-1",
		});
		const [ticket] = startTickets(shuffle.effects);
		assert.deepEqual(shuffle.effects, [
			{ type: "abort", ticket: vegetarian.ticket },
			{ type: "finish", ticket: vegetarian.ticket, outcome: "dropped" },
			{
				type: "start",
				work: {
					ticket,
					source: "library",
					purpose: "shuffle",
					inputs: vegetarian.state.inputs,
					seed: "seed-1",
					thenShowMore: false,
				},
			},
		]);
		assert.equal(libraryView(shuffle.state).shuffling, true);
	});

	it("drops the work under way when the reader leaves, ignores its answer, and starts it again if the page shows", () => {
		const vegetarian = started(VEGETARIAN_ONLY);
		const left = transition(page, vegetarian.state, { type: "leave" });
		assert.deepEqual(left.effects, [
			{ type: "abort", ticket: vegetarian.ticket },
			{ type: "finish", ticket: vegetarian.ticket, outcome: "dropped" },
		]);
		const failure = transition(page, left.state, {
			type: "failed",
			ticket: vegetarian.ticket,
			error: new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE"),
		});
		assert.equal(failure.state, left.state, "the cancellation is no failure");
		assert.deepEqual(failure.effects, []);
		assert.deepEqual(
			transition(page, left.state, { type: "leave" }).effects,
			[],
		);
		const shown = transition(page, left.state, {
			type: "show",
			network: ONLINE,
		});
		const [ticket] = startTickets(shown.effects);
		assert.deepEqual(shown.effects, [
			{
				type: "start",
				work: {
					ticket,
					source: "library",
					purpose: "replace",
					inputs: vegetarian.state.inputs,
					seed: vegetarian.state.result.seed,
					thenShowMore: false,
				},
			},
		]);
		assert.notEqual(ticket, vegetarian.ticket);
	});

	it("refuses a shuffle while another is under way", () => {
		const vegetarian = started(VEGETARIAN_ONLY);
		const { state } = transition(page, vegetarian.state, {
			type: "shuffle",
			seed: "seed-1",
		});
		assert.throws(
			() => transition(page, state, { type: "shuffle", seed: "seed-2" }),
			/nothing to shuffle/u,
		);
	});
});
