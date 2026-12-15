// The recipe library island's shell around its state machine
// (recipe-library-state.ts): it feeds the machine the reader's actions,
// network changes, the page's comings and goings, timer ticks and download
// answers, and runs the effects the machine returns: downloads under the
// browse lock, aborts, failure reports, timers and network and page watches.
// It holds no browsing rule of its own.
import { fieldsOf, isString } from "../../lib/guards.js";
import type { BrowseState } from "./recipe-browse.js";
import { withRecipeBrowse } from "./recipe-browse-coordination.js";
import {
	BrowseDownloadError,
	type BrowseDownloader,
	createBrowseDownloader,
} from "./recipe-browse-download.js";
import { browseLibraryDownload } from "./recipe-browse-library.js";
import type { BrowseSearch } from "./recipe-browse-search.js";
import { reportFailure } from "./recipe-failures.js";
import {
	backgroundDue,
	initialLibraryState,
	type LibraryChange,
	type LibraryEffect,
	type LibraryEvent,
	type LibraryInputs,
	type LibraryPage,
	type LibraryStart,
	type LibraryView,
	type LibraryWork,
	libraryView,
	libraryVisit,
	type NetworkConditions,
	savedRecipe,
	shuffleable,
	transition,
	type WorkOutcome,
} from "./recipe-library-state.js";
import type { LibraryVisit, VisitPosition } from "./recipe-library-visit.js";
import type { SavedRecipe } from "./recipe-offline-protocol.js";
import type { BrowseResult } from "./recipe-summary.js";
import {
	type RecipeLink,
	recipeBrowseHref,
	recipeHref,
	retiredRecipePath,
	SETTINGS_PARAMS,
} from "./recipe-url.js";
import type { RecipeIndexEntry } from "./types.js";

