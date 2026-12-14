// The blog search page's session: loading the index the build prepares
// within a deadline, the states the island renders, and when the status line
// announces a new result count. Every outside effect enters through
// `SearchPorts`; the island binds the page's own when it mounts.
import type { Deadline, Logger, Timers } from "../ports.js";
import type { ReportError } from "../report-error-client.js";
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
	 * still waiting.
	 */
	readonly announce: (count: number | null) => void;
}

/** What the search page shows; each state carries the actions it offers. */
export type SearchState =
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly retry: () => Promise<void> }
	| ReadySearch;

export interface SearchPorts {
	/** Requests the index; the page's own `fetch` in the browser. */
	readonly fetch: (
		url: string,
		init: { readonly signal: AbortSignal },
	) => Promise<Response>;
	/** Bounds the index request and its body. */
	readonly deadline: Deadline;
	/** Delays a count's announcement until typing pauses. */
	readonly timers: Timers;
	/** Names the cause of an index that failed to load. */
	readonly log: Pick<Logger, "error">;
	/** Tells client-error monitoring an index failed to load; never rejects. */
	readonly report: ReportError;
}

/** Where a session shows its state and announced count. */
export interface SearchView {
	state(next: SearchState): void;
	/** The count the status line announces; null shows the hint. */
	announced(count: number | null): void;
}

async function loadSearch({
	fetch,
	deadline,
}: Pick<SearchPorts, "fetch" | "deadline">): Promise<ArticleSearch> {
	const response = await fetch(INDEX_PATH, {
		signal: deadline(INDEX_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`Search index HTTP ${response.status}`);
	const body: unknown = await response.json();
	return createArticleSearch(parseSearchIndex(body));
}

/**
 * Starts a session: it loads the index at once, and a failed load logs its
 * cause, reports it and offers a retry. Returns the function that ends the
 * session, cancelling any announcement still waiting.
 */
export function startSearchSession(
	ports: SearchPorts,
	view: SearchView,
): () => void {
	let announcedOnce = false;
	let cancelPending: (() => void) | null = null;

	function announce(count: number | null): void {
		cancelPending?.();
		cancelPending = null;
		if (!announcedOnce) {
			announcedOnce = true;
			view.announced(count);
			return;
		}
		cancelPending = ports.timers.after(ANNOUNCE_DELAY_MS, () => {
			cancelPending = null;
			view.announced(count);
		});
	}

	async function load(): Promise<void> {
		view.state({ kind: "loading" });
		let search: ArticleSearch;
		try {
			search = await loadSearch(ports);
		} catch (error) {
			ports.log.error("Search index failed to load", error);
			void ports.report("blog-search");
			view.state({ kind: "error", retry: load });
			return;
		}
		view.state({ kind: "ready", search, announce });
	}

	void load();
	return () => {
		cancelPending?.();
		cancelPending = null;
	};
}
