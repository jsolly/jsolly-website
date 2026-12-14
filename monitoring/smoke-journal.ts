// The production smoke's event journal: every page event the runner's
// classifier reads, a Chromium DevTools record of each page's requests and
// navigations, and each document's page-lifecycle reports
// (`smoke-lifecycle.ts`), in the order the runner received them. Each entry
// carries one sequence number across the whole run, the injected clock's
// time, and the context and page that reported it. The journal decides
// nothing: the runner writes it beside the receipt so a failure can be
// explained after the run, in Playwright's order (page entries) and in
// DevTools' order (devtools entries, with Chromium's own timestamps and loader
// ids), next to what each document saw (lifecycle entries). Sans-I/O: the
// runner feeds it plain facts and writes `journalJson`; it keeps every entry.
import type { Clock } from "../src/lib/ports.ts";
import type { LifecycleEvent } from "./smoke-lifecycle.ts";

/** The file the runner writes the journal to, under its artifacts directory. */
export const JOURNAL_FILE = "event-journal.json";

/**
 * Which frame of its page an event belongs to: the main frame, a child frame,
 * or none (Playwright names no frame for a navigation request whose frame
 * does not exist yet).
 */
export type FrameRole = "main" | "child" | "none";

/** A request as the page events report it. */
export interface RequestFacts {
	readonly url: string;
	readonly method: string;
	readonly resourceType: string;
	readonly frame: FrameRole;
	/** Whether the request asks for a new document. */
	readonly navigation: boolean;
}

/** One Playwright page event the runner's classifier reads. */
type PageEvent =
	| (RequestFacts & { readonly event: "request" | "requestfinished" })
	| (RequestFacts & { readonly event: "response"; readonly status: number })
	| (RequestFacts & {
			readonly event: "requestfailed";
			readonly failure: string;
			/**
			 * The navigation the runner's ledger charged with leaving the document
			 * that sent the request, or null when it charged none.
			 */
			readonly leaving: string | null;
	  })
	| {
			readonly event: "framenavigated";
			readonly frame: Exclude<FrameRole, "none">;
			readonly url: string;
	  }
	| {
			readonly event: "console";
			readonly type: string;
			readonly text: string;
			readonly url: string;
	  }
	| { readonly event: "pageerror"; readonly text: string };

/**
 * One Chromium DevTools event from the page's own DevTools session, its
 * fields as the protocol names them; `timestamp` is Chromium's monotonic
 * time in seconds.
 */
type DevtoolsEvent =
	| {
			readonly event: "Network.requestWillBeSent";
			readonly requestId: string;
			readonly loaderId: string;
			readonly frameId: string | null;
			readonly documentURL: string;
			readonly url: string;
			readonly method: string;
			readonly type: string | null;
			readonly timestamp: number;
			readonly wallTime: number;
			/** Whether this continues a redirect of the same request id. */
			readonly redirect: boolean;
	  }
	| {
			readonly event: "Network.responseReceived";
			readonly requestId: string;
			readonly loaderId: string;
			readonly frameId: string | null;
			readonly url: string;
			readonly status: number;
			readonly type: string;
			readonly timestamp: number;
	  }
	| {
			readonly event: "Network.loadingFinished";
			readonly requestId: string;
			readonly timestamp: number;
	  }
	| {
			readonly event: "Network.loadingFailed";
			readonly requestId: string;
			readonly type: string;
			readonly errorText: string;
			readonly canceled: boolean | null;
			readonly blockedReason: string | null;
			readonly timestamp: number;
	  }
	| {
			readonly event: "Page.frameRequestedNavigation";
			readonly frameId: string;
			readonly url: string;
			readonly reason: string;
			readonly disposition: string;
	  }
	| {
			readonly event: "Page.frameStartedNavigating";
			readonly frameId: string;
			readonly loaderId: string;
			readonly url: string;
			readonly navigationType: string;
	  }
	| {
			readonly event: "Page.frameNavigated";
			readonly frameId: string;
			readonly parentId: string | null;
			readonly loaderId: string;
			readonly url: string;
			readonly type: string;
	  }
	| {
			readonly event: "Page.navigatedWithinDocument";
			readonly frameId: string;
			readonly url: string;
			readonly navigationType: string;
	  }
	| {
			readonly event: "Page.lifecycleEvent";
			readonly frameId: string;
			readonly loaderId: string;
			readonly name: string;
			readonly timestamp: number;
	  }
	| {
			/** The page's main frame when the session attached. */
			readonly event: "Page.getFrameTree";
			readonly mainFrameId: string;
			readonly loaderId: string;
			readonly url: string;
	  }
	| {
			/**
			 * A step of the DevTools capture failed, or a lifecycle report could not
			 * be read; the rest of its group of steps is skipped, the other group
			 * still installs, and events already subscribed keep arriving.
			 */
			readonly event: "capture-gap";
			readonly step: string;
			readonly error: string;
	  };

