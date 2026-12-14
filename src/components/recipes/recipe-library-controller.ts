// The recipe library's browsing, apart from how it renders: which cards show
// for the reader's collection, search and settings, how more arrive, shuffling,
// the saved collection (asked for, or whenever the reader is offline) and the
// failures a reader can retry or must update past. It reaches downloads, saved
// storage, the browse lock, seeds, timers and network conditions only through
// the ports it is given, and hands every change to its caller as an immutable
// view. Only `browserLibraryPorts` touches a browser window.
import { browserTimers } from "../../lib/browser-ports.ts";
import type { Timers } from "../../lib/ports.ts";
import {
	BASE_SERVINGS,
	DEFAULT_FILTERS,
	defaultAppliances,
	RECIPE_BATCH_SIZE,
} from "./constants.ts";
import { fieldsOf, isString } from "./guards.ts";
import type { BrowseState } from "./recipe-browse.ts";
import { withRecipeBrowse } from "./recipe-browse-coordination.ts";
import {
	BrowseDownloadError,
	type BrowseDownloader,
	type BrowseDownloadFailure,
	createBrowseDownloader,
} from "./recipe-browse-download.ts";
import {
	type BrowseLibrary,
	browseLibraryDownload,
} from "./recipe-browse-library.ts";
import type { BrowseSearch } from "./recipe-browse-search.ts";
import { browserDownloadPorts } from "./recipe-download.ts";
import { browserFailureReport, type ReportFailure } from "./recipe-failures.ts";
import type { LibraryVisit, VisitPosition } from "./recipe-library-visit.ts";
import type {
	OlderSavedRecipe,
	SavedRecipe,
	SavedRecipes,
} from "./recipe-offline-protocol.ts";
import { orderRecipeIds } from "./recipe-order.ts";
import { APPLIANCE_KEYS } from "./recipe-settings.ts";
import type { BrowseResult, FilterChoices } from "./recipe-summary.ts";
import {
	type RecipeLink,
	recipeBrowseHref,
	recipeHref,
	retiredRecipePath,
	SETTINGS_PARAMS,
} from "./recipe-url.ts";
import type {
	CheckFilter,
	ChoiceFilter,
	RecipeCardSummary,
	RecipeFilters,
	RecipeIndexEntry,
	RecipeType,
	SavedSettings,
} from "./types.ts";

/** The server-rendered first page the library hydrates over. */
export interface InitialBrowse extends BrowseResult {
	/** The release's summary library, pinned to its deployment where it has one. */
	readonly summaryURL: string;
}

/** The page a library renders on. */
export interface LibraryPage {
	/** The collection the page opens on. */
	readonly collection: RecipeType;
	/** Whether the page is the saved collection rather than the release's library. */
	readonly saved: boolean;
	readonly initial: InitialBrowse;
	/** Every published recipe's id, collection and sides, in canonical order. */
	readonly recipeIndex: readonly RecipeIndexEntry[];
}

/** What decides whether the library downloads more in the background. */
export interface NetworkConditions {
	readonly online: boolean;
	/** Whether the page is out of sight, in a background tab or minimized. */
	readonly hidden: boolean;
	/** Whether the reader asked the browser to save data. */
	readonly saveData: boolean;
	/** The connection's effective type ("4g", "3g", …), or "" where the browser does not say. */
	readonly effectiveType: string;
}

interface NetworkPort {
	read(): NetworkConditions;
	/** Calls `changed` whenever the conditions may have changed; returns the function that stops. */
	watch(changed: () => void): () => void;
}

export interface LibraryPorts {
	/** The page release's summary library. */
	readonly library: () => Promise<BrowseLibrary>;
	/** The page release's search index, downloaded only to search. */
	readonly search: () => Promise<BrowseSearch>;
	/** The recipes saved on this device. */
	readonly listSaved: () => Promise<SavedRecipes>;
	/** Runs one browse alongside other tabs' browses, never while a new recipe worker activates. */
	readonly browseLock: <Result>(
		signal: AbortSignal,
		run: () => Promise<Result>,
	) => Promise<Result>;
	/** A fresh shuffle seed. */
	readonly newSeed: () => string;
	readonly timers: Timers;
	readonly network: NetworkPort;
	readonly reportFailure: ReportFailure;
}

