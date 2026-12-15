// Release checks shared by the site update notice and the recipe app: read the
// deployed release, schedule checks while the tab is connected and visible,
// and carry an update attempt across the reload that applies it.

import { isReleaseId, type ReleaseId } from "./release-id.js";
import {
	openWatch,
	reduceWatch,
	type WatchEffect,
	type WatchEvent,
} from "./update-watch.js";

/** Which client owns an update attempt; each keeps its own retry record. */
export type UpdateLane = "site" | "recipes";

/** The page events the scheduler reacts to. */
type PageSignal =
	| { readonly type: "resume" }
	| { readonly type: "hide"; readonly persisted: boolean }
	| { readonly type: "show" };

/** The tab is visible and online, so update checks may run. */
const connected = (): boolean => !document.hidden && navigator.onLine;

/**
 * Delivers the tab's connectivity and lifecycle events to `listener`, until
 * `signal` aborts when one is given: focus, connectivity and visibility
 * changes resume, and the back/forward cache hides and shows the page.
 */
export function subscribePage(
	listener: (signal: PageSignal) => void,
	signal?: AbortSignal,
): void {
	if (signal?.aborted) return;
	const resume = () => listener({ type: "resume" });
	const options: AddEventListenerOptions = signal ? { signal } : {};
	window.addEventListener("focus", resume, options);
	window.addEventListener("online", resume, options);
	window.addEventListener("offline", resume, options);
	document.addEventListener("visibilitychange", resume, options);
	window.addEventListener(
		"pagehide",
		(event) => listener({ type: "hide", persisted: event.persisted }),
		options,
	);
	window.addEventListener(
		"pageshow",
		() => listener({ type: "show" }),
		options,
	);
}

/**
 * Resolves whether the check reached the server. A check reports its own
 * failures, with the context only it has, and resolves `false`; a rejection is
 * a fault in the check, not a failed check.
 */
export type UpdateCheck = (signal: AbortSignal) => Promise<boolean>;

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

/**
 * The server answered a release read, but not with release metadata. The
 * message names the check that failed and carries only what the server sent
 * (a status, an origin, a content type, a SHA field), never visitor data.
 */
class ReleaseMetadataError extends Error {
	override readonly name = "ReleaseMetadataError";
}

/**
 * What the log may record about an error: its name, plus the message of a
 * `ReleaseMetadataError`. Other messages can carry URLs or visitor data.
 */
export function errorDetails(error: unknown): readonly string[] {
	if (error instanceof ReleaseMetadataError) return [error.name, error.message];
	return [error instanceof Error ? error.name : "Unknown error"];
}

