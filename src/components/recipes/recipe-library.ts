// The recipe library island's browsing: which cards show for the reader's
// collection, search and settings, when more download, how shuffling orders
// them, when the saved collection takes over and which failures a reader can
// retry or must update past, and what stops while the reader is away from the
// page. One download or saved-list read (a job) runs at a time; starting
// another, or leaving the page, aborts it and ignores whatever it still answers.
import { fieldsOf, isRecord, isString } from "../../lib/guards.js";
import type { ReleaseId } from "../../lib/release-id.js";
import {
	BASE_SERVINGS,
	DEFAULT_FILTERS,
	defaultAppliances,
	RECIPE_BATCH_SIZE,
} from "./constants.js";
import type { BrowseState } from "./recipe-browse.js";
import { withRecipeBrowse } from "./recipe-browse-coordination.js";
import {
	BrowseDownloadError,
	type BrowseDownloader,
	type BrowseDownloadFailure,
	createBrowseDownloader,
} from "./recipe-browse-download.js";
import { browseLibraryDownload } from "./recipe-browse-library.js";
import type { BrowseSearch } from "./recipe-browse-search.js";
import { reportFailure } from "./recipe-failures.js";
import type { SavedRecipe, SavedRecipes } from "./recipe-offline-protocol.js";
import { orderRecipeIds } from "./recipe-order.js";
import type { BrowseResult } from "./recipe-summary.js";
import {
	type RecipeLink,
	recipeBrowseHref,
	recipeHref,
	retiredRecipePath,
	SETTINGS_PARAMS,
} from "./recipe-url.js";
import type {
	BrowseRecipe,
	MealFilterOptions,
	RecipeCardSummary,
	RecipeIndexEntry,
	RecipeType,
	SavedSettings,
} from "./types.js";

