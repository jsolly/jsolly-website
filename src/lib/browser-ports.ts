// The shared ports bound to a browser window. Only an outermost entry calls
// these bindings; the cores it starts receive the ports they return.
import type { Timers } from "./ports.js";

/** Timers on `window`'s own timeout queue. */
export function browserTimers(
	window: Pick<Window, "setTimeout" | "clearTimeout">,
): Timers {
	return {
		after(delayMs, callback) {
			const timer = window.setTimeout(callback, delayMs);
			return () => window.clearTimeout(timer);
		},
	};
}