export interface LibraryController {
	readonly view: LibraryView;
	/**
	 * Starts browsing from the reader's `start`. Resolves to where the
	 * returning reader was once their visit's cards show, or to null when
	 * there is no visit to return to. When the reader leaves the page, the
	 * work under way is dropped, so the browser cancelling its requests is no
	 * failure; it starts again if the page shows again.
	 */
	start(start: LibraryStart): Promise<VisitPosition | null>;
	update(change: LibraryChange): void;
	/** Shows the next batch of cards, downloading them first if need be; resolves to whether more show. */
	loadMore(): Promise<boolean>;
	/** Repeats what failed; resolves to whether that showed the next batch. */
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

/** How long the library waits, once idle, before downloading the rest in the background. */
const BACKGROUND_DELAY_MS = 400;

/** Loads a module split out of the startup bundle; failing to fetch it is a failed download. */
const lazily = <Module>(load: () => Promise<Module>): Promise<Module> =>
	load().catch((cause: unknown) => {
		throw new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE", { cause });
	});

/** Work started and not yet ended: how to abort it, and what its callers wait on. */
interface Running {
	readonly abort: AbortController;
	readonly outcome: PromiseWithResolvers<WorkOutcome>;
}

/** Network conditions as the browser reports them. */
function readNetwork(): NetworkConditions {
	const connection = connectionOf();
	return {
		online: navigator.onLine,
		hidden: document.hidden,
		saveData: connection?.saveData ?? false,
		effectiveType: connection?.effectiveType ?? "",
	};
}

/** Calls `changed` whenever the network conditions may have changed; returns the function that stops. */
function watchNetwork(changed: () => void): () => void {
	const connection = connectionOf()?.target;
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
}

/**
 * Calls `left` when the reader leaves the page (pagehide) and `shown`
 * whenever it shows (pageshow); returns the function that stops.
 */
function watchPage(left: () => void, shown: () => void): () => void {
	window.addEventListener("pagehide", left);
	window.addEventListener("pageshow", shown);
	return () => {
		window.removeEventListener("pagehide", left);
		window.removeEventListener("pageshow", shown);
	};
}

export function createLibraryController(
	page: LibraryPage,
	onChange: (view: LibraryView) => void,
): LibraryController {
	const { release, summaryURL } = page.initial;
	const libraryDownload = createBrowseDownloader(browseLibraryDownload);
	// The search download shares the summary library's deployment pin.
	const queryStart = summaryURL.indexOf("?");
	const pin = queryStart === -1 ? "" : summaryURL.slice(queryStart);
	let searchDownload: BrowseDownloader<BrowseSearch> | null = null;
	let state = initialLibraryState(page);
	let view = libraryView(state);
	const running = new Map<number, Running>();
	const returned = Promise.withResolvers<VisitPosition | null>();
	let cancelBackground: (() => void) | null = null;
	let stopWatching: (() => void) | null = null;

	function dispatch(event: LibraryEvent) {
		const before = state;
		const next = transition(page, state, event);
		state = next.state;
		for (const effect of next.effects) run(effect);
		keepBackground();
		if (state !== before && state.phase === "running") {
			view = libraryView(state);
			onChange(view);
		}
	}

	function run(effect: LibraryEffect) {
		switch (effect.type) {
			case "start": {
				const abort = new AbortController();
				running.set(effect.work.ticket, {
					abort,
					outcome: Promise.withResolvers(),
				});
				void (effect.work.source === "library"
					? browse(effect.work, abort.signal)
					: list(effect.work));
				return;
			}
			case "abort":
				running.get(effect.ticket)?.abort.abort();
				return;
			case "finish":
				running.get(effect.ticket)?.outcome.resolve(effect.outcome);
				running.delete(effect.ticket);
				return;
			case "report":
				reportFailure(effect.category, effect.message, effect.cause);
				return;
			case "fault":
				window.reportError(effect.error);
				return;
			case "return":
				returned.resolve(effect.position);
				return;
			default:
				throw new TypeError(
					`Unknown recipe library effect: ${JSON.stringify(effect satisfies never)}`,
				);
		}
	}

	/** Keeps the background download's timer running exactly while one is due. */
	function keepBackground() {
		const due = backgroundDue(state);
		if (due && !cancelBackground) {
			const timer = setTimeout(() => {
				cancelBackground = null;
				dispatch({ type: "idle" });
			}, BACKGROUND_DELAY_MS);
			cancelBackground = () => clearTimeout(timer);
		} else if (!due && cancelBackground) {
			cancelBackground();
			cancelBackground = null;
		}
	}

	/** How the work with `ticket` ends. */
	function outcomeOf({ ticket }: LibraryWork): Promise<WorkOutcome> {
		const work = running.get(ticket);
		if (!work) throw new Error(`Recipe library work ${ticket} is not running.`);
		return work.outcome.promise;
	}

	/**
	 * The page release's search index, downloaded only to search. Its module,
	 * split out of the startup bundle, loads on first use; one that fails to
	 * load fails the search as a download the reader can retry.
	 */
	async function search(): Promise<BrowseSearch> {
		const { browseSearchDownload, browseSearchPath } = await lazily(
			() => import("./recipe-browse-search.js"),
		);
		searchDownload ??= createBrowseDownloader(browseSearchDownload);
		return searchDownload(release, browseSearchPath(release) + pin);
	}

	/** The results for `inputs` in `seed`'s order, from the release's library. */
	async function results(
		{ collection, query, settings }: LibraryInputs,
		seed: string,
	): Promise<BrowseResult> {
		const library = await libraryDownload(release, summaryURL);
		// Filtering and search load on first use, outside the startup bundle.
		const { createBrowseLibraryPage } = await lazily(
			() => import("./recipe-summary.js"),
		);
		const browsing: BrowseState = { settings, query, seed };
		if (!query.trim())
			return createBrowseLibraryPage(
				library.recipes,
				collection,
				browsing,
				release,
			);
		const index = await search();
		const { browseLibraryState } = await lazily(
			() => import("./recipe-browse-search.js"),
		);
		return createBrowseLibraryPage(
			library.recipes,
			collection,
			browseLibraryState(index, browsing),
			release,
		);
	}

	async function browse(
		{ ticket, inputs, seed }: LibraryWork,
		signal: AbortSignal,
	) {
		let answer: LibraryEvent;
		try {
			// Runs alongside other tabs' browses, never while a new recipe worker
			// activates; one still waiting when `signal` aborts never runs.
			const result = await withRecipeBrowse(signal, () =>
				results(inputs, seed),
			);
			answer = { type: "browsed", ticket, result };
		} catch (error) {
			answer = { type: "failed", ticket, error };
		}
		dispatch(answer);
	}

	async function list({ ticket, inputs, seed }: LibraryWork) {
		let answer: LibraryEvent;
		try {
			const { listSavedRecipes } = await import("./recipe-offline.js");
			const listed = await listSavedRecipes();
			let result: BrowseResult | null = null;
			if (listed.current.length) {
				const { createBrowseLibraryPage } = await lazily(
					() => import("./recipe-summary.js"),
				);
				const { collection, query, settings } = inputs;
				result = createBrowseLibraryPage(
					listed.current.map(({ recipe }) => recipe),
					collection,
					{ settings, query, seed },
					release,
				);
			}
			answer = { type: "listed", ticket, listed, result };
		} catch (error) {
			answer = { type: "failed", ticket, error };
		}
		dispatch(answer);
	}

	return {
		get view() {
			return view;
		},
		start(start) {
			dispatch({ type: "start", start, network: readNetwork() });
			const stopNetwork = watchNetwork(() => {
				dispatch({ type: "network", network: readNetwork() });
			});
			const stopPage = watchPage(
				() => dispatch({ type: "leave" }),
				() => dispatch({ type: "show", network: readNetwork() }),
			);
			stopWatching = () => {
				stopNetwork();
				stopPage();
			};
			return returned.promise;
		},
		update(change) {
			dispatch({ type: "change", change });
		},
		async loadMore() {
			const before = state.visibleLimit;
			dispatch({ type: "more" });
			const { work } = state;
			if (work?.thenShowMore) return (await outcomeOf(work)) === "shown";
			return state.visibleLimit > before;
		},
		async retry() {
			dispatch({ type: "retry" });
			const { work } = state;
			if (!work) throw new Error("A retry started no recipe library work.");
			return (await outcomeOf(work)) === "shown" && work.thenShowMore;
		},
		async shuffle() {
			if (!shuffleable(state)) return false;
			dispatch({ type: "shuffle", seed: crypto.randomUUID() });
			const { work } = state;
			return work?.purpose === "shuffle"
				? (await outcomeOf(work)) === "shown"
				: true;
		},
		savedRecipe: (id) => savedRecipe(state, id),
		visit: (position) => libraryVisit(state, position),
		dispose() {
			dispatch({ type: "stop" });
			stopWatching?.();
			stopWatching = null;
		},
	};
}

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