/** A failure the reader is shown, with the one action that can get past it. */
interface LibraryFailure {
	readonly message: string;
	/** "retry" repeats what failed; "update" needs the page's newer release. */
	readonly remedy: "retry" | "update";
}

/** The library as it renders, at one moment. */
export interface LibraryView {
	/** Whether the library has started in a browser; until then every control stays disabled. */
	readonly started: boolean;
	readonly collection: RecipeType;
	readonly query: string;
	readonly settings: SavedSettings;
	/** Whether it shows the saved collection. */
	readonly saved: boolean;
	readonly filterChoices: FilterChoices;
	/** How many recipes match. */
	readonly total: number;
	/** The cards showing, in order. */
	readonly shown: readonly RecipeCardSummary[];
	readonly hasMore: boolean;
	/** Whether a browse download is under way. */
	readonly loading: boolean;
	readonly shuffling: boolean;
	/** Whether the results are about to change: a browse, a saved-list read or a shuffle is under way. */
	readonly busy: boolean;
	readonly failure: LibraryFailure | null;
	/** Saved recipes this release cannot browse; only their saved pages open. */
	readonly olderSaved: readonly OlderSavedRecipe[];
}

/** What the reader brings to the library: saved settings and, on returning, the visit they left. */
export interface LibraryStart {
	readonly settings: SavedSettings;
	/** The collection the saved view opens on, as its link names it, or null for the page's own. */
	readonly savedCollection: RecipeType | null;
	readonly visit: LibraryVisit | null;
}

/** A reader's change to what the library shows. */
export interface LibraryChange {
	readonly collection?: RecipeType;
	readonly query?: string;
	readonly settings?: SavedSettings;
}

export interface LibraryController {
	readonly view: LibraryView;
	/**
	 * Starts browsing from the reader's `start`. Resolves to where the
	 * returning reader was once their visit's cards show, or to null when
	 * there is no visit to return to.
	 */
	start(start: LibraryStart): Promise<VisitPosition | null>;
	update(change: LibraryChange): void;
	/** Shows the next batch of cards, downloading them first if need be; resolves to whether more show. */
	loadMore(): Promise<boolean>;
	/** Repeats what failed; resolves to whether that showed more cards. */
	retry(): Promise<boolean>;
	/** Shows the matches in a fresh order; resolves to whether the new order shows. */
	shuffle(): Promise<boolean>;
	/** Recipe `id`'s saved copy, while the saved collection shows; else null. */
	savedRecipe(id: string): SavedRecipe | null;
	/** The visit to leave in history: the library as it is, with the reader at `position`. */
	visit(position: VisitPosition): LibraryVisit;
	/** Stops every request, timer and watch; the controller ignores what is still under way. */
	dispose(): void;
}

/** The settings a reader starts with before any are saved. */
export const DEFAULT_SETTINGS: SavedSettings = {
	servings: BASE_SERVINGS,
	familyDiners: 0,
	units: "us",
	filters: DEFAULT_FILTERS,
	appliancesOnHand: defaultAppliances,
	familyChoice: {},
};

const FILTER_KEYS: readonly (keyof RecipeFilters)[] = [
	"proteinChoice",
	"starchChoice",
	"ingredientChoice",
	"vegetarianOnly",
	"immuneSupport",
	"ironRich",
	"omega3",
	"dumpAndGo",
];

