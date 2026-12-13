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
	delayUntilNext,
	finishAttempt,
	foreground,
	STARTUP_SCHEDULE,
	startAttempt,
	type UpdateSchedule,
} from "./update-schedule.js";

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
	/** Delivers page signals until the returned function is called. */
	subscribe(listener: (signal: PageSignal) => void): () => void;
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

/** Reports whether a check reached the server; a thrown error counts as a failure. */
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
 * Reads the deployed release from same-origin `/release.json`, failing on a
 * redirect, another origin, a non-JSON response or anything but a full SHA,
 * and after eight seconds.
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
			new URL(response.url).origin !== ports.origin ||
			!JSON_TYPE.test(response.headers.get("content-type") ?? "")
		)
			throw new Error("Release metadata is unavailable");
		const release = await response.json();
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

/**
 * Runs `check` at startup, after foreground and reconnect events (at most once
 * a minute), and every five minutes with jitter; failures back off to thirty
 * minutes. A hidden or offline tab keeps no timer and aborts its check. The
 * back/forward cache suspends the watch; an actual unload, or the returned
 * function, stops it and removes every listener.
 */
export function watchConnectedUpdates(
	check: UpdateCheck,
	ports: Pick<
		UpdatePorts,
		"clock" | "timers" | "random" | "diagnostics" | "page"
	>,
): () => void {
	const { clock, timers, random, diagnostics, page } = ports;
	let schedule: UpdateSchedule = STARTUP_SCHEDULE;
	let cancelTimer: () => void = () => undefined;
	let request: AbortController | null = null;
	let suspended = false;
	let stopped = false;

	const available = () =>
		!stopped && !suspended && page.visible() && page.online();
	const cancel = () => {
		cancelTimer();
		request?.abort();
	};
	const arm = () => {
		cancelTimer();
		if (available())
			cancelTimer = timers.after(delayUntilNext(schedule, clock.now()), () => {
				void run();
			});
	};
	async function run() {
		if (!available() || request) return;
		const now = clock.now();
		if (now < schedule.nextAttempt) {
			arm();
			return;
		}
		const current = new AbortController();
		request = current;
		schedule = startAttempt(schedule, now);
		let outcome: CheckOutcome;
		try {
			outcome = (await check(current.signal)) ? "success" : "failure";
		} catch (error) {
			outcome = "failure";
			if (!current.signal.aborted)
				diagnostics.error("Scheduled update check failed.", errorName(error));
		}
		request = null;
		schedule = finishAttempt(
			schedule,
			current.signal.aborted ? "aborted" : outcome,
			clock.now(),
			random(),
		);
		arm();
	}
	const resume = () => {
		if (!available()) {
			cancel();
			return;
		}
		schedule = foreground(schedule);
		arm();
	};
	const unsubscribe = page.subscribe((signal) => {
		switch (signal.type) {
			case "resume":
				resume();
				return;
			case "hide":
				suspended = true;
				cancel();
				if (!signal.persisted) stop();
				return;
			case "show":
				suspended = false;
				resume();
				return;
			default:
				throw new TypeError(
					`Unknown page signal: ${JSON.stringify(signal satisfies never)}`,
				);
		}
	});
	function stop() {
		stopped = true;
		cancel();
		unsubscribe();
	}
	arm();
	return stop;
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
		subscribe(listener) {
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
			return () => {
				window.removeEventListener("focus", resume);
				window.removeEventListener("online", resume);
				window.removeEventListener("offline", resume);
				document.removeEventListener("visibilitychange", resume);
				window.removeEventListener("pagehide", hide);
				window.removeEventListener("pageshow", show);
			};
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
