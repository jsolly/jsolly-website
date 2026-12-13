// Release checks shared by the site update notice and the recipe app: read the
// deployed release, schedule checks while the tab is connected and visible,
// and carry an update attempt across the reload that applies it.
//
// Every browser capability enters through `UpdatePorts`; the two page entries
// bind the real ones with `browserUpdatePorts(window)`.
import type {
	Clock,
	Diagnostics,
	KeyValueStore,
	Random,
	ReportFault,
	Timers,
} from "./ports.js";
import {
	openWatch,
	reduceWatch,
	type WatchEffect,
	type WatchEvent,
} from "./update-watch.js";

declare const releaseIdBrand: unique symbol;

/** A full 40-hex git commit SHA naming one deployment. */
export type ReleaseId = string & { readonly [releaseIdBrand]: true };

/** Which client owns an update attempt; each keeps its own retry record. */
export type UpdateLane = "site" | "recipes";

/** The page events the scheduler reacts to. */
export type PageSignal =
	| { readonly type: "resume" }
	| { readonly type: "hide"; readonly persisted: boolean }
	| { readonly type: "show" };

/** The tab's connectivity and lifecycle events. */
export interface PageLifecycle {
	/** The tab is visible and online, so update checks may run. */
	connected(): boolean;
	/** The browser reports a network connection, whether or not the tab is visible. */
	online(): boolean;
	/** Delivers page signals to `listener` until `signal` aborts. */
	subscribe(listener: (signal: PageSignal) => void, signal: AbortSignal): void;
}

/**
 * The slice of a fetch `Response` a release read inspects. As with fetch, the
 * body stream errors with the abort reason once the request's signal aborts.
 */
export interface ReleaseResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly redirected: boolean;
	readonly url: string;
	readonly headers: Pick<Headers, "get">;
	readonly body: ReadableStream<Uint8Array> | null;
}

export type ReleaseFetch = (
	url: URL,
	init: RequestInit,
) => Promise<ReleaseResponse>;

export interface UpdatePorts {
	readonly clock: Clock;
	readonly timers: Timers;
	readonly random: Random;
	readonly diagnostics: Diagnostics;
	readonly reportFault: ReportFault;
	readonly page: PageLifecycle;
	readonly fetch: ReleaseFetch;
	/** The page's origin; release metadata must come from it. */
	readonly origin: string;
	/** Tab-scoped storage that survives a reload. */
	readonly session: KeyValueStore;
	readonly reload: () => void;
	/** The document whose unsaved work a reload would discard. */
	readonly document: ParentNode;
	readonly confirm: (message: string) => boolean;
}

/**
 * Resolves whether the check reached the server. A check reports its own
 * failures, with the context only it has, and resolves `false`; a rejection is
 * a fault in the check, not a failed check.
 */
export type UpdateCheck = (signal: AbortSignal) => Promise<boolean>;

const FULL_SHA = /^[a-f0-9]{40}$/u;
const JSON_TYPE = /^application\/json\b/iu;
const RELEASE_PATH = "/release.json";
const RELEASE_TIMEOUT_MS = 8_000;
/** `/release.json` is one small object; anything larger is not release metadata. */
const RELEASE_MAX_BYTES = 4_096;
const DIRTY_COOKING = ".trn-ingredient.checked, .mobile-ingredient.checked";
const UNEDITABLE_INPUT_TYPES: ReadonlySet<string> = new Set([
	"hidden",
	"submit",
	"button",
	"checkbox",
	"radio",
]);
const DISCARD_PROMPT =
	"Reload this tab and discard unsaved cooking checks or form changes? Saved recipe preferences will be kept.";

export const isReleaseId = (value: unknown): value is ReleaseId =>
	typeof value === "string" && FULL_SHA.test(value);

/**
 * The server answered a release read, but not with release metadata. The
 * message names the check that failed and carries only what the server sent
 * (a status, an origin, a content type, a SHA field), never visitor data.
 */
