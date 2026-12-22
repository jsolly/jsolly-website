// Release checks shared by the site update notice and the recipe app: read the
// deployed release, schedule checks while the tab is connected and visible,
// and carry an update attempt across the reload that applies it.

import { fieldsOf } from "./guards.js";
import { isReleaseId, type ReleaseId } from "./release-id.js";

/** Which client owns an update attempt; each keeps its own retry record. */
type UpdateLane = "site" | "recipes";

const RELEASE_PATH = "/release.json";
const RELEASE_TIMEOUT_MS = 8_000;
const JSON_TYPE = /^application\/json\b/iu;
const MINUTE_MS = 60_000;
const INTERVAL_MS = 5 * MINUTE_MS;
const FIRST_RETRY_MS = 2 * MINUTE_MS;
const MAX_RETRY_MS = 30 * MINUTE_MS;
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

/** The element of an update notice that `selector` names under `root`; throws when the page lacks it. */
export function requireElement<T extends Element>(
	root: ParentNode,
	selector: string,
	type: abstract new () => T,
): T {
	const element = root.querySelector(selector);
	if (!(element instanceof type))
		throw new Error(`The update notice is missing ${selector}`);
	return element;
}

/** The tab is visible and online, so update checks may run. */
const connected = (): boolean => !document.hidden && navigator.onLine;

/**
 * Calls `listener` with each focus, connectivity, visibility and
 * back/forward-cache (`pagehide`, `pageshow`) event, until `signal` aborts.
 */
export function subscribePage(
	listener: (event: Event) => void,
	signal?: AbortSignal,
): void {
	const options: AddEventListenerOptions = signal ? { signal } : {};
	for (const type of ["focus", "online", "offline", "pagehide", "pageshow"])
		window.addEventListener(type, listener, options);
	document.addEventListener("visibilitychange", listener, options);
}

/**
 * Reads the deployed release from same-origin `/release.json`, uncached,
 * giving up after eight seconds or when `signal` aborts.
 */
export async function readRelease(signal?: AbortSignal): Promise<ReleaseId> {
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	const timer = setTimeout(
		() =>
			controller.abort(
				new DOMException("Release metadata timed out", "TimeoutError"),
			),
		RELEASE_TIMEOUT_MS,
	);
	try {
		const response = await fetch(RELEASE_PATH, {
			cache: "no-store",
			credentials: "same-origin",
			signal: controller.signal,
		});
		const type = response.headers.get("content-type") ?? "";
		if (!response.ok || response.redirected || !JSON_TYPE.test(type))
			throw new Error(
				`${RELEASE_PATH} answered HTTP ${response.status} from ${response.url} as ${type || "no content type"}`,
			);
		const { sha } = fieldsOf(await response.json());
		if (!isReleaseId(sha))
			throw new Error(
				`${RELEASE_PATH} sha is not a full release SHA: ${JSON.stringify(sha)}`,
			);
		return sha;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
	}
}

/**
 * Runs `check` at startup, after foreground and reconnect events (at most once
 * a minute after the last check), and every five minutes with ±10% jitter;
 * consecutive failures back off from two minutes to thirty. `check` resolves
 * whether it reached the server and reports its own failures. A hidden or
 * offline tab keeps no timer and aborts its check; the back/forward cache
 * suspends the watch, and an actual unload removes every listener.
 */
export function watchConnectedUpdates(
	check: (signal: AbortSignal) => Promise<boolean>,
): void {
	const listening = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: AbortController | null = null;
	let suspended = false;
	let failures = 0;
	let lastAttempt = Number.NEGATIVE_INFINITY;
	let nextAttempt = Number.NEGATIVE_INFINITY;

	/** Arms the timer while a check may start, and aborts one that may not run. */
	function schedule() {
		clearTimeout(timer);
		if (suspended || listening.signal.aborted || !connected()) {
			running?.abort();
			return;
		}
		if (running === null)
			timer = setTimeout(due, Math.max(0, nextAttempt - Date.now()));
	}
	function due() {
		// Early only when the clock moved back.
		if (Date.now() < nextAttempt) {
			schedule();
			return;
		}
		const controller = new AbortController();
		running = controller;
		lastAttempt = Date.now();
		check(controller.signal)
			.then((reached) => {
				running = null;
				// An aborted check is neither a success nor a failure.
				if (!controller.signal.aborted) failures = reached ? 0 : failures + 1;
				const delay =
					failures === 0
						? INTERVAL_MS
						: Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
				nextAttempt = Date.now() + delay * (0.9 + Math.random() * 0.2);
				schedule();
			})
			.catch((error: unknown) => window.reportError(error));
	}

	subscribePage((event) => {
		if (event instanceof PageTransitionEvent && event.type === "pagehide") {
			suspended = true;
			if (!event.persisted) listening.abort();
			schedule();
			return;
		}
		if (event.type === "pageshow") suspended = false;
		// Foregrounding never shortens a failure backoff, so reconnect storms
		// do not hammer a server that is already failing.
		if (failures === 0)
			nextAttempt = Math.min(nextAttempt, lastAttempt + MINUTE_MS);
		schedule();
	}, listening.signal);
	schedule();
}

const edited = (field: HTMLInputElement | HTMLTextAreaElement) =>
	!field.disabled && !field.readOnly && field.value !== field.defaultValue;

/**
 * Asks before a reload would discard an edited form field or checked cooking
 * ingredient; returns whether the reload may proceed.
 */
export function confirmUpdateReload(): boolean {
	const dirtyForm =
		[...document.querySelectorAll("form input")].some(
			(input) =>
				input instanceof HTMLInputElement &&
				!UNEDITABLE_INPUT_TYPES.has(input.type) &&
				edited(input),
		) ||
		[...document.querySelectorAll("form textarea")].some(
			(field) => field instanceof HTMLTextAreaElement && edited(field),
		);
	const dirty = dirtyForm || document.querySelector(DIRTY_COOKING) !== null;
	// biome-ignore lint/suspicious/noAlert: the browser's own dialog asks before a reload discards the reader's unsaved work.
	return !dirty || window.confirm(DISCARD_PROMPT);
}

// The key and the `{from, target}` record are a cross-release contract: one
// release writes it and the next reads it (docs/development.md).
const attemptKey = (lane: UpdateLane) => `website-update-${lane}`;

/**
 * The release a previous reload of this tab tried to reach but did not: the
 * document still loaded `loaded`. Storage failures are logged and treated as
 * no attempt, so a blocked store never breaks the notice.
 */
export function staleUpdateAttempt(
	lane: UpdateLane,
	loaded: ReleaseId,
): ReleaseId | null {
	const key = attemptKey(lane);
	try {
		const stored = sessionStorage.getItem(key);
		if (stored === null) return null;
		const { from, target } = fieldsOf(parseStored(stored));
		if (!isReleaseId(from) || !isReleaseId(target))
			console.error("Discarded an invalid update attempt record.");
		else if (from === loaded && target !== loaded) return target;
		sessionStorage.removeItem(key);
	} catch (error) {
		console.error(
			"Could not read update attempt state from sessionStorage.",
			error,
		);
	}
	return null;
}

/** A stored record that is not JSON reads as no record. */
function parseStored(stored: string): unknown {
	try {
		return JSON.parse(stored);
	} catch {
		return null;
	}
}

/**
 * Records the attempt, so `staleUpdateAttempt` can detect a reload that still
 * receives the old shell, then reloads. A storage failure is logged and the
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
			error,
		);
	}
	location.reload();
}