const DOWNLOAD_FAILURES: Readonly<Record<BrowseDownloadFailure, string>> = {
	RECIPE_RELEASE_MISMATCH:
		"A newer recipe library is available. Update and reload to continue.",
	RECIPE_RELEASE_RETIRED:
		"This recipe library version is no longer available. Update and reload to continue.",
	RECIPE_LIBRARY_INCOMPLETE:
		"The recipe library download is incomplete. Try again.",
	RECIPE_SEARCH_INCOMPLETE:
		"The recipe search download is incomplete. Try again.",
	RECIPE_DOWNLOAD_UNAVAILABLE:
		"Recipes could not be loaded. Your current results are still here.",
};
const RELEASE_FAILURES: ReadonlySet<BrowseDownloadFailure> = new Set([
	"RECIPE_RELEASE_MISMATCH",
	"RECIPE_RELEASE_RETIRED",
]);
const SAVED_UNREADABLE =
	"Saved recipes could not be read. Retry when storage is available.";
/** How long the library waits, once idle, before downloading the rest in the background. */
const BACKGROUND_DELAY_MS = 400;
const SLOW_CONNECTION = /^(?:slow-2g|2g|3g)$/u;

/** What a browse request shows. */
interface Inputs {
	readonly saved: boolean;
	readonly collection: RecipeType;
	readonly query: string;
	readonly settings: SavedSettings;
}

/** A browse download: replacing the cards shown or adding to them, in a fresh order or not. */
interface BrowseRequest {
	readonly replace: boolean;
	readonly shuffle: boolean;
}
const FIRST_PAGE: BrowseRequest = { replace: true, shuffle: false };
const MORE: BrowseRequest = { replace: false, shuffle: false };

/** Identifies what a browse shows: requests with equal keys show the same recipes. */
const browseKey = ({ saved, collection, query, settings }: Inputs) =>
	JSON.stringify([
		saved,
		collection,
		query,
		settings.servings,
		FILTER_KEYS.map((key) => settings.filters[key]),
		APPLIANCE_KEYS.map((key) => settings.appliancesOnHand[key]),
	]);

const NOTHING = (): void => undefined;

/** The library before it starts, as the server renders it. */
export function initialLibraryView({
	collection,
	saved,
	initial,
}: LibraryPage): LibraryView {
	return {
		started: false,
		collection,
		query: "",
		settings: DEFAULT_SETTINGS,
		saved,
		filterChoices: initial.filterChoices,
		total: initial.total,
		shown: initial.cards.slice(0, RECIPE_BATCH_SIZE),
		hasMore: RECIPE_BATCH_SIZE < initial.total,
		loading: false,
		shuffling: false,
		busy: false,
		failure: null,
		olderSaved: [],
	};
}