export class ReleaseMetadataError extends Error {
	override readonly name = "ReleaseMetadataError";
}

/**
 * What diagnostics may record about an error: its name, plus the message of a
 * `ReleaseMetadataError`. Other messages can carry URLs or visitor data.
 */
export function errorDetails(error: unknown): readonly string[] {
	if (error instanceof ReleaseMetadataError) return [error.name, error.message];
	return [error instanceof Error ? error.name : "Unknown error"];
}

/** Decodes a `/release.json` body: an object whose `sha` is a full release SHA. */
export function parseRelease(json: unknown): ReleaseId {
	if (typeof json !== "object" || json === null || Array.isArray(json))
		throw new ReleaseMetadataError(
			`Release metadata must be a JSON object, got ${JSON.stringify(json)}`,
		);
	if (!("sha" in json))
		throw new ReleaseMetadataError("Release metadata has no sha field");
	if (!isReleaseId(json.sha))
		throw new ReleaseMetadataError(
			`Release metadata sha must be 40 hex digits in lower case, got ${JSON.stringify(json.sha)}`,
		);
	return json.sha;
}

/**
 * Throws a `ReleaseMetadataError` naming the first check `response` fails: it
 * must be a successful, unredirected answer from `origin` with a JSON content
 * type.
 */
function assertReleaseResponse(
	response: ReleaseResponse,
	origin: string,
): void {
	if (!response.ok)
		throw new ReleaseMetadataError(
			`Release metadata request failed with HTTP ${response.status}`,
		);
	if (response.redirected)
		throw new ReleaseMetadataError("Release metadata request was redirected");
	const from = responseOrigin(response.url);
	if (from !== origin)
		throw new ReleaseMetadataError(
			`Release metadata must come from ${origin}, got ${from ?? JSON.stringify(response.url)}`,
		);
	const type = response.headers.get("content-type");
	if (type === null || !JSON_TYPE.test(type))
		throw new ReleaseMetadataError(
			`Release metadata must be application/json, got ${type === null ? "no content type" : JSON.stringify(type)}`,
		);
}

/**
 * A response's URL is absolute, or empty when no network fetch produced it;
 * a URL that does not parse names no origin.
 */
function responseOrigin(url: string): string | null {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

/**
 * Reads a response body of at most `RELEASE_MAX_BYTES`, cancelling the
 * download as soon as it runs over, and decodes it as JSON.
 */
async function readReleaseBody(
	body: ReadableStream<Uint8Array> | null,
): Promise<unknown> {
	if (body === null)
		throw new ReleaseMetadataError("Release metadata response has no body");
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	for (;;) {
		// biome-ignore lint/performance/noAwaitInLoops: a stream yields its chunks one read at a time.
		const chunk = await reader.read();
		if (chunk.done) break;
		bytes += chunk.value.byteLength;
		if (bytes > RELEASE_MAX_BYTES) {
			await reader.cancel();
			throw new ReleaseMetadataError(
				`Release metadata must be at most ${RELEASE_MAX_BYTES} bytes`,
			);
		}
		text += decoder.decode(chunk.value, { stream: true });
	}
	text += decoder.decode();
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new ReleaseMetadataError("Release metadata is not valid JSON", {
			cause: error,
		});
	}
}

/**
 * Reads the deployed release from same-origin `/release.json`. A response or
 * body that fails validation, including a body over `RELEASE_MAX_BYTES`,
 * rejects with a `ReleaseMetadataError` naming the failed check; a read
 * (headers or body) still pending after eight seconds rejects with a
 * `TimeoutError`. Aborting `signal` rejects with its reason; a signal that has
 * already aborted sends no request.
 */
