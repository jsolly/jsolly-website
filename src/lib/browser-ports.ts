// The shared ports bound to a browser global scope: a window or a worker's.
// Only an outermost entry calls these bindings; the cores it starts receive the
// ports they return.
import type { Timers } from "./ports.js";

/** Timers on `scope`'s own timeout queue. */
export function browserTimers(
	scope: Pick<WindowOrWorkerGlobalScope, "setTimeout" | "clearTimeout">,
): Timers {
	return {
		after(delayMs, callback) {
			const timer = scope.setTimeout(callback, delayMs);
			return () => scope.clearTimeout(timer);
		},
	};
}