export function createLibraryController(
	page: LibraryPage,
	ports: LibraryPorts,
	onChange: (view: LibraryView) => void,
): LibraryController {
	const { initial } = page;
	const { release } = initial;
	const nothingSaved: BrowseResult = {
		...initial,
		cards: [],
		total: 0,
		nextPage: null,
	};

	let inputs: Inputs = {
		saved: page.saved,
		collection: page.collection,
		query: "",
		settings: DEFAULT_SETTINGS,
	};
	let started = false;
	let stopped = false;
	let result: BrowseResult = initial;
	// Every card loaded so far, in order; `visibleLimit` of them show.
	let cards: readonly RecipeCardSummary[] = initial.cards;
	let visibleLimit = RECIPE_BATCH_SIZE;
	let seed = "";
	let savedRecipes: readonly SavedRecipe[] = [];
	let olderSaved: readonly OlderSavedRecipe[] = [];
	let failure: LibraryFailure | null = null;
	// Once a download shows the page's release is outdated, only an update helps.
	let outdated = false;
	let loading = false;
	let listingSaved = false;
	let shuffling = false;

	// The key of what the cards show, or are being fetched to show.
	let requestedKey = "";
	// Each new request bumps its generation; work from an older one is ignored.
	let generation = 0;
	let savedGeneration = 0;
	let pending: Promise<void> | null = null;
	let inFlight: AbortController | null = null;
	let failedRequest: BrowseRequest | null = null;
	let expanding: {
		readonly generation: number;
		readonly done: Promise<boolean>;
	} | null = null;
	// Settings saved before the collection changed can rule out every recipe in
	// the reader's usual kitchen; the first full browse then clears the filters.
	let filterResetAllowed = true;
	let cancelBackground = NOTHING;
	let stopWatching = NOTHING;
	let savedVisit: {
		readonly visit: LibraryVisit;
		readonly settle: (position: VisitPosition | null) => void;
	} | null = null;
	let view = initialLibraryView(page);

	function emit() {
		const busy = loading || listingSaved || shuffling;
		view = {
			started,
			collection: inputs.collection,
			query: inputs.query,
			settings: inputs.settings,
			saved: inputs.saved,
			filterChoices: result.filterChoices,
			total: result.total,
			shown: cards.slice(0, visibleLimit),
			hasMore: visibleLimit < result.total,
			loading,
			shuffling,
			busy,
			failure,
			olderSaved,
		};
		onChange(view);
	}

	function requireStarted(action: string) {
		if (!started || stopped)
			throw new Error(
				`The recipe library cannot ${action} unless it is running.`,
			);
	}

	function failureFor(error: unknown): LibraryFailure {
		const code =
			error instanceof BrowseDownloadError
				? error.code
				: "RECIPE_DOWNLOAD_UNAVAILABLE";
		if (RELEASE_FAILURES.has(code)) outdated = true;
		return {
			message: DOWNLOAD_FAILURES[code],
			remedy: outdated ? "update" : "retry",
		};
	}

	function canDownloadInBackground() {
		if (stopped) return false;
		const { online, hidden, saveData, effectiveType } = ports.network.read();
		return (
			online && !hidden && !saveData && !SLOW_CONNECTION.test(effectiveType)
		);
	}

	function scheduleBackground() {
		cancelBackground();
		cancelBackground = NOTHING;
		if (
			inputs.saved ||
			failure ||
			result.nextPage === null ||
			!canDownloadInBackground()
		)
			return;
		cancelBackground = ports.timers.after(BACKGROUND_DELAY_MS, () => {
			if (canDownloadInBackground()) void request(MORE);
		});
	}

	async function browse(
		{ collection, query, settings }: Inputs,
		browseSeed: string,
	): Promise<BrowseResult> {
		const library = await ports.library();
		// Filtering and search load on first use, outside the startup bundle.
		const { createBrowseLibraryPage } = await import("./recipe-summary.ts");
		let state: BrowseState = { settings, query, seed: browseSeed };
		if (query.trim()) {
			const search = await ports.search();
			const { browseLibraryState } = await import("./recipe-browse-search.ts");
			state = browseLibraryState(search, state);
		}
		return createBrowseLibraryPage(library.recipes, collection, state, release);
	}

	function request(next: BrowseRequest): Promise<void> {
		if (pending !== null) return pending;
		const own = generation;
		const abort = new AbortController();
		const asked = inputs;
		const browseSeed = next.shuffle ? ports.newSeed() : seed;
		inFlight = abort;
		loading = true;
		emit();
		pending = (async () => {
			try {
				const browsed = await ports.browseLock(abort.signal, () =>
					browse(asked, browseSeed),
				);
				if (own !== generation || stopped) return;
				if (next.replace && filterResetAllowed) {
					filterResetAllowed = false;
					if (!browsed.filterChoices.matchesDefaultInventory) {
						update({
							settings: { ...inputs.settings, filters: DEFAULT_FILTERS },
						});
						return;
					}
				}
				cards = next.replace
					? browsed.cards
					: [
							...new Map(
								[...cards, ...browsed.cards].map((card) => [card.id, card]),
							).values(),
						];
				result = browsed;
				seed = browsed.seed;
				failure = null;
				failedRequest = null;
				if (next.replace) visibleLimit = RECIPE_BATCH_SIZE;
			} catch (error) {
				if (own !== generation || abort.signal.aborted) return;
				ports.reportFailure("recipe-browse", "Recipe browse failed.", error);
				failure = failureFor(error);
				failedRequest = next;
			} finally {
				if (own === generation) {
					loading = false;
					pending = null;
					inFlight = null;
					scheduleBackground();
					emit();
				}
			}
		})();
		return pending;
	}

	function showSavedVisit() {
		if (!savedVisit) return;
		const { visit, settle } = savedVisit;
		savedVisit = null;
		visibleLimit = Math.min(
			cards.length,
			Math.max(RECIPE_BATCH_SIZE, visit.limit),
		);
		settle(visit);
	}

	async function refreshSaved(): Promise<void> {
		savedGeneration += 1;
		const own = savedGeneration;
		const asked = inputs;
		listingSaved = true;
		emit();
		try {
			const listed = await ports.listSaved();
			if (own !== savedGeneration || stopped) return;
			savedRecipes = listed.current;
			olderSaved = listed.older;
			if (savedRecipes.length) {
				const { createBrowseLibraryPage } = await import("./recipe-summary.ts");
				if (own !== savedGeneration || stopped) return;
				const listedPage = createBrowseLibraryPage(
					savedRecipes.map(({ recipe }) => recipe),
					asked.collection,
					{ settings: asked.settings, query: asked.query, seed },
					release,
				);
				result = { ...listedPage, nextPage: null };
				cards = listedPage.cards;
			} else {
				result = nothingSaved;
				cards = [];
			}
			visibleLimit = RECIPE_BATCH_SIZE;
			failure = null;
			showSavedVisit();
		} catch (error) {
			if (own !== savedGeneration || stopped) return;
			ports.reportFailure(
				"recipe-offline",
				"Saved recipes could not be read.",
				error,
			);
			failure = { message: SAVED_UNREADABLE, remedy: "retry" };
		} finally {
			if (own === savedGeneration && !stopped) {
				listingSaved = false;
				emit();
			}
		}
	}

	/** Abandons every download, saved-list read and background timer under way. */
	function supersede() {
		generation += 1;
		savedGeneration += 1;
		inFlight?.abort();
		inFlight = null;
		pending = null;
		loading = false;
		listingSaved = false;
		cancelBackground();
		failure = null;
	}

	/** Replaces the results with those for the current inputs. */
	function begin() {
		requestedKey = browseKey(inputs);
		supersede();
		if (inputs.saved) void refreshSaved();
		else void request(FIRST_PAGE);
	}

	function update(change: LibraryChange) {
		requireStarted("change what it shows");
		inputs = { ...inputs, ...change };
		if (browseKey(inputs) !== requestedKey) begin();
		emit();
	}

	function conditionsChanged() {
		const saved = page.saved || !ports.network.read().online;
		if (saved && !inputs.saved) {
			cards = [];
			result = { ...result, cards: [], total: 0, nextPage: null };
		}
		inputs = { ...inputs, saved };
		if (browseKey(inputs) !== requestedKey) begin();
		else scheduleBackground();
		emit();
	}

	function start({
		settings,
		savedCollection,
		visit,
	}: LibraryStart): Promise<VisitPosition | null> {
		if (started) throw new Error("The recipe library has already started.");
		const saved = page.saved || !ports.network.read().online;
		inputs = { ...inputs, settings, saved };
		if (saved) {
			cards = [];
			result = nothingSaved;
			if (savedCollection) inputs = { ...inputs, collection: savedCollection };
		}
		let returned: Promise<VisitPosition | null> = Promise.resolve(null);
		if (visit?.saved === saved) {
			inputs = { ...inputs, collection: visit.collection, query: visit.query };
			seed = visit.seed;
			if (saved)
				returned = new Promise((settle) => {
					savedVisit = { visit, settle };
				});
			else {
				result = visit.result;
				cards = visit.cards;
				visibleLimit = Math.max(RECIPE_BATCH_SIZE, visit.limit);
				requestedKey = browseKey(inputs);
				returned = Promise.resolve(visit);
			}
		} else if (
			browseKey(inputs) ===
			browseKey({
				saved: false,
				collection: page.collection,
				query: "",
				settings: DEFAULT_SETTINGS,
			})
		)
			// The server rendered exactly these results.
			requestedKey = browseKey(inputs);
		started = true;
		stopWatching = ports.network.watch(conditionsChanged);
		if (browseKey(inputs) !== requestedKey) begin();
		else scheduleBackground();
		emit();
		return returned;
	}

	function loadMore(): Promise<boolean> {
		requireStarted("show more recipes");
		if (failure) return Promise.resolve(false);
		if (expanding?.generation === generation) return expanding.done;
		const own = generation;
		const done = (async () => {
			if (cards.length <= visibleLimit && result.nextPage !== null)
				await request(MORE);
			if (own !== generation || failure || stopped) return false;
			visibleLimit = Math.min(
				cards.length,
				result.total,
				visibleLimit + RECIPE_BATCH_SIZE,
			);
			emit();
			return true;
		})();
		const expansion = { generation: own, done };
		expanding = expansion;
		const finished = () => {
			if (expanding === expansion) expanding = null;
		};
		done.then(finished, finished);
		return done;
	}

	async function retry(): Promise<boolean> {
		requireStarted("retry");
		failure = null;
		emit();
		if (inputs.saved) {
			await refreshSaved();
			return false;
		}
		const again = failedRequest ?? FIRST_PAGE;
		if (!again.replace) return loadMore();
		await request(again);
		return false;
	}

	async function shuffle(): Promise<boolean> {
		requireStarted("shuffle");
		if (shuffling || result.total < 2) return false;
		shuffling = true;
		if (!loading && cards.length === result.total) {
			// Every match is here: reorder them as a fresh seed orders the whole library.
			seed = ports.newSeed();
			const universe = inputs.saved
				? savedRecipes.map(({ id }) => id)
				: page.recipeIndex.map(({ id }) => id);
			const ranks = new Map(
				orderRecipeIds(universe, seed).map((id, index) => [id, index]),
			);
			const rank = ({ id }: RecipeCardSummary) => {
				const found = ranks.get(id);
				if (found === undefined)
					throw new Error(`Recipe ${id} is not in the library it shows.`);
				return found;
			};
			cards = [...cards].sort((first, second) => rank(first) - rank(second));
			result = { ...result, seed };
			visibleLimit = RECIPE_BATCH_SIZE;
		} else {
			supersede();
			await request({ replace: true, shuffle: true });
		}
		shuffling = false;
		if (!stopped) emit();
		return failure === null;
	}

	return {
		get view() {
			return view;
		},
		start,
		update,
		loadMore,
		retry,
		shuffle,
		savedRecipe: (id) =>
			inputs.saved
				? (savedRecipes.find((recipe) => recipe.id === id) ?? null)
				: null,
		visit: (position) => ({
			...position,
			saved: inputs.saved,
			collection: inputs.collection,
			query: inputs.query,
			seed,
			cards,
			limit: visibleLimit,
			result,
		}),
		dispose() {
			stopped = true;
			supersede();
			stopWatching();
			savedVisit?.settle(null);
			savedVisit = null;
		},
	};
}