/** Decodes a `/release.json` body: an object whose `sha` is a full release SHA. */
function parseRelease(json: unknown): ReleaseId {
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

/** The body, declared or read, runs over `RELEASE_MAX_BYTES`. */
const tooLarge = (): ReleaseMetadataError =>
	new ReleaseMetadataError(
		`Release metadata must be at most ${RELEASE_MAX_BYTES} bytes`,
	);

/**
 * Throws a `ReleaseMetadataError` naming the first check `response` fails: it
 * must be a successful, unredirected answer from `origin` with a JSON content
 * type, and must not declare a body over `RELEASE_MAX_BYTES`.
 */
function assertReleaseResponse(response: Response, origin: string): void {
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
	if (Number(response.headers.get("content-length")) > RELEASE_MAX_BYTES)
		throw tooLarge();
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
 * Decodes a release body read whole by the browser: at most
 * `RELEASE_MAX_BYTES` of UTF-8, holding JSON.
 */
function decodeReleaseBody(text: string): unknown {
	if (new TextEncoder().encode(text).byteLength > RELEASE_MAX_BYTES)
		throw tooLarge();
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
 * body that fails validation, including a declared length over
 * `RELEASE_MAX_BYTES` (before the body is read) or a body over it, rejects
 * with a `ReleaseMetadataError` naming the failed check; a read
 * (headers or body) still pending after eight seconds rejects with a
 * `TimeoutError`. Aborting `signal`, when given, rejects with its reason; a
 * signal that has already aborted sends no request.
 */
export async function readRelease(signal?: AbortSignal): Promise<ReleaseId> {
	signal?.throwIfAborted();
	const { origin } = location;
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	const timeout = setTimeout(
		() =>
			controller.abort(
				new DOMException("Release metadata timed out", "TimeoutError"),
			),
		RELEASE_TIMEOUT_MS,
	);
	try {
		const response = await fetch(new URL(RELEASE_PATH, origin), {
			cache: "no-store",
			credentials: "same-origin",
			signal: controller.signal,
		});
		assertReleaseResponse(response, origin);
		return parseRelease(decodeReleaseBody(await response.text()));
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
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

function toWatchEvent(signal: PageSignal): PageWatchEvent {
	switch (signal.type) {
		case "resume":
			return { type: "resume", connected: connected() };
		case "show":
			return { type: "show", connected: connected() };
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
 * back/forward cache suspends the watch; an actual unload stops it and removes
 * every listener.
 *
 * The schedule and its rules live in `reduceWatch`; this shell feeds it
 * events and carries out the effects it returns. It logs nothing when a check
 * resolves `false`, because the check reported that failure itself, and a
 * check that rejects with the reason the watch aborted it with ended as an
 * aborted check. Any other fault (a check that rejects, or a listener that
 * throws or breaks the reducer's invariants) stops the watch for good, so a
 * check that never finished cannot outlive it, and goes to the window's
 * `reportError`, never into the failure backoff.
 */
export function watchConnectedUpdates(check: UpdateCheck): void {
	const subscription = new AbortController();
	const opened = openWatch(connected(), Date.now());
	let watch = opened.watch;
	let pending: PendingTask | null = null;

	/** Every way in: the page, the timer and a settled check. */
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
			window.reportError(error);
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
		const step = reduceWatch(watch, event, Date.now());
		if (settled !== null) settle(settled);
		watch = step.watch;
		for (const effect of step.effects) perform(effect);
	}
	function perform(effect: WatchEffect): void {
		switch (effect.type) {
			case "arm-timer": {
				expectNothingPending("timer");
				const id = setTimeout(
					() => guarded(() => dispatch({ type: "due" }, timer)),
					effect.delay,
				);
				const timer: PendingTask = {
					kind: "timer",
					cancel: () => clearTimeout(id),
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
			dispatch(
				{ type: "check-finished", reached, jitter: Math.random() },
				task,
			),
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
		subscribePage(
			(signal) => guarded(() => dispatch(toWatchEvent(signal))),
			subscription.signal,
		);
		for (const effect of opened.effects) perform(effect);
	});
}

/**
 * Asks before a reload would discard an edited form field or checked cooking
 * ingredient; returns whether the reload may proceed.
 */
export function confirmUpdateReload(): boolean {
	const forms = [...document.querySelectorAll("form")];
	const dirtyForm = forms.some(
		(form) =>
			[...form.querySelectorAll("input")].some(
				(input) => !UNEDITABLE_INPUT_TYPES.has(input.type) && edited(input),
			) || [...form.querySelectorAll("textarea")].some(edited),
	);
	const dirty = dirtyForm || document.querySelector(DIRTY_COOKING) !== null;
	// biome-ignore lint/suspicious/noAlert: the browser's own dialog asks before a reload discards the reader's unsaved work.
	return !dirty || window.confirm(DISCARD_PROMPT);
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
): ReleaseId | null {
	const key = attemptKey(lane);
	try {
		// Reading `sessionStorage` throws where storage is blocked.
		const stored = sessionStorage.getItem(key);
		if (stored === null) return null;
		const attempt = parseAttempt(stored);
		if (attempt === null)
			console.error("Discarded an invalid update attempt record.");
		else if (attempt.from === loaded && attempt.target !== loaded)
			return attempt.target;
		sessionStorage.removeItem(key);
	} catch (error) {
		console.error(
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
): void {
	try {
		sessionStorage.setItem(attemptKey(lane), JSON.stringify({ from, target }));
	} catch (error) {
		console.error(
			"Could not persist update attempt state to sessionStorage.",
			...errorDetails(error),
		);
	}
	location.reload();
}
