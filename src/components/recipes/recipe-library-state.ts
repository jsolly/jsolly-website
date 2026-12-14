// The recipe library's browsing rules, as a pure state machine: which cards
// show for the reader's collection, search and settings, when more download,
// how shuffling orders them, when the saved collection takes over and which
// failures a reader can retry or must update past, and what stops while the
// reader is away from the page. `transition` takes the library's state and
// one event and returns the next state with the effects the caller must run:
// downloads, aborts, reports and answers to waiting callers. It performs none
// of them, and reads no clock, network or storage.
import {
	BASE_SERVINGS,
	DEFAULT_FILTERS,
	defaultAppliances,
	RECIPE_BATCH_SIZE,
} from "./constants.js";
import {
	BrowseDownloadError,
	type BrowseDownloadFailure,
} from "./recipe-browse-download.js";
import type { RecipeFailureCategory } from "./recipe-failures.js";
import type { LibraryVisit, VisitPosition } from "./recipe-library-visit.js";
import type {
	OlderSavedRecipe,
	SavedRecipe,
	SavedRecipes,
} from "./recipe-offline-protocol.js";
import { orderRecipeIds } from "./recipe-order.js";
import { APPLIANCE_KEYS } from "./recipe-settings.js";
import type { BrowseResult, FilterChoices } from "./recipe-summary.js";
import type {
	CheckFilter,
	ChoiceFilter,
	RecipeCardSummary,
	RecipeFilters,
	RecipeIndexEntry,
	RecipeType,
	SavedSettings,
} from "./types.js";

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
	/** Whether the page is out of sight: a background tab, or a minimized window. */
	readonly hidden: boolean;
	/** Whether the reader asked the browser to save data. */
	readonly saveData: boolean;
	/** The connection's effective type ("4g", "3g", …), or "" where the browser does not say. */
	readonly effectiveType: string;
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

/** What the library shows: the inputs a browse or saved-list read turns into cards. */
export interface LibraryInputs {
	/** Whether it shows the saved collection rather than the release's library. */
	readonly saved: boolean;
	readonly collection: RecipeType;
	readonly query: string;
	readonly settings: SavedSettings;
}

/**
 * Why cards are being fetched: to replace the results for new inputs, to
 * complete results the server or a visit left partial, or to replace them in
 * a fresh order.
 */
type WorkPurpose = "replace" | "complete" | "shuffle";

/** The one download or saved-list read under way. */
export interface LibraryWork {
	/** Identifies this work's answer; a later piece of work never reuses it. */
	readonly ticket: number;
	/** "library" downloads the release's library; "saved" reads the recipes saved on this device. */
	readonly source: "library" | "saved";
	readonly purpose: WorkPurpose;
	readonly inputs: LibraryInputs;
	/** The shuffle seed that orders the answer. */
	readonly seed: string;
	/** Whether the reader asked for the next batch, which shows once this answers. */
	readonly thenShowMore: boolean;
}

/** What work does, whatever inputs it fetches for. */
type WorkPlan = Omit<LibraryWork, "ticket" | "inputs">;

/** Why the last work failed, and the work that retrying repeats. */
interface Failure {
	readonly reason: BrowseDownloadFailure | "SAVED_UNREADABLE";
	readonly retry: Pick<LibraryWork, "source" | "purpose" | "seed">;
}

export interface LibraryState {
	/**
	 * "waiting" until the library starts in a browser, "left" from when the
	 * reader leaves the page until it shows again from the back/forward cache,
	 * and "stopped" once it is disposed.
	 */
	readonly phase: "waiting" | "running" | "left" | "stopped";
	readonly inputs: LibraryInputs;
	readonly network: NetworkConditions;
	/** The key of the inputs the results show, or that the work under way fetches. */
	readonly resultsKey: string;
	/** The results: `cards` holds every card loaded so far, in the order shown. */
	readonly result: BrowseResult;
	/** How many of the loaded cards show. */
	readonly visibleLimit: number;
	/** The recipes saved on this device, as last read while the saved collection shows. */
	readonly savedRecipes: SavedRecipes;
	readonly work: LibraryWork | null;
	readonly failure: Failure | null;
	/** Whether a download showed the page's release to be outdated; then only an update helps. */
	readonly outdated: boolean;
	/** Whether the first full browse has checked the reader's saved filters against the usual kitchen. */
	readonly filtersChecked: boolean;
	/** A returning reader's saved-collection visit, restored once the saved list answers. */
	readonly pendingVisit: LibraryVisit | null;
	/** The work the reader left the page during, which starts again if the page shows again. */
	readonly interrupted: WorkPlan | null;
	readonly nextTicket: number;
}