/**
 * Whether choosing `values` for the `filter` category can still match: the
 * one choice added or removed must not be one the matches rule out. Removing
 * the last choice always can.
 */
export function canChoose(
	choices: FilterChoices,
	filters: RecipeFilters,
	filter: ChoiceFilter,
	values: readonly string[],
): boolean {
	const current = filters[filter];
	const changed = [...new Set([...current, ...values])].find(
		(value) => current.includes(value) !== values.includes(value),
	);
	return changed === undefined || choices[filter][changed] !== false;
}

/** Whether ticking the `filter` check can still match. */
export const canCheck = (choices: FilterChoices, filter: CheckFilter) =>
	choices.flags[filter] !== false;

/** Where a library link leads instead of the library. */
export interface LegacyRedirect {
	readonly href: string;
	/** The published recipe the link names; null for a retired recipe's notice. */
	readonly recipeId: string | null;
}

/**
 * Old blogthedata.com posts link to /recipes/#<recipe-id>. A retired id leads
 * to its notice; a published one to its page, with the link's settings
 * spelled out when it named any so they override the reader's saved ones.
 * Any other link stays on the library: null.
 */
export function legacyRedirect(
	url: URL,
	recipeIndex: readonly RecipeIndexEntry[],
	link: RecipeLink,
): LegacyRedirect | null {
	const retired = retiredRecipePath(url.hash.slice(1));
	if (retired) return { href: retired, recipeId: null };
	const recipe = recipeIndex.find(({ id }) => id === link.recipeId);
	if (!recipe) return null;
	const explicit = SETTINGS_PARAMS.some((key) => url.searchParams.has(key));
	return {
		href: explicit ? recipeHref(recipe, link) : recipeBrowseHref(recipe, link),
		recipeId: recipe.id,
	};
}

