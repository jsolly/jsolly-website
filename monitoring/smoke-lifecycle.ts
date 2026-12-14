// The production smoke's page-lifecycle record: a script the runner installs
// through each page's own DevTools session into an isolated world, so the
// page's main world gains no globals and runs nothing new. In every document
// it reports, through a binding exposed only to that world, the state the
// site's update watch reads (visibility, focus, connectivity) when the
// document starts, at DOMContentLoaded and load, and on every page lifecycle
// event. Sans-I/O: the runner feeds `lifecycleDocuments` the DevTools facts
// it receives and journals what it returns.
import { z } from "zod";

/** The isolated world the script runs in, as DevTools names its execution contexts. */
export const LIFECYCLE_WORLD = "smoke-lifecycle";

/** The binding the script reports through, exposed only to `LIFECYCLE_WORLD`. */
export const LIFECYCLE_BINDING = "smokeLifecycle";

/**
 * The events the script listens for on `window` in the capture phase, so it
 * also hears those fired at the document (`visibilitychange`, `freeze`,
 * `resume`) and, for `focus` and `blur`, those fired at elements.
 */
const CAPTURED = [
	"visibilitychange",
	"focus",
	"blur",
	"online",
	"offline",
	"pageshow",
	"pagehide",
	"freeze",
	"resume",
] as const;

/**
 * The isolated world's script. It never throws and never logs: a missing
 * binding or a failed report stays silent, so the page's own errors and
 * console are unchanged.
 */
export const LIFECYCLE_SCRIPT = `(() => {
	const send = globalThis[${JSON.stringify(LIFECYCLE_BINDING)}];
	if (typeof send !== "function") return;
	const targetOf = (event) =>
		event === undefined
			? null
			: event.target === window
				? "window"
				: event.target === document
					? "document"
					: "element";
	const record = (name, event) => {
		try {
			send(
				JSON.stringify({
					event: name,
					target: targetOf(event),
					trusted: event === undefined ? null : event.isTrusted,
					visibilityState: document.visibilityState,
					hidden: document.hidden,
					onLine: navigator.onLine,
					hasFocus: document.hasFocus(),
					persisted:
						event !== undefined && typeof event.persisted === "boolean"
							? event.persisted
							: null,
					timeOrigin: performance.timeOrigin,
					time: performance.timeOrigin + performance.now(),
					dateNow: Date.now(),
					url: location.href,
				}),
			);
		} catch {}
	};
	record("initial");
	for (const name of ${JSON.stringify(CAPTURED)}) {
		window.addEventListener(name, (event) => record(name, event), true);
	}
	document.addEventListener("DOMContentLoaded", (event) =>
		record("DOMContentLoaded", event),
	);
	window.addEventListener("load", (event) => {
		if (event.target === document) record("load", event);
	});
})();
`;

const lifecycleRecord = z.strictObject({
	event: z.enum(["initial", "DOMContentLoaded", "load", ...CAPTURED]),
	target: z.enum(["window", "document", "element"]).nullable(),
	trusted: z.boolean().nullable(),
	visibilityState: z.string(),
	hidden: z.boolean(),
	onLine: z.boolean(),
	hasFocus: z.boolean(),
	persisted: z.boolean().nullable(),
	timeOrigin: z.number(),
	time: z.number(),
	dateNow: z.number(),
	url: z.string(),
});

/**
 * One lifecycle report as the journal records it. `event` is "initial" when
 * the script first runs in a document (at its start, or at attach for the
 * document already open), DOMContentLoaded, load, or a captured event;
 * `target` is what that event was fired at (null for "initial"), `trusted`
 * its `isTrusted`, and `persisted` a page transition event's `persisted`.
 * The state is the document's when the event arrived: `visibilityState`,
 * `hidden`, `navigator.onLine` and `document.hasFocus()`. `time` is
 * `performance.timeOrigin + performance.now()` and `dateNow` is `Date.now()`,
 * both in wall-clock milliseconds. `executionContextId` names the lifecycle
 * world (one per document), with its frame and, when DevTools had reported
 * one, the loader id of the document.
 */
export type LifecycleEvent = z.infer<typeof lifecycleRecord> & {
	readonly executionContextId: number;
	readonly frameId: string | null;
	readonly loaderId: string | null;
};

/** A DevTools execution context as `Runtime.executionContextCreated` describes it. */
interface ExecutionContext {
	readonly id: number;
	readonly name: string;
	/** The frame the context belongs to, from its `auxData`, when DevTools names one. */
	readonly frameId: string | null;
}

/** What one binding call journals: the event, or why it cannot be read. */
type Received =
	| { readonly ok: true; readonly event: LifecycleEvent }
	| { readonly ok: false; readonly error: string };

/**
 * Which document each lifecycle report came from. DevTools reports a frame's
 * commit (`Page.frameNavigated`) before it creates the new document's
 * execution contexts, so a lifecycle world is the document of the loader its
 * frame last committed when the world was created.
 */
export interface LifecycleDocuments {
	/** DevTools reported `frameId` committing (or, at attach, holding) `loaderId`'s document. */
	committed(frameId: string, loaderId: string): void;
	/** DevTools created an execution context. */
	created(context: ExecutionContext): void;
	/** The lifecycle world `contextId` reported `payload`. */
	received(contextId: number, payload: string): Received;
}

export function lifecycleDocuments(): LifecycleDocuments {
	const loaders = new Map<string, string>();
	const worlds = new Map<
		number,
		{ readonly frameId: string | null; readonly loaderId: string | null }
	>();
	return {
		committed(frameId, loaderId) {
			loaders.set(frameId, loaderId);
		},
		created({ id, name, frameId }) {
			if (name !== LIFECYCLE_WORLD) return;
			worlds.set(id, {
				frameId,
				loaderId: frameId === null ? null : (loaders.get(frameId) ?? null),
			});
		},
		received(contextId, payload) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(payload);
			} catch (error) {
				return { ok: false, error: `unreadable report: ${error}` };
			}
			const report = lifecycleRecord.safeParse(parsed);
			if (!report.success) {
				return {
					ok: false,
					error: `malformed report: ${z.prettifyError(report.error)}`,
				};
			}
			const world = worlds.get(contextId);
			return {
				ok: true,
				event: {
					...report.data,
					executionContextId: contextId,
					frameId: world?.frameId ?? null,
					loaderId: world?.loaderId ?? null,
				},
			};
		},
	};
}