export async function readRelease(
	ports: Pick<UpdatePorts, "fetch" | "origin" | "timers">,
	signal: AbortSignal,
): Promise<ReleaseId> {
	signal.throwIfAborted();
	const controller = new AbortController();
	const abort = () => controller.abort(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	const cancelTimeout = ports.timers.after(RELEASE_TIMEOUT_MS, () =>
		controller.abort(
			new DOMException("Release metadata timed out", "TimeoutError"),
		),
	);
	try {
		const response = await ports.fetch(new URL(RELEASE_PATH, ports.origin), {
			cache: "no-store",
			credentials: "same-origin",
			signal: controller.signal,
		});
		assertReleaseResponse(response, ports.origin);
		return parseRelease(await readReleaseBody(response.body));
	} finally {
		cancelTimeout();
		signal.removeEventListener("abort", abort);
	}
}

/**
 * The one task the watch has pending: its armed timer, or its check in flight
 * (aborted or not) until that check settles. The reducer arms a timer only
 * while no check is in flight, so one slot holds both.
 */
interface PendingTask {
	readonly kind: "timer" | "check";
	/** Clears the timer, or aborts the check. */
	readonly cancel: () => void;
}

/** The watch events a page signal becomes. */
type PageWatchEvent = Extract<
	WatchEvent,
	{ readonly type: PageSignal["type"] }
>;

function toWatchEvent(
	signal: PageSignal,
	page: Pick<PageLifecycle, "connected">,
): PageWatchEvent {
	switch (signal.type) {
		case "resume":
			return { type: "resume", connected: page.connected() };
		case "show":
			return { type: "show", connected: page.connected() };
		case "hide":
			return { type: "hide", persisted: signal.persisted };
		default:
			throw new TypeError(
				`Unknown page signal: ${JSON.stringify(signal satisfies never)}`,
			);
	}
}

/** Whether `error` is the reason the watch itself aborted a check with. */
const abortedBy = (signal: AbortSignal, error: unknown): boolean =>
	signal.aborted && error === signal.reason;

/**
 * Runs `check` at startup, after foreground and reconnect events (at most once
 * a minute), and every five minutes with jitter; failures back off to thirty
 * minutes. A hidden or offline tab keeps no timer and aborts its check. The
 * back/forward cache suspends the watch; an actual unload, or the returned
 * function, stops it and removes every listener.
 *
 * The schedule and its rules live in `reduceWatch`; this shell feeds it
 * events and carries out the effects it returns. It logs nothing when a check
 * resolves `false`, because the check reported that failure itself, and a
 * check that rejects with the reason the watch aborted it with ended as an
 * aborted check. Any other fault (a check that rejects, or a port that throws
 * or breaks the reducer's invariants) stops the watch for good, so a check
 * that never finished cannot outlive it, and goes to `reportFault` (which must
 * not throw), never into the failure backoff.
 */
export function watchConnectedUpdates(
	check: UpdateCheck,
	ports: Pick<
		UpdatePorts,
		"clock" | "timers" | "random" | "reportFault" | "page"
	>,
): () => void {
	const { clock, timers, random, reportFault, page } = ports;
	const subscription = new AbortController();
	const opened = openWatch(page.connected(), clock.now());
	let watch = opened.watch;
	let pending: PendingTask | null = null;

	/** Every way in: the page, the timer, a settled check and the owner. */
	function guarded(handle: () => void): void {
		try {
			handle();
		} catch (error) {
			fail(error);
		}
	}
	function fail(error: unknown): void {
		try {
			dispatch({ type: "stop" });
		} finally {
			reportFault(error);
		}
	}
	/**
	 * Applies `event`, which ends `settled` when it is the timer firing or the
	 * check finishing. The task is released only once the reducer accepts the
	 * event, so a fault leaves the shell and the reducer agreeing on it.
	 */
	function dispatch(
		event: WatchEvent,
		settled: PendingTask | null = null,
	): void {
		const step = reduceWatch(watch, event, clock.now());
		if (settled !== null) settle(settled);
		watch = step.watch;
		for (const effect of step.effects) perform(effect);
	}
	function perform(effect: WatchEffect): void {
		switch (effect.type) {
			case "arm-timer": {
				expectNothingPending("timer");
				const timer: PendingTask = {
					kind: "timer",
					cancel: timers.after(effect.delay, () =>
						guarded(() => dispatch({ type: "due" }, timer)),
					),
				};
				pending = timer;
				return;
			}
			case "start-check": {
				expectNothingPending("check");
				const controller = new AbortController();
				const task: PendingTask = {
					kind: "check",
					cancel: () => controller.abort(),
				};
				pending = task;
				run(task, controller.signal).catch(fail);
				return;
			}
			case "disarm-timer":
				pendingTask("timer").cancel();
				pending = null;
				return;
			case "abort-check":
				// The aborted check stays pending until it settles.
				pendingTask("check").cancel();
				return;
			case "detach":
				subscription.abort();
				return;
			default:
				throw new TypeError(
					`Unknown update watch effect: ${JSON.stringify(effect satisfies never)}`,
				);
		}
	}
	async function run(task: PendingTask, signal: AbortSignal): Promise<void> {
		let reached: boolean;
		try {
			reached = await check(signal);
		} catch (error) {
			if (!abortedBy(signal, error)) throw error;
			// The reducer already counts this check as aborted, whatever it reached.
			reached = false;
		}
		guarded(() =>
			dispatch({ type: "check-finished", reached, jitter: random() }, task),
		);
	}
	function expectNothingPending(kind: PendingTask["kind"]): void {
		if (pending !== null)
			throw new Error(
				`The update watch cannot start a ${kind} while its ${pending.kind} is pending`,
			);
	}
	function pendingTask(kind: PendingTask["kind"]): PendingTask {
		if (pending?.kind !== kind)
			throw new Error(`The update watch has no pending ${kind}`);
		return pending;
	}
	function settle(task: PendingTask): void {
		if (pending !== task)
			throw new Error(
				`The update watch's ${task.kind} settled while not pending`,
			);
		pending = null;
	}

	guarded(() => {
		page.subscribe(
			(signal) => guarded(() => dispatch(toWatchEvent(signal, page))),
			subscription.signal,
		);
		for (const effect of opened.effects) perform(effect);
	});
	return () => guarded(() => dispatch({ type: "stop" }));
}

/**
 * Asks before a reload would discard an edited form field or checked cooking
 * ingredient; returns whether the reload may proceed.
 */
export function confirmUpdateReload(
	ports: Pick<UpdatePorts, "document" | "confirm">,
): boolean {
	const forms = [...ports.document.querySelectorAll("form")];
	const dirtyForm = forms.some(
		(form) =>
			[...form.querySelectorAll("input")].some(
				(input) => !UNEDITABLE_INPUT_TYPES.has(input.type) && edited(input),
			) || [...form.querySelectorAll("textarea")].some(edited),
	);
	const dirty =
		dirtyForm || ports.document.querySelector(DIRTY_COOKING) !== null;
	return !dirty || ports.confirm(DISCARD_PROMPT);
}

const edited = (field: HTMLInputElement | HTMLTextAreaElement) =>
	!field.disabled && !field.readOnly && field.value !== field.defaultValue;

const attemptKey = (lane: UpdateLane) => `website-update-${lane}`;

/**
 * The release a previous reload of this tab tried to reach but did not: the
 * document still loaded `loaded`. Storage failures are reported and treated as
 * no attempt, so a blocked store never breaks the notice.
 */
export function staleUpdateAttempt(
	lane: UpdateLane,
	loaded: ReleaseId,
	ports: Pick<UpdatePorts, "session" | "diagnostics">,
): ReleaseId | null {
	const key = attemptKey(lane);
	try {
		const stored = ports.session.getItem(key);
		if (stored === null) return null;
		const attempt = parseAttempt(stored);
		if (attempt === null)
			ports.diagnostics.error("Discarded an invalid update attempt record.");
		else if (attempt.from === loaded && attempt.target !== loaded)
			return attempt.target;
		ports.session.removeItem(key);
	} catch (error) {
		ports.diagnostics.error(
			"Could not read update attempt state from sessionStorage.",
			...errorDetails(error),
		);
	}
	return null;
}

function parseAttempt(
	stored: string,
): { readonly from: ReleaseId; readonly target: ReleaseId } | null {
	let attempt: unknown;
	try {
		attempt = JSON.parse(stored);
	} catch {
		return null;
	}
	if (
		typeof attempt !== "object" ||
		attempt === null ||
		!("from" in attempt) ||
		!("target" in attempt)
	)
		return null;
	const { from, target } = attempt;
	return isReleaseId(from) && isReleaseId(target) ? { from, target } : null;
}

/**
 * Records the attempt, so `staleUpdateAttempt` can detect a reload that still
 * receives the old shell, then reloads. A storage failure is reported and the
 * reload still happens.
 */
export function reloadForUpdate(
	lane: UpdateLane,
	from: ReleaseId,
	target: ReleaseId,
	ports: Pick<UpdatePorts, "session" | "reload" | "diagnostics">,
): void {
	try {
		ports.session.setItem(attemptKey(lane), JSON.stringify({ from, target }));
	} catch (error) {
		ports.diagnostics.error(
			"Could not persist update attempt state to sessionStorage.",
			...errorDetails(error),
		);
	}
	ports.reload();
}

/** The page lifecycle of a browser window. */
export function browserPageLifecycle(
	window: Pick<
		Window,
		"addEventListener" | "removeEventListener" | "document" | "navigator"
	>,
): PageLifecycle {
	const { document, navigator } = window;
	return {
		connected: () => !document.hidden && navigator.onLine,
		online: () => navigator.onLine,
		subscribe(listener, signal) {
			if (signal.aborted) return;
			const resume = () => listener({ type: "resume" });
			const hide = (event: PageTransitionEvent) =>
				listener({ type: "hide", persisted: event.persisted });
			const show = () => listener({ type: "show" });
			window.addEventListener("focus", resume);
			window.addEventListener("online", resume);
			window.addEventListener("offline", resume);
			document.addEventListener("visibilitychange", resume);
			window.addEventListener("pagehide", hide);
			window.addEventListener("pageshow", show);
			// Removed on abort rather than through the `signal` listener option,
			// which rejects an AbortSignal created in another realm.
			signal.addEventListener(
				"abort",
				() => {
					window.removeEventListener("focus", resume);
					window.removeEventListener("online", resume);
					window.removeEventListener("offline", resume);
					document.removeEventListener("visibilitychange", resume);
					window.removeEventListener("pagehide", hide);
					window.removeEventListener("pageshow", show);
				},
				{ once: true },
			);
		},
	};
}

/** Binds every update port to a browser window. */
export function browserUpdatePorts(
	window: Window & typeof globalThis,
): UpdatePorts {
	const { location, console } = window;
	return {
		clock: { now: () => window.Date.now() },
		timers: {
			after(delayMs, callback) {
				const timer = window.setTimeout(callback, delayMs);
				return () => window.clearTimeout(timer);
			},
		},
		random: () => window.Math.random(),
		diagnostics: console,
		reportFault: (error) => window.reportError(error),
		page: browserPageLifecycle(window),
		fetch: (url, init) => window.fetch(url, init),
		origin: location.origin,
		// Reading `sessionStorage` throws where storage is blocked, so each call
		// resolves it and the attempt functions report the failure.
		session: {
			getItem: (key) => window.sessionStorage.getItem(key),
			setItem: (key, value) => window.sessionStorage.setItem(key, value),
			removeItem: (key) => window.sessionStorage.removeItem(key),
		},
		reload: () => location.reload(),
		document: window.document,
		confirm: (message) => window.confirm(message),
	};
}