/** The Network Information API's connection, where the browser offers one. */
function connectionOf(window: Window & typeof globalThis) {
	const { navigator } = window;
	if (!("connection" in navigator)) return null;
	const { connection } = navigator;
	if (!(connection instanceof window.EventTarget)) return null;
	const { saveData, effectiveType } = fieldsOf(connection);
	return {
		target: connection,
		saveData: saveData === true,
		effectiveType: isString(effectiveType) ? effectiveType : "",
	};
}

/** Network conditions as a browser window reports them. */
function browserNetwork(window: Window & typeof globalThis): NetworkPort {
	const { navigator, document } = window;
	return {
		read() {
			const connection = connectionOf(window);
			return {
				online: navigator.onLine,
				hidden: document.hidden,
				saveData: connection?.saveData ?? false,
				effectiveType: connection?.effectiveType ?? "",
			};
		},
		watch(changed) {
			const connection = connectionOf(window)?.target;
			document.addEventListener("visibilitychange", changed);
			window.addEventListener("online", changed);
			window.addEventListener("offline", changed);
			connection?.addEventListener("change", changed);
			return () => {
				document.removeEventListener("visibilitychange", changed);
				window.removeEventListener("online", changed);
				window.removeEventListener("offline", changed);
				connection?.removeEventListener("change", changed);
			};
		},
	};
}