/** The server-rendered first page the library hydrates over. */
export interface InitialBrowse extends BrowseResult {
	/** The release's summary library, pinned to its deployment where it has one. */
	readonly summaryURL: string;
	/** The release's protein and carb filter choices, whichever recipes are saved. */
	readonly mealOptions: MealFilterOptions;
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

/** A reader's change to what the library shows. */
export interface LibraryChange {
	readonly collection?: RecipeType;
	readonly query?: string;
	readonly settings?: SavedSettings;
}

/** What the library shows: the saved collection or the release's library, for these choices. */
type LibraryInputs = Required<LibraryChange> & { readonly saved: boolean };

/** Where the reader was on the page: scrolled to `scrollY`, having opened `openedId` ("" for none). */
export interface VisitPosition {
	readonly scrollY: number;
	readonly openedId: string;
}

/**
 * The library as the reader left it, kept in its history entry so Back
 * restores the results with every card loaded, in their order and with their
 * shuffle seed, the search, and how far the reader had loaded and scrolled.
 */
interface LibraryVisit extends VisitPosition, Omit<LibraryInputs, "settings"> {
	/** The key of the inputs `result` answers; settings changed on another page give Back a different one. */
	readonly shownKey: string;
	/** How many of the result's cards were showing. */
	readonly limit: number;
	/** Whether the whole library had loaded, so these filters are the reader's own. */
	readonly filtersChecked: boolean;
	readonly result: BrowseResult;
}

/**
 * A download of the release's library or read of the saved one, for the
 * inputs as they were when it began: to replace the results, to complete
 * results left partial, or to replace them in a fresh order.
 */
interface Job {
	readonly source: "library" | "saved";
	readonly purpose: "replace" | "complete" | "shuffle";
	readonly seed: string;
	/** Whether the reader asked for the next batch, which shows once the job answers. */
	thenShowMore: boolean;
	/** How many cards show once the job answers, where it finds that many. */
	limit: number;
	readonly inputs: LibraryInputs;
	readonly abort: AbortController;
	/** Resolves to whether the job's answer showed: false once it fails or is dropped. */
	readonly shown: PromiseWithResolvers<boolean>;
}

type FailureReason = BrowseDownloadFailure | "SAVED_UNREADABLE";

/** The settings a reader starts with before any are saved. */
const DEFAULT_SETTINGS: SavedSettings = {
	servings: BASE_SERVINGS,
	familyDiners: 0,
	units: "us",
	filters: DEFAULT_FILTERS,
	appliancesOnHand: defaultAppliances,
	familyChoice: {},
};
const FAILURE_MESSAGES: Readonly<Record<FailureReason, string>> = {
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
	SAVED_UNREADABLE:
		"Saved recipes could not be read. Retry when storage is available.",
};
const SLOW_CONNECTION = /^(?:slow-2g|2g|3g)$/u;
/** How long the library waits, once idle, before downloading the rest in the background. */
const BACKGROUND_DELAY_MS = 400;
/** The history entry field a visit is kept in. */
const VISIT_KEY = "recipeList";

/** Identifies what inputs show: equal keys show the same recipes. */
const keyOf = ({ saved, collection, query, settings }: LibraryInputs) =>
	JSON.stringify([
		saved,
		collection,
		query,
		settings.servings,
		settings.filters,
		settings.appliancesOnHand,
	]);

/** Where a visit left the reader. */
const positionOf = ({ scrollY, openedId }: LibraryVisit): VisitPosition => ({
	scrollY,
	openedId,
});

/** Loads a module split out of the startup bundle; failing to fetch it is a failed download. */
const lazily = <Module>(load: () => Promise<Module>): Promise<Module> =>
	load().catch((cause: unknown) => {
		throw new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE", { cause });
	});

/**
 * Whether `value` is a visit this release left in history. The browser keeps
 * history across releases, so a visit another release wrote, in whatever
 * shape it had, is none to restore.
 */
function isVisitOf(value: unknown, release: ReleaseId): value is LibraryVisit {
	const { result } = fieldsOf(value);
	const { release: written } = fieldsOf(result);
	return written === release;
}

/** The Network Information API's connection, where the browser offers one. */
function connectionOf() {
	if (!("connection" in navigator)) return null;
	const { connection } = navigator;
	if (!(connection instanceof EventTarget)) return null;
	const { saveData, effectiveType } = fieldsOf(connection);
	return {
		target: connection,
		saveData: saveData === true,
		effectiveType: isString(effectiveType) ? effectiveType : "",
	};
}

/**
 * The library for `page`; `onChange` runs whenever its `view` changes. It
 * reads nothing from the browser until `start`.
 */
export function createRecipeLibrary(page: LibraryPage, onChange: () => void) {
	const { release, summaryURL } = page.initial;
	const libraryDownload = createBrowseDownloader(browseLibraryDownload);
	// The search download shares the summary library's deployment pin.
	const queryStart = summaryURL.indexOf("?");
	const pin = queryStart === -1 ? "" : summaryURL.slice(queryStart);
	let searchDownload: BrowseDownloader<BrowseSearch> | null = null;

	/** "left" from pagehide until the page shows again from the back/forward cache. */
	let phase: "waiting" | "running" | "left" | "stopped" = "waiting";
	let inputs: LibraryInputs = {
		saved: page.saved,
		collection: page.collection,
		query: "",
		settings: DEFAULT_SETTINGS,
	};
	/** The key of the inputs the results show, or that the job under way fetches. */
	let resultsKey = page.saved ? "" : keyOf(inputs);
	/** The key of the inputs the results answer, behind `resultsKey` until the job under way does; "" for none. */
	let shownKey = resultsKey;
	/** Every card loaded so far, in the order shown, with the controls' availability. */
	let result: BrowseResult = page.initial;
	let visibleLimit = RECIPE_BATCH_SIZE;
	/** The recipes saved on this device, as last read while the saved collection shows. */
	let savedRecipes: SavedRecipes = { current: [], older: [] };
	let job: Job | null = null;
	/** Why the last job failed, and that job, which a retry repeats. */
	let failure: { readonly reason: FailureReason; readonly retry: Job } | null =
		null;
	/** Whether a download showed the page's release to be outdated; then only an update helps. */
	let outdated = false;
	/** Whether the first full browse has checked the reader's saved filters against the usual kitchen. */
	let filtersChecked = false;
	/** A returning reader's saved-collection visit, restored once the saved list answers. */
	let pendingVisit: LibraryVisit | null = null;
	/** The job the reader left the page during, which starts again if the page shows again. */
	let interrupted: Job | null = null;
	let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
	const watching = new AbortController();
	const returned = Promise.withResolvers<VisitPosition | null>();
	/** Reads the settings as the reader's other pages left them; null when they cannot be read. */
	let readStored: () => SavedSettings | null = () => null;

	const nothingSaved = (seed: string): BrowseResult => ({
		...page.initial,
		cards: [],
		total: 0,
		nextPage: null,
		seed,
	});

	/** The library as it renders: every control stays disabled until it has started. */
	const view = () => ({
		started: phase !== "waiting",
		...inputs,
		filterChoices: result.filterChoices,
		total: result.total,
		shown: result.cards.slice(0, visibleLimit),
		hasMore: visibleLimit < result.total,
		loading: job?.source === "library",
		shuffling: job?.purpose === "shuffle",
		busy: job !== null,
		failure: failure && {
			message: FAILURE_MESSAGES[failure.reason],
			/** "update" needs the page's newer release; "retry" repeats what failed. */
			remedy:
				outdated && failure.reason !== "SAVED_UNREADABLE" ? "update" : "retry",
		},
		/** Saved recipes this release cannot browse; only their saved pages open. */
		olderSaved: savedRecipes.older,
	});

	/** Shows the library as it now is, and keeps the background download's timer running exactly while one is due. */
	function render() {
		if (backgroundDue())
			backgroundTimer ??= setTimeout(() => {
				backgroundTimer = undefined;
				if (!backgroundDue()) return;
				begin("complete");
				render();
			}, BACKGROUND_DELAY_MS);
		else {
			clearTimeout(backgroundTimer);
			backgroundTimer = undefined;
		}
		if (phase === "running") onChange();
	}

	/** Whether to download the rest of the results in the background: not on a hidden page, Data Saver or a slow connection. */
	function backgroundDue(): boolean {
		if (phase !== "running" || inputs.saved || job || failure) return false;
		const connection = connectionOf();
		return (
			result.nextPage !== null &&
			navigator.onLine &&
			!document.hidden &&
			!connection?.saveData &&
			!SLOW_CONNECTION.test(connection?.effectiveType ?? "")
		);
	}

	/**
	 * Starts a job for the current inputs, ordered by `seed`. It reads the
	 * saved collection while that shows, else downloads the release's library.
	 */
	function begin(
		purpose: Job["purpose"],
		seed = result.seed,
		thenShowMore = false,
		limit = RECIPE_BATCH_SIZE,
	): Job {
		const started: Job = {
			source: inputs.saved ? "saved" : "library",
			purpose,
			seed,
			thenShowMore,
			limit,
			inputs,
			abort: new AbortController(),
			shown: Promise.withResolvers(),
		};
		job = started;
		void run(started);
		return started;
	}

	/** Ends the job under way: shown, or failed. */
	function end(shown: boolean) {
		job?.shown.resolve(shown);
		job = null;
	}

	/** Resolves once no job is under way: to whether the last one's answer showed. */
	async function settled(): Promise<boolean> {
		if (!job) return false;
		const shown = await job.shown.promise;
		// Another job can have taken this one's place.
		return job ? settled() : shown;
	}

	/** Aborts the job under way; whatever it still answers is ignored. */
	function drop() {
		job?.abort.abort();
		end(false);
	}

	/** Settles a returning reader's saved visit: at `position` once it shows, else null. */
	function settleVisit(position: VisitPosition | null) {
		if (!pendingVisit) return;
		pendingVisit = null;
		returned.resolve(position);
	}

	/** The limit grows by a batch, up to the cards loaded. */
	function showMore() {
		visibleLimit = Math.min(
			result.cards.length,
			result.total,
			visibleLimit + RECIPE_BATCH_SIZE,
		);
	}

	/** Changes the inputs, fetching their results afresh unless the results already show them. */
	function setInputs(next: LibraryInputs) {
		inputs = next;
		if (keyOf(next) === resultsKey) return;
		drop();
		settleVisit(null);
		resultsKey = keyOf(next);
		failure = null;
		begin("replace");
	}

	/** The saved collection takes over whenever the reader is offline, and gives way when they reconnect. */
	function networkChanged() {
		if (phase !== "running") return;
		const saved = page.saved || !navigator.onLine;
		if (saved && !inputs.saved) {
			result = { ...result, cards: [], total: 0, nextPage: null };
			shownKey = "";
		}
		setInputs({ ...inputs, saved });
		render();
	}

	/**
	 * The reader leaves the page (pagehide): the browser cancels whatever the
	 * page still has in flight, which is no failure of the library's, so the
	 * job under way is dropped and starts again should the page show again.
	 */
	function leave() {
		if (phase !== "running") return;
		phase = "left";
		interrupted = job;
		drop();
		render();
	}

	/**
	 * The page shows again from the back/forward cache: the network as it is
	 * now, and the settings another page may have changed, decide what shows.
	 */
	function show() {
		if (phase !== "left") return;
		phase = "running";
		const plan = interrupted;
		interrupted = null;
		const limit = visibleLimit;
		inputs = { ...inputs, settings: readStored() ?? inputs.settings };
		networkChanged();
		if (job) job.limit = limit;
		else if (plan) {
			begin(plan.purpose, plan.seed, plan.thenShowMore, plan.limit);
			render();
		}
	}

	/** The release's search index, from its module split out of the startup bundle. */
	async function search(): Promise<BrowseSearch> {
		const { browseSearchDownload, browseSearchPath } = await lazily(
			() => import("./recipe-browse-search.js"),
		);
		searchDownload ??= createBrowseDownloader(browseSearchDownload);
		return searchDownload(release, browseSearchPath(release) + pin);
	}

	/** `recipes` as `job` shows them, filtered, searched and in its seed's order. */
	async function browsePage(recipes: readonly BrowseRecipe[], mine: Job) {
		const { collection, query, settings } = mine.inputs;
		// Filtering and search load on first use, outside the startup bundle.
		const { createBrowseLibraryPage } = await lazily(
			() => import("./recipe-summary.js"),
		);
		let browsing: BrowseState = { settings, query, seed: mine.seed };
		// The release's search index downloads only to search it; saved recipes
		// are published in full, so a search indexes them itself.
		if (query.trim() && mine.source === "library") {
			const searchIndex = (await search()).index(settings.servings);
			browsing = { ...browsing, searchIndex };
		}
		return createBrowseLibraryPage(recipes, collection, browsing, release);
	}

	async function run(mine: Job) {
		let answer: BrowseResult;
		let listed: SavedRecipes | undefined;
		try {
			if (mine.source === "saved") {
				const { listSavedRecipes } = await import("./recipe-offline.js");
				listed = await listSavedRecipes();
				const recipes = listed.current.map(({ recipe }) => recipe);
				answer = recipes.length
					? { ...(await browsePage(recipes, mine)), nextPage: null }
					: nothingSaved(mine.seed);
			} else {
				// Runs alongside other tabs' browses, never while a new recipe worker
				// activates; one still waiting when the job aborts never runs.
				answer = await withRecipeBrowse(mine.abort.signal, async () => {
					const library = await libraryDownload(release, summaryURL);
					return browsePage(library.recipes, mine);
				});
			}
		} catch (error) {
			if (job === mine) failed(mine, error);
			return;
		}
		if (job !== mine) return;
		const complete = mine.purpose === "complete";
		if (!(listed || filtersChecked)) {
			filtersChecked = true;
			// Settings saved before the collection changed can rule out every recipe
			// in the reader's usual kitchen; the first full browse then clears the filters.
			if (!(complete || answer.filterChoices.matchesDefaultInventory)) {
				drop();
				const settings = { ...inputs.settings, filters: DEFAULT_FILTERS };
				setInputs({ ...inputs, settings });
				if (job) job.limit = mine.limit;
				render();
				return;
			}
		}
		if (listed) savedRecipes = listed;
		if (complete) {
			// Every card loaded so far, then those added, with the newer copy of each.
			const byId = new Map(result.cards.map((card) => [card.id, card]));
			for (const card of answer.cards) byId.set(card.id, card);
			result = { ...answer, cards: [...byId.values()] };
		} else {
			result = answer;
			shownKey = resultsKey;
			visibleLimit = Math.max(
				RECIPE_BATCH_SIZE,
				Math.min(result.cards.length, mine.limit),
			);
		}
		failure = null;
		if (mine.thenShowMore) showMore();
		settleVisit(pendingVisit && positionOf(pendingVisit));
		end(true);
		render();
	}

	function failed(mine: Job, error: unknown) {
		let reason: FailureReason;
		if (mine.source === "saved") {
			reason = "SAVED_UNREADABLE";
			reportFailure(
				"recipe-offline",
				"Saved recipes could not be read.",
				error,
			);
		} else if (error instanceof BrowseDownloadError) {
			reason = error.code;
			// An installed app opens on the release it has, whose downloads a newer
			// deployment no longer serves; updating is that page's next step, not a
			// failure. The production sanity check covers the live release's own.
			if (reason !== "RECIPE_RELEASE_RETIRED")
				reportFailure("recipe-browse", "Recipe browse failed.", error);
		} else {
			// Downloads fail only as BrowseDownloadErrors, so anything else is a
			// fault in the page's own code: it is raised as one, while the reader
			// keeps the results they had and a retry, which repeats the browse.
			reason = "RECIPE_DOWNLOAD_UNAVAILABLE";
			window.reportError(error);
		}
		failure = { reason, retry: mine };
		outdated ||=
			reason === "RECIPE_RELEASE_MISMATCH" ||
			reason === "RECIPE_RELEASE_RETIRED";
		end(false);
		render();
	}

	return {
		get view() {
			return view();
		},
		/**
		 * Starts browsing with the reader's settings, the collection the saved
		 * view's link names and the history entry's state. A visit's results
		 * are read afresh when the settings changed since, as they can on another
		 * page. Resolves to where the returning reader was once their cards show,
		 * or to null when there is no visit to return to. `stored` reads the
		 * settings again whenever the page shows from the back/forward cache.
		 */
		start(
			settings: SavedSettings,
			savedCollection: RecipeType | null,
			history: unknown,
			stored: () => SavedSettings | null,
		): Promise<VisitPosition | null> {
			phase = "running";
			readStored = stored;
			const saved = page.saved || !navigator.onLine;
			const visit = fieldsOf(history)[VISIT_KEY];
			const returning =
				isVisitOf(visit, release) && visit.saved === saved ? visit : null;
			if (returning) {
				({ filtersChecked } = returning);
				visibleLimit = Math.max(RECIPE_BATCH_SIZE, returning.limit);
			}
			const next: LibraryInputs = {
				saved,
				collection:
					returning?.collection ??
					(saved ? savedCollection : null) ??
					page.collection,
				query: returning?.query ?? "",
				settings,
			};
			if (saved) {
				// The saved collection shows once the saved list answers.
				result = nothingSaved(returning?.result.seed ?? result.seed);
				resultsKey = "";
				shownKey = "";
			} else if (returning) {
				result = returning.result;
				resultsKey = returning.shownKey;
				shownKey = resultsKey;
			}
			setInputs(next);
			// Results read afresh show as many cards as the reader had loaded.
			if (returning && job) job.limit = returning.limit;
			// A saved visit's place waits for its saved list; any other's is ready.
			if (saved && returning) pendingVisit = returning;
			else returned.resolve(returning && positionOf(returning));
			const options = { signal: watching.signal };
			document.addEventListener("visibilitychange", networkChanged, options);
			window.addEventListener("online", networkChanged, options);
			window.addEventListener("offline", networkChanged, options);
			connectionOf()?.target.addEventListener(
				"change",
				networkChanged,
				options,
			);
			window.addEventListener("pagehide", leave, options);
			window.addEventListener("pageshow", show, options);
			render();
			return returned.promise;
		},
		settled,
		update(change: LibraryChange) {
			setInputs({ ...inputs, ...change });
			render();
		},
		/** Shows the next batch of cards, downloading them first if need be; resolves to whether more show. */
		loadMore(): Promise<boolean> {
			if (failure) return Promise.resolve(false);
			// Every download fetches all the matches, so the job under way brings the next batch.
			if (job) {
				job.thenShowMore = true;
				return job.shown.promise;
			}
			if (visibleLimit < result.cards.length || result.nextPage === null) {
				const before = visibleLimit;
				showMore();
				render();
				return Promise.resolve(visibleLimit > before);
			}
			const started = begin("complete", result.seed, true);
			render();
			return started.shown.promise;
		},
		/** Repeats what failed; resolves to whether that showed the next batch. */
		async retry() {
			if (!failure)
				throw new Error("The recipe library has no failure to retry.");
			const { retry } = failure;
			failure = null;
			const completes = retry.purpose === "complete";
			const started = begin(retry.purpose, retry.seed, completes, retry.limit);
			render();
			return (await started.shown.promise) && completes;
		},
		/** Shows the matches in a fresh order; resolves to whether the new order shows. */
		shuffle(): Promise<boolean> {
			if (result.total < 2 || job?.purpose === "shuffle")
				return Promise.resolve(false);
			const seed = crypto.randomUUID();
			// With every match loaded they reorder in place, as a fresh seed orders
			// the whole library; otherwise they are fetched again in the new order.
			if (!job && result.cards.length === result.total) {
				const universe = inputs.saved ? savedRecipes.current : page.recipeIndex;
				const ids = orderRecipeIds(
					universe.map(({ id }) => id),
					seed,
				);
				const rank = ({ id }: RecipeCardSummary) => {
					const found = ids.indexOf(id);
					if (found === -1)
						throw new Error(`Recipe ${id} is not in the library it shows.`);
					return found;
				};
				const cards = [...result.cards].sort((a, b) => rank(a) - rank(b));
				result = { ...result, cards, seed };
				visibleLimit = RECIPE_BATCH_SIZE;
				render();
				return Promise.resolve(true);
			}
			drop();
			failure = null;
			const started = begin("shuffle", seed);
			render();
			return started.shown.promise;
		},
		/** Recipe `id`'s saved copy, while the saved collection shows; else null. */
		savedRecipe: (id: string): SavedRecipe | null =>
			inputs.saved
				? (savedRecipes.current.find((recipe) => recipe.id === id) ?? null)
				: null,
		/** History `state` with the library kept in it as it is, the reader at `position`. */
		withVisit(state: unknown, position: VisitPosition) {
			const { saved, collection, query } = inputs;
			const visit: LibraryVisit = {
				...position,
				saved,
				collection,
				query,
				shownKey,
				limit: visibleLimit,
				filtersChecked,
				result,
			};
			return { ...(isRecord(state) ? state : {}), [VISIT_KEY]: visit };
		},
		/** Stops every request, timer and watch; whatever is still under way is ignored. */
		dispose() {
			phase = "stopped";
			drop();
			settleVisit(null);
			watching.abort();
			render();
		},
	};
}

/**
 * Old blogthedata.com posts link to /recipes/#<recipe-id>. A retired id leads
 * to its notice (`recipeId` null); a published one to its page, with the
 * link's settings spelled out when it named any so they override the
 * reader's saved ones. Any other link stays on the library: null.
 */
export function legacyRedirect(
	url: URL,
	recipeIndex: readonly RecipeIndexEntry[],
	link: RecipeLink,
): { readonly href: string; readonly recipeId: string | null } | null {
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