interface Stamp {
	/** The entry's position in the whole run's journal, from 0. */
	readonly seq: number;
	/** The injected clock's time when the runner received the event. */
	readonly at: number;
	readonly context: number;
	readonly page: number;
}

type JournalEntry = Stamp &
	(
		| ({ readonly source: "page" } & PageEvent)
		| ({ readonly source: "devtools" } & DevtoolsEvent)
		| ({ readonly source: "lifecycle" } & LifecycleEvent)
	);

/** A browser context the run opened, by index, with how many pages it journals. */
interface JournalContext {
	readonly context: number;
	readonly serviceWorkers: "block" | "allow";
	readonly pages: number;
}

export interface EventJournalDocument {
	readonly contexts: readonly JournalContext[];
	readonly entries: readonly JournalEntry[];
}

/** Where one page's events go. */
export interface PageJournal {
	page(event: PageEvent): void;
	devtools(event: DevtoolsEvent): void;
	lifecycle(event: LifecycleEvent): void;
}

interface ContextJournal {
	/** Starts journaling the context's next page. */
	openPage(): PageJournal;
}

export interface EventJournal {
	/** Starts journaling the run's next browser context. */
	openContext(serviceWorkers: JournalContext["serviceWorkers"]): ContextJournal;
	/** Everything journaled so far. */
	document(): EventJournalDocument;
}

export function createEventJournal(clock: Clock): EventJournal {
	const contexts: {
		serviceWorkers: JournalContext["serviceWorkers"];
		pages: number;
	}[] = [];
	const entries: JournalEntry[] = [];
	const stamp = (context: number, page: number): Stamp => ({
		seq: entries.length,
		at: clock.now(),
		context,
		page,
	});
	return {
		openContext(serviceWorkers) {
			const context = contexts.length;
			const opened = { serviceWorkers, pages: 0 };
			contexts.push(opened);
			return {
				openPage() {
					const page = opened.pages;
					opened.pages += 1;
					return {
						page(event) {
							entries.push({
								...stamp(context, page),
								source: "page",
								...event,
							});
						},
						devtools(event) {
							entries.push({
								...stamp(context, page),
								source: "devtools",
								...event,
							});
						},
						lifecycle(event) {
							entries.push({
								...stamp(context, page),
								source: "lifecycle",
								...event,
							});
						},
					};
				},
			};
		},
		document: () => ({
			contexts: contexts.map(({ serviceWorkers, pages }, context) => ({
				context,
				serviceWorkers,
				pages,
			})),
			entries: [...entries],
		}),
	};
}

/** The journal as JSON, one entry per line so a reader can grep it. */
export function journalJson(journal: EventJournalDocument): string {
	const entries = journal.entries.map((entry) => JSON.stringify(entry));
	return `{"contexts":${JSON.stringify(journal.contexts)},"entries":[\n${entries.join(",\n")}\n]}\n`;
}

/** One DevTools capture step: its name, as a `capture-gap` reports it, and its work. */
export type CaptureStep = readonly [step: string, run: () => Promise<unknown>];

/**
 * Runs `steps` in order until one fails, which `journal` records as a
 * `capture-gap`; the steps after it are skipped. Never rejects.
 */
export async function captureSteps(
	journal: Pick<PageJournal, "devtools">,
	steps: readonly CaptureStep[],
): Promise<void> {
	const [first, ...rest] = steps;
	if (first === undefined) return;
	const [step, run] = first;
	try {
		await run();
	} catch (error) {
		journal.devtools({ event: "capture-gap", step, error: String(error) });
		return;
	}
	await captureSteps(journal, rest);
}