/** Binds the library's ports to a browser window, for `initial`'s release. */
export function browserLibraryPorts(
	window: Window & typeof globalThis,
	initial: InitialBrowse,
): LibraryPorts {
	const { release, summaryURL } = initial;
	const downloads = browserDownloadPorts(window);
	const library = createBrowseDownloader(downloads, browseLibraryDownload);
	// The search download shares the summary library's deployment pin.
	const query = summaryURL.indexOf("?");
	const pin = query === -1 ? "" : summaryURL.slice(query);
	let search: BrowseDownloader<BrowseSearch> | null = null;
	return {
		library: () => library(release, summaryURL),
		async search() {
			const { browseSearchDownload, browseSearchPath } = await import(
				"./recipe-browse-search.ts"
			);
			search ??= createBrowseDownloader(downloads, browseSearchDownload);
			return search(release, browseSearchPath(release) + pin);
		},
		async listSaved() {
			const { browserRecipeStoragePorts, listSavedRecipes } = await import(
				"./recipe-offline.ts"
			);
			return listSavedRecipes(browserRecipeStoragePorts(window));
		},
		browseLock: (signal, run) =>
			withRecipeBrowse(window.navigator.locks, signal, run),
		newSeed: () => window.crypto.randomUUID(),
		timers: browserTimers(window),
		network: browserNetwork(window),
		reportFailure: browserFailureReport(window.console),
	};
}
