// The shared ports bound to this Node process. Only an outermost entry (a
// command-line entry's import.meta.main block, a Vercel function, a suite that
// drives a real run) uses these bindings; the cores it starts receive them.
import type { Clock, Deadline, Timers } from "./ports.js";

/** Whether `error` is Node's report that nothing exists at a file path. */
export const isMissingFile = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

/** Wall-clock time from the system clock. */
export const nodeClock: Clock = { now: () => Date.now() };

/** Deadlines on Node's own timeout queue; a pending one never holds the process open. */
export const nodeDeadline: Deadline = (ms) => AbortSignal.timeout(ms);

/** Timers on Node's own timeout queue. */
export const nodeTimers: Timers = {
	after(delayMs, callback) {
		const timer = setTimeout(callback, delayMs);
		return () => {
			clearTimeout(timer);
		};
	},
};
