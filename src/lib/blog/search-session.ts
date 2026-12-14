// The blog search page's session: loading the index the build prepares
// within a deadline, the states the island renders, and when the status line
// announces a new result count.
import { reportError } from "../report-error.js";
import { createArticleSearch, parseSearchIndex } from "./search.js";

/** Where the build writes the index (src/pages/blog/search-index.json.ts). */
const INDEX_PATH = "/blog/search-index.json";
// Bounds the request and its body, so a stalled index offers Try again.
const INDEX_TIMEOUT_MS = 15_000;
// How long typing must pause before the status line announces a new count.
const ANNOUNCE_DELAY_MS = 400;

/** Finds the published posts a query matches, best match first. */
type ArticleSearch = ReturnType<typeof createArticleSearch>;

/** A loaded session's search, and the status line's announcer for its counts. */
interface ReadySearch {
	readonly kind: "ready";
	readonly search: ArticleSearch;
	/**
	 * Announces `count` results, or the hint for a null count: the first
	 * count at once, each later one once typing pauses, replacing any count
	 * still waiting. A stopped session announces nothing.
	 */
	readonly announce: (count: number | null) => void;
}

/** What the search page shows; each state carries the actions it offers. */
export type SearchState =
	| { readonly kind: "loading" }
	| {
			readonly kind: "error";
			/** Loads the index again; a second call while that load is out shares it. */
			readonly retry: () => Promise<void>;
	  }
	| ReadySearch;

/** Where a session shows its state and announced count. */
export interface SearchView {
	state(next: SearchState): void;
	/** The count the status line announces; null shows the hint. */
	announced(count: number | null): void;
}

/**
 * Fetches and parses the index. The request and its body end early, rejecting
 * with the reason, once the deadline passes or `stopped` aborts.
 */
async function loadSearch(stopped: AbortSignal): Promise<ArticleSearch> {
	const request = new AbortController();
	const timeout = AbortSignal.timeout(INDEX_TIMEOUT_MS);
	const expire = () => request.abort(timeout.reason);
	const stop = () => request.abort(stopped.reason);
	timeout.addEventListener("abort", expire, { once: true });
	stopped.addEventListener("abort", stop, { once: true });
	try {
		const response = await fetch(INDEX_PATH, { signal: request.signal });
		if (!response.ok) {
			throw new Error(
				`Search index ${INDEX_PATH} answered HTTP ${response.status}`,
			);
		}
		const body: unknown = await response.json();
		return createArticleSearch(parseSearchIndex(body));
	} finally {
		timeout.removeEventListener("abort", expire);
		stopped.removeEventListener("abort", stop);
	}
}

/**
 * Starts a session: it loads the index at once, and a failed load logs its
 * cause, reports it as `blog-search` and offers a retry. Returns the function
 * that stops the session: it abandons a load still out and any announcement
 * still waiting, and the view hears nothing more from it.
 */
export function startSearchSession(view: SearchView): () => void {
	const session = new AbortController();
	const stopped = session.signal;
	let announcedOnce = false;
	let cancelPending: (() => void) | null = null;
	let loading: Promise<void> | null = null;

	function announce(count: number | null): void {
		if (stopped.aborted) return;
		cancelPending?.();
		cancelPending = null;
		if (!announcedOnce) {
			announcedOnce = true;
			view.announced(count);
			return;
		}
		const timer = setTimeout(() => {
			cancelPending = null;
			view.announced(count);
		}, ANNOUNCE_DELAY_MS);
		cancelPending = () => clearTimeout(timer);
	}

	async function attempt(): Promise<void> {
		view.state({ kind: "loading" });
		const loaded = await loadSearch(stopped).then(
			(search) => ({ search }),
			(error: unknown) => ({ error }),
		);
		loading = null;
		if (stopped.aborted) return;
		if ("search" in loaded) {
			view.state({ kind: "ready", search: loaded.search, announce });
			return;
		}
		console.error("Search index failed to load", loaded.error);
		// A report never rejects, so nothing waits on it.
		void reportError("blog-search");
		view.state({ kind: "error", retry: load });
	}

	// One load at a time: Try again while a load is out joins that load.
	function load(): Promise<void> {
		if (stopped.aborted) return Promise.resolve();
		loading ??= attempt();
		return loading;
	}

	void load();
	return () => {
		session.abort();
		cancelPending?.();
		cancelPending = null;
	};
}
