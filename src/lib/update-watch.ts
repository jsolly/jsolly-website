// The connected update watch as a pure state machine: when a visible, online
// tab next checks for a new website release, how page events, its timer and
// check results move that time, and which effects the shell must carry out.
// `watchConnectedUpdates` (website-update.ts) feeds it events and carries out
// its effects with a real timer, listeners and requests.

const MINUTE_MS = 60_000;
const INTERVAL_MS = 5 * MINUTE_MS;
const FOREGROUND_COALESCE_MS = MINUTE_MS;
const FIRST_RETRY_MS = 2 * MINUTE_MS;
const MAX_RETRY_MS = 30 * MINUTE_MS;
const JITTER_SPAN = 0.2;

interface UpdateSchedule {
	/** Consecutive checks that failed; any success resets it. */
	readonly failures: number;
	/** Epoch ms the latest check started; -Infinity before the first. */
	readonly lastAttempt: number;
	/** Epoch ms before which no check may start; -Infinity while due at once. */
	readonly nextAttempt: number;
}

/**
 * `suspended` while the page sits in the back/forward cache; `stopped`, once
 * the page unloads or the watch's owner or a fault stops it, is final.
 */
type WatchPhase = "running" | "suspended" | "stopped";

/**
 * The check in flight, if any. A `running` check becomes `aborted` the moment
 * the watch stops allowing checks, and stays so until it finishes.
 */
type CheckState = "idle" | "running" | "aborted";

export interface UpdateWatch {
	readonly phase: WatchPhase;
	/** The tab is visible and online. */
	readonly connected: boolean;
	readonly check: CheckState;
	readonly schedule: UpdateSchedule;
	/**
	 * The `nextAttempt` the shell's timer is armed for, or `null` while it is
	 * disarmed. It is armed exactly while a check may start and none is in
	 * flight, so a timer and a check are never pending together.
	 */
	readonly timer: number | null;
}

/** How a check ended. An aborted check (the tab hid, went offline or unloaded) is neither. */
type CheckOutcome = "success" | "failure" | "aborted";

export type WatchEvent =
	/** Focus, visibility or connectivity changed. */
	| { readonly type: "resume"; readonly connected: boolean }
	/** The page left: into the back/forward cache when `persisted`, else for good. */
	| { readonly type: "hide"; readonly persisted: boolean }
	/** The page was shown, including on return from the back/forward cache. */
	| { readonly type: "show"; readonly connected: boolean }
	/** The watch's owner stopped it, or a fault did. */
	| { readonly type: "stop" }
	/** The armed timer fired. */
	| { readonly type: "due" }
	| {
			readonly type: "check-finished";
			/** The check resolved that it reached the server. */
			readonly reached: boolean;
			/** In [0, 1); spreads the next delay over ±10%. */
			readonly jitter: number;
	  };

export type WatchEffect =
	/**
	 * Arm the timer to deliver `due` after `delay` ms. A check already due
	 * arms a zero delay rather than starting at once, so it never starts
	 * inside the event, or the mount, that made it due.
	 */
	| { readonly type: "arm-timer"; readonly delay: number }
	| { readonly type: "disarm-timer" }
	/** Start a check, with a signal that only its `abort-check` aborts. */
	| { readonly type: "start-check" }
	/** Abort the check in flight; its `check-finished` still follows. */
	| { readonly type: "abort-check" }
	/** Stop listening to the page: the watch has stopped for good. */
	| { readonly type: "detach" };

/** The watch after one event, and the effects that event calls for, in order. */
export interface WatchStep {
	readonly watch: UpdateWatch;
	readonly effects: readonly WatchEffect[];
}

/** A new document's watch at `now`: it has never checked, so it is due at once. */
export function openWatch(connected: boolean, now: number): WatchStep {
	const opened: UpdateWatch = {
		phase: "running",
		connected,
		check: "idle",
		schedule: {
			failures: 0,
			lastAttempt: Number.NEGATIVE_INFINITY,
			nextAttempt: Number.NEGATIVE_INFINITY,
		},
		timer: null,
	};
	return reconcile(opened, opened, now);
}

/** Whether a check may start or keep running. */
const mayCheck = (watch: UpdateWatch): boolean =>
	watch.phase === "running" && watch.connected;

/**
 * Applies one event at `now`. A stopped watch ignores every event and calls
 * for nothing. A running check the event disallows is aborted, the event that
 * stops the watch detaches it, and the timer follows the schedule. A timer
 * that fires while disarmed, a check that finishes without starting, or
 * jitter outside [0, 1) throws.
 */
export function reduceWatch(
	watch: UpdateWatch,
	event: WatchEvent,
	now: number,
): WatchStep {
	if (watch.phase === "stopped") return { watch, effects: [] };
	return reconcile(watch, transition(watch, event, now), now);
}

