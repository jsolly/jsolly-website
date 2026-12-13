// Shared vocabulary for the seams through which cores reach the outside world.
//
// Cores accept these as parameters; only an outermost entry (a CLI `main`,
// a Vercel function's default export, an Astro page or island mount, the
// service-worker entry, a tool config) binds the production value. This module
// imports nothing and uses erasable syntax only, so Edge, browser, worker and
// Node-run code can all depend on it.

/** The environment variables a module reads: a read of any other name fails to compile. */
export type Env<Name extends string> = {
	readonly [Variable in Name]?: string | undefined;
};

/** Wall-clock time in epoch milliseconds, as `Date.now()` reports it. */
export interface Clock {
	now(): number;
}

/**
 * Where a module writes what it reports: `info` for progress, `error` for a
 * failure it handled instead of throwing, with any details that explain it. A
 * command-line entry's `info` goes to standard output and its `error` to
 * standard error. `console` satisfies it; a module that only reports failures
 * takes `Pick<Logger, "error">`.
 */
export interface Logger {
	info(line: string): void;
	error(message: string, ...details: readonly unknown[]): void;
}

/**
 * Bounds one operation: a signal that aborts once `ms` milliseconds pass, as
 * `AbortSignal.timeout(ms)` returns. Use it where the signal is all the
 * operation needs; work that must also cancel its bound or order it against
 * other scheduled work takes `Timers`.
 */
export type Deadline = (ms: number) => AbortSignal;

/** One-shot timers. `after` returns a function that cancels the timer; cancelling one that already fired does nothing. */
export interface Timers {
	after(delayMs: number, callback: () => void): () => void;
}

/** A uniformly distributed number in [0, 1), as `Math.random()` returns it. */
export type Random = () => number;

/**
 * Raises an error no caller can handle, as an uncaught exception would, so the
 * page's error reporting sees it. A window's `reportError` satisfies it. It
 * is where a fault ends, so it must not throw: its caller has nowhere left to
 * send the error.
 */
export type ReportFault = (error: unknown) => void;

/** String key-value storage. `sessionStorage` and `localStorage` satisfy it. */
export interface KeyValueStore {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}