/** How a piece of work ended: its answer shows, it failed, or newer work or disposal dropped it. */
export type WorkOutcome = "shown" | "failed" | "dropped";

/** What the caller of `transition` runs, in order. */
export type LibraryEffect =
	/** Starts `work`, answering with a "browsed", "listed" or "failed" event. */
	| { readonly type: "start"; readonly work: LibraryWork }
	/** Aborts the work with `ticket`; its answer, should one still come, is ignored. */
	| { readonly type: "abort"; readonly ticket: number }
	/** The work with `ticket` has ended. */
	| {
			readonly type: "finish";
			readonly ticket: number;
			readonly outcome: WorkOutcome;
	  }
	/** Records a failure the reader can get past. */
	| {
			readonly type: "report";
			readonly category: RecipeFailureCategory;
			readonly message: string;
			readonly cause: unknown;
	  }
	/** Raises an error no download explains: a fault in the page's own code. */
	| { readonly type: "fault"; readonly error: unknown }
	/** Where a returning reader was, once their visit's cards show; null when there is none to return to. */
	| { readonly type: "return"; readonly position: VisitPosition | null };

export type LibraryEvent =
	| {
			readonly type: "start";
			readonly start: LibraryStart;
			readonly network: NetworkConditions;
	  }
	| { readonly type: "change"; readonly change: LibraryChange }
	| { readonly type: "network"; readonly network: NetworkConditions }
	/**
	 * The reader leaves the page (pagehide): the browser cancels whatever the
	 * page still has in flight, which is no failure of the library's.
	 */
	| { readonly type: "leave" }
	/** The page shows again, as one does on return from the back/forward cache. */
	| { readonly type: "show"; readonly network: NetworkConditions }
	/** The reader asks for the next batch. */
	| { readonly type: "more" }
	| { readonly type: "retry" }
	| { readonly type: "shuffle"; readonly seed: string }
	/** The library has been idle long enough to download the rest in the background. */
	| { readonly type: "idle" }
	| {
			readonly type: "browsed";
			readonly ticket: number;
			readonly result: BrowseResult;
	  }
	| {
			readonly type: "listed";
			readonly ticket: number;
			readonly listed: SavedRecipes;
			/** The saved recipes' results for the work's inputs; null when nothing is saved. */
			readonly result: BrowseResult | null;
	  }
	| {
			readonly type: "failed";
			readonly ticket: number;
			readonly error: unknown;
	  }
	| { readonly type: "stop" };

type ListedEvent = Extract<LibraryEvent, { readonly type: "listed" }>;

