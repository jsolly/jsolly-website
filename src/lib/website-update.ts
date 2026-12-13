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
	Timers,
} from "./ports.js";
import {
	type CheckOutcome,
	checkDelay,
	mayCheck,
	openWatch,
	reduceWatch,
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

/** The tab's visibility, connectivity and lifecycle events. */
export interface PageLifecycle {
	visible(): boolean;
	online(): boolean;
	/** Delivers page signals to `listener` until `signal` aborts. */
	subscribe(listener: (signal: PageSignal) => void, signal: AbortSignal): void;
}

/** The slice of a fetch `Response` a release read inspects. */
export interface ReleaseResponse {
	readonly ok: boolean;
	readonly redirected: boolean;
	readonly url: string;
	readonly headers: Pick<Headers, "get">;
	json(): Promise<unknown>;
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
 * failures, with the context only it has, and resolves `false`; it must not
 * reject.
 */
export type UpdateCheck = (signal: AbortSignal) => Promise<boolean>;

const FULL_SHA = /^[a-f0-9]{40}$/u;
const JSON_TYPE = /^application\/json\b/iu;
const RELEASE_PATH = "/release.json";
const RELEASE_TIMEOUT_MS = 8_000;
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

/** The error's name alone: messages can carry URLs or visitor data. */
export const errorName = (error: unknown) =>
	error instanceof Error ? error.name : "Unknown error";

/**
 * Reads the deployed release from same-origin `/release.json`. Anything but an
 * unredirected, same-origin JSON response fails as "Release metadata is
 * unavailable", a body without a full SHA as "Invalid release metadata", and a
 * read still pending after eight seconds with a `TimeoutError`.
 */
export async function readRelease(
	ports: Pick<UpdatePorts, "fetch" | "origin" | "timers">,
	signal?: AbortSignal,
): Promise<ReleaseId> {
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	const cancelTimeout = ports.timers.after(RELEASE_TIMEOUT_MS, () =>
		controller.abort(
			new DOMException("Release metadata timed out", "TimeoutError"),
		),
	);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	try {
		const response = await ports.fetch(new URL(RELEASE_PATH, ports.origin), {
			cache: "no-store",
			credentials: "same-origin",
			signal: controller.signal,
		});
		if (
			!response.ok ||
			response.redirected ||
			!fromOrigin(response.url, ports.origin) ||
			!JSON_TYPE.test(response.headers.get("content-type") ?? "")
		)
			throw new Error("Release metadata is unavailable");
		const release: unknown = await response.json();
		if (
			typeof release !== "object" ||
			release === null ||
			!("sha" in release) ||
			!isReleaseId(release.sha)
		)
			throw new Error("Invalid release metadata");
		return release.sha;
	} finally {
		cancelTimeout();
		signal?.removeEventListener("abort", abort);
	}
}

/** A response's URL is absolute, or empty when no network fetch produced it. */
const fromOrigin = (url: string, origin: string) =>
	url !== "" && new URL(url).origin === origin;

const idle = (): void => undefined;

/**
 * Runs `check` at startup, after foreground and reconnect events (at most once
 * a minute), and every five minutes with jitter; failures back off to thirty
 * minutes. A hidden or offline tab keeps no timer and aborts its check. The
 * back/forward cache suspends the watch; an actual unload, or the returned
 * function, stops it and removes every listener.
 *
 * The schedule lives in `reduceWatch`; this shell feeds it events, keeps one
 * timer for the next due check, and aborts a check the watch no longer
 * allows. It logs nothing when a check resolves `false`, because the check
 * reported that failure itself. A check that rejects breaks the `UpdateCheck`
 * contract: the watch reports the rejection and backs off as for a failure.
 */
export function watchConnectedUpdates(
	check: UpdateCheck,
	ports: Pick<
		UpdatePorts,
		"clock" | "timers" | "random" | "diagnostics" | "page"
	>,
): () => void {
	const { clock, timers, random, diagnostics, page } = ports;
	const connected = () => page.visible() && page.online();
	const lifetime = new AbortController();
	let watch = openWatch(connected());
	let cancelTimer = idle;
	let request: AbortController | null = null;

	// Each event re-plans, so a timer always fires into the watch it was planned
	// for; it fires early only if the clock moved back, and then re-plans.
	function plan() {
		cancelTimer();
		const delay = checkDelay(watch, clock.now());
		cancelTimer =
			delay === null
				? idle
				: timers.after(delay, () => {
						if (checkDelay(watch, clock.now()) === 0) void run();
						else plan();
					});
	}
	function dispatch(event: WatchEvent) {
		watch = reduceWatch(watch, event);
		if (!mayCheck(watch)) request?.abort();
		if (watch.phase === "stopped") lifetime.abort();
		plan();
	}
	async function run() {
		const current = new AbortController();
		request = current;
		dispatch({ type: "check-started", now: clock.now() });
		let outcome: CheckOutcome = "failure";
		try {
			if (await check(current.signal)) outcome = "success";
		} catch (error) {
			diagnostics.error(
				"Update check rejected instead of resolving false.",
				errorName(error),
			);
		}
		request = null;
		dispatch({
			type: "check-finished",
			outcome: current.signal.aborted ? "aborted" : outcome,
			now: clock.now(),
			jitter: random(),
		});
	}

	page.subscribe((signal) => {
		dispatch(
			signal.type === "hide"
				? signal
				: { type: signal.type, connected: connected() },
		);
	}, lifetime.signal);
	plan();
	return () => dispatch({ type: "stop" });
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
			errorName(error),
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
			errorName(error),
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
		visible: () => !document.hidden,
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