function transition(
	watch: UpdateWatch,
	event: WatchEvent,
	now: number,
): UpdateWatch {
	switch (event.type) {
		case "resume":
			return foreground({ ...watch, connected: event.connected });
		case "hide":
			return { ...watch, phase: event.persisted ? "suspended" : "stopped" };
		case "show":
			return foreground({
				...watch,
				phase: "running",
				connected: event.connected,
			});
		case "stop":
			return { ...watch, phase: "stopped" };
		case "due":
			if (watch.timer === null)
				throw new Error("The update watch's timer fired while disarmed");
			// Early only when the clock moved back; `reconcile` re-arms it.
			if (now < watch.schedule.nextAttempt) return { ...watch, timer: null };
			return {
				...watch,
				check: "running",
				schedule: { ...watch.schedule, lastAttempt: now },
				timer: null,
			};
		case "check-finished":
			return {
				...watch,
				check: "idle",
				schedule: finishAttempt(
					watch.schedule,
					outcomeOf(watch.check, event.reached),
					now,
					event.jitter,
				),
			};
		default:
			throw new TypeError(
				`Unknown update watch event: ${JSON.stringify(event satisfies never)}`,
			);
	}
}

/**
 * The effects that carry the shell from `before` to `after`, and `after` as
 * they leave it: a check the watch no longer allows is aborted, and the timer
 * is armed for the next check exactly while one may start. A next check that
 * is already past due, after a foreground event or on return from the
 * back/forward cache, arms a zero delay: due now, on the shell's next task.
 */
function reconcile(
	before: UpdateWatch,
	after: UpdateWatch,
	now: number,
): WatchStep {
	const aborts = after.check === "running" && !mayCheck(after);
	const starts = before.check === "idle" && after.check === "running";
	const timer =
		mayCheck(after) && after.check === "idle"
			? after.schedule.nextAttempt
			: null;
	const effects: WatchEffect[] = [];
	if (aborts) effects.push({ type: "abort-check" });
	if (after.timer !== null && after.timer !== timer)
		effects.push({ type: "disarm-timer" });
	if (after.phase === "stopped") effects.push({ type: "detach" });
	if (timer !== null && timer !== after.timer)
		effects.push({ type: "arm-timer", delay: Math.max(0, timer - now) });
	if (starts) effects.push({ type: "start-check" });
	return {
		watch: { ...after, check: aborts ? "aborted" : after.check, timer },
		effects,
	};
}

function outcomeOf(check: CheckState, reached: boolean): CheckOutcome {
	switch (check) {
		case "idle":
			throw new Error("An update check finished without starting");
		case "running":
			return reached ? "success" : "failure";
		case "aborted":
			return "aborted";
		default:
			throw new TypeError(
				`Unknown update check state: ${JSON.stringify(check satisfies never)}`,
			);
	}
}

/**
 * Schedules the check after one that ended at `now`: five minutes after a
 * success, or after consecutive failures a backoff that doubles from two
 * minutes and is capped at thirty. `jitter` spreads the delay over ±10%.
 */
function finishAttempt(
	schedule: UpdateSchedule,
	outcome: CheckOutcome,
	now: number,
	jitter: number,
): UpdateSchedule {
	if (!(jitter >= 0 && jitter < 1))
		throw new RangeError(
			`Update check jitter must be in [0, 1), got ${jitter}`,
		);
	const failures = nextFailures(schedule.failures, outcome);
	const delay =
		failures === 0
			? INTERVAL_MS
			: Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
	const spread = 1 - JITTER_SPAN / 2 + JITTER_SPAN * jitter;
	return { ...schedule, failures, nextAttempt: now + delay * spread };
}

function nextFailures(failures: number, outcome: CheckOutcome): number {
	switch (outcome) {
		case "success":
			return 0;
		case "failure":
			return failures + 1;
		case "aborted":
			return failures;
		default:
			throw new TypeError(
				`Unknown update check outcome: ${JSON.stringify(outcome satisfies never)}`,
			);
	}
}

/**
 * A foreground or reconnect event brings the next check forward to one minute
 * after the latest one, so a returning visitor sees a new release promptly.
 */
function foreground(watch: UpdateWatch): UpdateWatch {
	const { schedule } = watch;
	// Foregrounding never shortens a failure backoff: reconnect storms must not
	// hammer a server that is already failing.
	if (schedule.failures > 0) return watch;
	const nextAttempt = Math.min(
		schedule.nextAttempt,
		schedule.lastAttempt + FOREGROUND_COALESCE_MS,
	);
	return { ...watch, schedule: { ...schedule, nextAttempt } };
}
