// The recipe library island's shell around its state machine
// (recipe-library-state.ts): it feeds the machine the reader's actions,
// network changes, the page's comings and goings, timer ticks and download
// answers, and runs the effects the machine returns through the ports it is
// given: downloads under the browse lock, aborts, failure reports, timers and
// network and page watches. It holds no browsing rule of its own. Only
// `browserLibraryPorts` touches a browser window.
import { browserTimers } from "../../lib/browser-ports.ts";
import { fieldsOf, isString } from "../../lib/guards.ts";
import type { ReportFault, Timers } from "../../lib/ports.ts";
import type { ReleaseId } from "../../lib/release-id.ts";
import type { BrowseState } from "./recipe-browse.ts";
import { withRecipeBrowse } from "./recipe-browse-coordination.ts";
import {
	BrowseDownloadError,
	type BrowseDownloader,
	createBrowseDownloader,
} from "./recipe-browse-download.ts";
import {
	type BrowseLibrary,
	browseLibraryDownload,
} from "./recipe-browse-library.ts";
import type { BrowseSearch } from "./recipe-browse-search.ts";
import { browserDownloadPorts, type DownloadPorts } from "./recipe-download.ts";
import { browserFailureReport, type ReportFailure } from "./recipe-failures.ts";
import {
	backgroundDue,
	type InitialBrowse,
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
} from "./recipe-library-state.ts";
import type { LibraryVisit, VisitPosition } from "./recipe-library-visit.ts";
import type { SavedRecipe, SavedRecipes } from "./recipe-offline-protocol.ts";
import type { BrowseResult } from "./recipe-summary.ts";
import {
	type RecipeLink,
	recipeBrowseHref,
	recipeHref,
	retiredRecipePath,
	SETTINGS_PARAMS,
} from "./recipe-url.ts";
import type { RecipeIndexEntry } from "./types.ts";

interface NetworkPort {
	read(): NetworkConditions;
	/** Calls `changed` whenever the conditions may have changed; returns the function that stops. */
	watch(changed: () => void): () => void;
}

/** The page's lifecycle: the reader leaving it, and it showing again. */
interface PagePort {
	/**
	 * Calls `left` when the reader leaves the page (pagehide) and `shown`
	 * whenever it shows (pageshow); returns the function that stops.
	 */
	watch(left: () => void, shown: () => void): () => void;
}

export interface LibraryPorts {
	/** The page release's summary library. */
	readonly library: () => Promise<BrowseLibrary>;
	/** The page release's search index, downloaded only to search. */
	readonly search: () => Promise<BrowseSearch>;
	/** The recipes saved on this device. */
	readonly listSaved: () => Promise<SavedRecipes>;
	/**
	 * Runs one browse alongside other tabs' browses, never while a new recipe
	 * worker activates. A browse still waiting when `signal` aborts rejects
	 * with the signal's reason and never runs.
	 */
	readonly browseLock: <Result>(
		signal: AbortSignal,
		run: () => Promise<Result>,
	) => Promise<Result>;
	/** A fresh shuffle seed. */
	readonly newSeed: () => string;
	readonly timers: Timers;
	readonly network: NetworkPort;
	readonly page: PagePort;
	readonly reportFailure: ReportFailure;
	readonly reportFault: ReportFault;
}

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

export function createLibraryController(
	page: LibraryPage,
	ports: LibraryPorts,
	onChange: (view: LibraryView) => void,
): LibraryController {
	const { release } = page.initial;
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
				ports.reportFailure(effect.category, effect.message, effect.cause);
				return;
			case "fault":
				ports.reportFault(effect.error);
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
		if (due && !cancelBackground)
			cancelBackground = ports.timers.after(BACKGROUND_DELAY_MS, () => {
				cancelBackground = null;
				dispatch({ type: "idle" });
			});
		else if (!due && cancelBackground) {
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

	/** The results for `inputs` in `seed`'s order, from the release's library. */
	async function results(
		{ collection, query, settings }: LibraryInputs,
		seed: string,
	): Promise<BrowseResult> {
		const library = await ports.library();
		// Filtering and search load on first use, outside the startup bundle.
		const { createBrowseLibraryPage } = await lazily(
			() => import("./recipe-summary.ts"),
		);
		const browsing: BrowseState = { settings, query, seed };
		if (!query.trim())
			return createBrowseLibraryPage(
				library.recipes,
				collection,
				browsing,
				release,
			);
		const search = await ports.search();
		const { browseLibraryState } = await lazily(
			() => import("./recipe-browse-search.ts"),
		);
		return createBrowseLibraryPage(
			library.recipes,
			collection,
			browseLibraryState(search, browsing),
			release,
		);
	}

	async function browse(
		{ ticket, inputs, seed }: LibraryWork,
		signal: AbortSignal,
	) {
		let answer: LibraryEvent;
		try {
			const result = await ports.browseLock(signal, () =>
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
			const listed = await ports.listSaved();
			let result: BrowseResult | null = null;
			if (listed.current.length) {
				const { createBrowseLibraryPage } = await lazily(
					() => import("./recipe-summary.ts"),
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
			dispatch({ type: "start", start, network: ports.network.read() });
			const stopNetwork = ports.network.watch(() => {
				dispatch({ type: "network", network: ports.network.read() });
			});
			const stopPage = ports.page.watch(
				() => dispatch({ type: "leave" }),
				() => dispatch({ type: "show", network: ports.network.read() }),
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
			dispatch({ type: "shuffle", seed: ports.newSeed() });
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

/** The page's pagehide and pageshow events. */
const browserPage = (window: Window & typeof globalThis): PagePort => ({
	watch(left, shown) {
		window.addEventListener("pagehide", left);
		window.addEventListener("pageshow", shown);
		return () => {
			window.removeEventListener("pagehide", left);
			window.removeEventListener("pageshow", shown);
		};
	},
});

/** What the search port uses of the search module it loads on first use. */
type SearchModule = Pick<
	typeof import("./recipe-browse-search.ts"),
	"browseSearchDownload" | "browseSearchPath"
>;

/**
 * The library's search port: loads the search module, split out of the
 * startup bundle, on first use, then downloads `release`'s search through
 * `downloads` with the summary library's deployment `pin`. A module that
 * fails to load fails the search as a download the reader can retry.
 */
export function lazySearchPort(
	load: () => Promise<SearchModule>,
	downloads: DownloadPorts,
	release: ReleaseId,
	pin: string,
): LibraryPorts["search"] {
	let search: BrowseDownloader<BrowseSearch> | null = null;
	return async () => {
		const { browseSearchDownload, browseSearchPath } = await lazily(load);
		search ??= createBrowseDownloader(downloads, browseSearchDownload);
		return search(release, browseSearchPath(release) + pin);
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
	return {
		library: () => library(release, summaryURL),
		search: lazySearchPort(
			() => import("./recipe-browse-search.ts"),
			downloads,
			release,
			pin,
		),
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
		page: browserPage(window),
		reportFailure: browserFailureReport(window.console),
		reportFault: (error) => window.reportError(error),
	};
}