export interface Transition {
	readonly state: LibraryState;
	readonly effects: readonly LibraryEffect[];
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
	/** Whether the results are about to change: a download or saved-list read is under way. */
	readonly busy: boolean;
	readonly failure: LibraryFailure | null;
	/** Saved recipes this release cannot browse; only their saved pages open. */
	readonly olderSaved: readonly OlderSavedRecipe[];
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

const FAILURE_MESSAGES: Readonly<Record<Failure["reason"], string>> = {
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
const RELEASE_FAILURES: ReadonlySet<Failure["reason"]> = new Set([
	"RECIPE_RELEASE_MISMATCH",
	"RECIPE_RELEASE_RETIRED",
]);
const SLOW_CONNECTION = /^(?:slow-2g|2g|3g)$/u;
const NO_EFFECTS: readonly LibraryEffect[] = [];

/** Identifies what inputs show: equal keys show the same recipes. */
const keyOf = ({ saved, collection, query, settings }: LibraryInputs) =>
	JSON.stringify([
		saved,
		collection,
		query,
		settings.servings,
		FILTER_KEYS.map((key) => settings.filters[key]),
		APPLIANCE_KEYS.map((key) => settings.appliancesOnHand[key]),
	]);

/** The results when the saved collection holds nothing, keeping the page's filter choices. */
const nothingSaved = (page: LibraryPage, seed: string): BrowseResult => ({
	...page.initial,
	cards: [],
	total: 0,
	nextPage: null,
	seed,
});

/** The library before it starts, as the server renders it. */
export function initialLibraryState(page: LibraryPage): LibraryState {
	const inputs: LibraryInputs = {
		saved: page.saved,
		collection: page.collection,
		query: "",
		settings: DEFAULT_SETTINGS,
	};
	return {
		phase: "waiting",
		inputs,
		// Assumed until the library starts and reads the reader's own.
		network: {
			online: true,
			hidden: false,
			saveData: false,
			effectiveType: "",
		},
		// The server rendered the release's first page for the default inputs.
		resultsKey: page.saved ? "" : keyOf(inputs),
		result: page.initial,
		visibleLimit: RECIPE_BATCH_SIZE,
		savedRecipes: { current: [], older: [] },
		work: null,
		failure: null,
		outdated: false,
		filtersChecked: false,
		pendingVisit: null,
		interrupted: null,
		nextTicket: 1,
	};
}

/** The library as `state` renders it. */
export function libraryView(state: LibraryState): LibraryView {
	const { phase, inputs, result, visibleLimit, work, failure } = state;
	return {
		started: phase !== "waiting",
		collection: inputs.collection,
		query: inputs.query,
		settings: inputs.settings,
		saved: inputs.saved,
		filterChoices: result.filterChoices,
		total: result.total,
		shown: result.cards.slice(0, visibleLimit),
		hasMore: visibleLimit < result.total,
		loading: work?.source === "library",
		shuffling: work?.purpose === "shuffle",
		busy: work !== null,
		failure: failure && {
			message: FAILURE_MESSAGES[failure.reason],
			remedy:
				state.outdated && failure.reason !== "SAVED_UNREADABLE"
					? "update"
					: "retry",
		},
		olderSaved: state.savedRecipes.older,
	};
}

/** Whether the library would download the rest of its results once idle. */
export function backgroundDue({
	phase,
	inputs,
	network,
	result,
	work,
	failure,
}: LibraryState): boolean {
	return (
		phase === "running" &&
		!inputs.saved &&
		work === null &&
		failure === null &&
		result.nextPage !== null &&
		network.online &&
		!network.hidden &&
		!network.saveData &&
		!SLOW_CONNECTION.test(network.effectiveType)
	);
}

/** Whether a shuffle can change the order: two or more match, and no shuffle is under way. */
export const shuffleable = ({ result, work }: LibraryState): boolean =>
	result.total >= 2 && work?.purpose !== "shuffle";

/** Recipe `id`'s saved copy, while the saved collection shows; else null. */
export const savedRecipe = (
	{ inputs, savedRecipes }: LibraryState,
	id: string,
): SavedRecipe | null =>
	inputs.saved
		? (savedRecipes.current.find((recipe) => recipe.id === id) ?? null)
		: null;

/** The visit to leave in history: the library as `state` holds it, with the reader at `position`. */
export const libraryVisit = (
	{ inputs, result, visibleLimit }: LibraryState,
	position: VisitPosition,
): LibraryVisit => ({
	...position,
	saved: inputs.saved,
	collection: inputs.collection,
	query: inputs.query,
	limit: visibleLimit,
	result,
});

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

/** Every card in `first`, then those in `added` it lacks, with `added`'s newer copy of each. */
function mergeCards(
	first: readonly RecipeCardSummary[],
	added: readonly RecipeCardSummary[],
): readonly RecipeCardSummary[] {
	const byId = new Map(first.map((card) => [card.id, card]));
	for (const card of added) byId.set(card.id, card);
	return [...byId.values()];
}

// Each step below takes a transition so far and returns it moved on: a new
// state, with any effects it adds after those already gathered.

const unchanged = (state: LibraryState): Transition => ({
	state,
	effects: NO_EFFECTS,
});

const patch = <Key extends keyof LibraryState>(
	{ state, effects }: Transition,
	changes: Pick<LibraryState, Key>,
): Transition => ({ state: { ...state, ...changes }, effects });

const emit = (
	{ state, effects }: Transition,
	...added: readonly LibraryEffect[]
): Transition => ({ state, effects: [...effects, ...added] });

/** The limit grows by a batch, up to the cards loaded. */
const showMore = (step: Transition): Transition => {
	const { result, visibleLimit } = step.state;
	return patch(step, {
		visibleLimit: Math.min(
			result.cards.length,
			result.total,
			visibleLimit + RECIPE_BATCH_SIZE,
		),
	});
};

/** Starts work fetching cards for the current inputs. */
function beginWork(step: Transition, plan: WorkPlan): Transition {
	const { inputs, nextTicket } = step.state;
	const work: LibraryWork = { ...plan, ticket: nextTicket, inputs };
	return emit(patch(step, { work, nextTicket: nextTicket + 1 }), {
		type: "start",
		work,
	});
}

/** Ends the work under way, if any; dropped work is aborted too. */
function endWork(step: Transition, outcome: WorkOutcome): Transition {
	const { work } = step.state;
	if (!work) return step;
	const { ticket } = work;
	const finish: LibraryEffect = { type: "finish", ticket, outcome };
	const ended = patch(step, { work: null });
	return outcome === "dropped"
		? emit(ended, { type: "abort", ticket }, finish)
		: emit(ended, finish);
}

/** Settles a returning reader's saved visit: at `position` once it shows, else null. */
function settleVisit(
	step: Transition,
	position: VisitPosition | null,
): Transition {
	if (!step.state.pendingVisit) return step;
	return emit(patch(step, { pendingVisit: null }), {
		type: "return",
		position,
	});
}

/** Drops whatever is under way, and any visit waiting for it, and fetches the current inputs' results. */
function refetch(step: Transition): Transition {
	const dropped = settleVisit(endWork(step, "dropped"), null);
	const { inputs, result } = dropped.state;
	return beginWork(
		patch(dropped, { resultsKey: keyOf(inputs), failure: null }),
		{
			source: inputs.saved ? "saved" : "library",
			purpose: "replace",
			seed: result.seed,
			thenShowMore: false,
		},
	);
}

/** Changes the inputs, fetching their results unless the results already show them. */
function setInputs(step: Transition, inputs: LibraryInputs): Transition {
	const changed = patch(step, { inputs });
	return keyOf(inputs) === step.state.resultsKey ? changed : refetch(changed);
}

const positionOf = ({ scrollY, openedId }: VisitPosition): VisitPosition => ({
	scrollY,
	openedId,
});

function requireRunning(state: LibraryState, action: string) {
	if (state.phase !== "running")
		throw new Error(
			`The recipe library cannot ${action} unless it is running.`,
		);
}

/** The work an answer with `ticket` belongs to, or null for work since dropped. */
const answered = ({ work }: LibraryState, ticket: number) =>
	work?.ticket === ticket ? work : null;

function start(
	page: LibraryPage,
	state: LibraryState,
	{ settings, savedCollection, visit }: LibraryStart,
	network: NetworkConditions,
): Transition {
	if (state.phase !== "waiting")
		throw new Error("The recipe library has already started.");
	const saved = page.saved || !network.online;
	const returning = visit?.saved === saved ? visit : null;
	const inputs: LibraryInputs = {
		saved,
		collection:
			returning?.collection ??
			(saved ? savedCollection : null) ??
			page.collection,
		query: returning?.query ?? "",
		settings,
	};
	const seed = returning?.result.seed ?? state.result.seed;
	const running = patch(unchanged(state), { phase: "running", network });
	if (saved) {
		// The saved collection shows once the saved list answers, at the visit's place if there is one.
		const listing = setInputs(
			patch(running, { result: nothingSaved(page, seed), resultsKey: "" }),
			inputs,
		);
		return returning
			? patch(listing, { pendingVisit: returning })
			: emit(listing, { type: "return", position: null });
	}
	const restored = returning
		? patch(running, {
				result: returning.result,
				visibleLimit: Math.max(RECIPE_BATCH_SIZE, returning.limit),
				resultsKey: keyOf(inputs),
			})
		: running;
	return setInputs(
		emit(restored, {
			type: "return",
			position: returning && positionOf(returning),
		}),
		inputs,
	);
}

/** The saved collection takes over whenever the reader is offline, and gives way when they reconnect. */
function networkChanged(
	page: LibraryPage,
	state: LibraryState,
	network: NetworkConditions,
): Transition {
	if (state.phase !== "running") return unchanged(state);
	const saved = page.saved || !network.online;
	const step = patch(unchanged(state), { network });
	const { result, inputs } = state;
	return setInputs(
		saved && !inputs.saved
			? patch(step, {
					result: { ...result, cards: [], total: 0, nextPage: null },
				})
			: step,
		{ ...inputs, saved },
	);
}

function more(state: LibraryState): Transition {
	requireRunning(state, "show more recipes");
	const { work, failure, result, visibleLimit } = state;
	if (failure) return unchanged(state);
	// Every download fetches all the matches, so the work under way brings the next batch.
	if (work)
		return patch(unchanged(state), { work: { ...work, thenShowMore: true } });
	if (visibleLimit < result.cards.length || result.nextPage === null)
		return showMore(unchanged(state));
	return beginWork(unchanged(state), {
		source: "library",
		purpose: "complete",
		seed: result.seed,
		thenShowMore: true,
	});
}

function retry(state: LibraryState): Transition {
	requireRunning(state, "retry");
	const { failure } = state;
	if (!failure) throw new Error("The recipe library has no failure to retry.");
	return beginWork(patch(unchanged(state), { failure: null }), {
		...failure.retry,
		thenShowMore: failure.retry.purpose === "complete",
	});
}

/**
 * Orders the matches by `seed`. With every match loaded they reorder in
 * place, as a fresh seed orders the whole library; otherwise they are
 * fetched again in the new order.
 */
function shuffle(
	page: LibraryPage,
	state: LibraryState,
	seed: string,
): Transition {
	requireRunning(state, "shuffle");
	if (!shuffleable(state))
		throw new Error("The recipe library has nothing to shuffle.");
	const { work, result, inputs } = state;
	if (work === null && result.cards.length === result.total) {
		const universe = inputs.saved
			? state.savedRecipes.current.map(({ id }) => id)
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
		const cards = [...result.cards].sort(
			(first, second) => rank(first) - rank(second),
		);
		return patch(unchanged(state), {
			result: { ...result, cards, seed },
			visibleLimit: RECIPE_BATCH_SIZE,
		});
	}
	return beginWork(
		patch(endWork(unchanged(state), "dropped"), { failure: null }),
		{
			source: inputs.saved ? "saved" : "library",
			purpose: "shuffle",
			seed,
			thenShowMore: false,
		},
	);
}

const idle = (state: LibraryState): Transition =>
	backgroundDue(state)
		? beginWork(unchanged(state), {
				source: "library",
				purpose: "complete",
				seed: state.result.seed,
				thenShowMore: false,
			})
		: unchanged(state);

function browsed(
	state: LibraryState,
	ticket: number,
	answer: BrowseResult,
): Transition {
	const work = answered(state, ticket);
	if (!work) return unchanged(state);
	const complete = work.purpose === "complete";
	// Settings saved before the collection changed can rule out every recipe in
	// the reader's usual kitchen; the first full browse then clears the filters.
	if (
		!(complete || state.filtersChecked) &&
		!answer.filterChoices.matchesDefaultInventory
	) {
		const { inputs } = state;
		return setInputs(
			endWork(patch(unchanged(state), { filtersChecked: true }), "dropped"),
			{ ...inputs, settings: { ...inputs.settings, filters: DEFAULT_FILTERS } },
		);
	}
	const shown = patch(unchanged(state), {
		result: {
			...answer,
			cards: complete
				? mergeCards(state.result.cards, answer.cards)
				: answer.cards,
		},
		visibleLimit: complete ? state.visibleLimit : RECIPE_BATCH_SIZE,
		filtersChecked: state.filtersChecked || !complete,
		failure: null,
	});
	return endWork(work.thenShowMore ? showMore(shown) : shown, "shown");
}

function listed(
	page: LibraryPage,
	state: LibraryState,
	{ ticket, listed: savedRecipes, result }: ListedEvent,
): Transition {
	const work = answered(state, ticket);
	if (!work) return unchanged(state);
	const shown = patch(unchanged(state), {
		savedRecipes,
		result: result
			? { ...result, nextPage: null }
			: nothingSaved(page, work.seed),
		visibleLimit: RECIPE_BATCH_SIZE,
		failure: null,
	});
	const extended = work.thenShowMore ? showMore(shown) : shown;
	const visit = state.pendingVisit;
	const placed = visit
		? settleVisit(
				patch(extended, {
					visibleLimit: Math.min(
						extended.state.result.cards.length,
						Math.max(RECIPE_BATCH_SIZE, visit.limit),
					),
				}),
				positionOf(visit),
			)
		: extended;
	return endWork(placed, "shown");
}

function failed(
	state: LibraryState,
	ticket: number,
	error: unknown,
): Transition {
	const work = answered(state, ticket);
	if (!work) return unchanged(state);
	const { reason, effect } = classify(work, error);
	const { source, purpose, seed } = work;
	return endWork(
		emit(
			patch(unchanged(state), {
				failure: { reason, retry: { source, purpose, seed } },
				outdated: state.outdated || RELEASE_FAILURES.has(reason),
			}),
			effect,
		),
		"failed",
	);
}

/** What `error` failing `work` means for the reader, and how it is recorded. */
function classify(
	work: LibraryWork,
	error: unknown,
): { readonly reason: Failure["reason"]; readonly effect: LibraryEffect } {
	if (work.source === "saved")
		return {
			reason: "SAVED_UNREADABLE",
			effect: {
				type: "report",
				category: "recipe-offline",
				message: "Saved recipes could not be read.",
				cause: error,
			},
		};
	if (error instanceof BrowseDownloadError)
		return {
			reason: error.code,
			effect: {
				type: "report",
				category: "recipe-browse",
				message: "Recipe browse failed.",
				cause: error,
			},
		};
	// Downloads fail only as BrowseDownloadErrors, so anything else is a fault
	// in the page's own code: it is raised as one, while the reader keeps the
	// results they had and a retry, which repeats the browse harmlessly.
	return {
		reason: "RECIPE_DOWNLOAD_UNAVAILABLE",
		effect: { type: "fault", error },
	};
}

/**
 * Drops the work under way, keeping its plan to start again should the page
 * show again: its download's answer, or the failure the browser's
 * cancellation brings, then changes nothing and reports nothing.
 */
function leave(state: LibraryState): Transition {
	if (state.phase !== "running") return unchanged(state);
	const { work } = state;
	return endWork(
		patch(unchanged(state), {
			phase: "left",
			interrupted: work && {
				source: work.source,
				purpose: work.purpose,
				seed: work.seed,
				thenShowMore: work.thenShowMore,
			},
		}),
		"dropped",
	);
}

/**
 * Resumes a page the reader returns to: the network as it is now decides what
 * shows, and the work the reader left during starts again unless that
 * already fetches the results afresh.
 */
function show(
	page: LibraryPage,
	state: LibraryState,
	network: NetworkConditions,
): Transition {
	if (state.phase !== "left") return unchanged(state);
	const { interrupted } = state;
	const shown = networkChanged(
		page,
		{ ...state, phase: "running", interrupted: null },
		network,
	);
	return shown.state.work || !interrupted
		? shown
		: beginWork(shown, interrupted);
}

const stop = (state: LibraryState): Transition =>
	state.phase === "stopped"
		? unchanged(state)
		: settleVisit(
				endWork(patch(unchanged(state), { phase: "stopped" }), "dropped"),
				null,
			);

/** The library's next state after `event`, with the effects its caller runs in order. */
export function transition(
	page: LibraryPage,
	state: LibraryState,
	event: LibraryEvent,
): Transition {
	switch (event.type) {
		case "start":
			return start(page, state, event.start, event.network);
		case "change":
			requireRunning(state, "change what it shows");
			return setInputs(unchanged(state), { ...state.inputs, ...event.change });
		case "network":
			return networkChanged(page, state, event.network);
		case "leave":
			return leave(state);
		case "show":
			return show(page, state, event.network);
		case "more":
			return more(state);
		case "retry":
			return retry(state);
		case "shuffle":
			return shuffle(page, state, event.seed);
		case "idle":
			return idle(state);
		case "browsed":
			return browsed(state, event.ticket, event.result);
		case "listed":
			return listed(page, state, event);
		case "failed":
			return failed(state, event.ticket, event.error);
		case "stop":
			return stop(state);
		default:
			throw new TypeError(
				`Unknown recipe library event: ${JSON.stringify(event satisfies never)}`,
			);
	}
}
