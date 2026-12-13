// Shared vocabulary for the seams through which cores reach the outside world.
//
// Cores accept these as parameters; only an outermost entry (a CLI `main`,
// a Vercel function's default export, an Astro page or island mount, the
// service-worker entry, a tool config) binds the production value. This module
// imports nothing and uses erasable syntax only, so Edge, browser, worker and
// Node-run code can all depend on it.

/**
 * The environment variables a module reads, named so the dependency is explicit:
 * `Env<"VERCEL_ENV" | "NODE_ENV">`. The string index lets `process.env`, or any
 * plain map a test builds, satisfy every `Env`.
 */
export type Env<Name extends string> = Readonly<
	Record<string, string | undefined>
> & { readonly [Variable in Name]?: string | undefined };

/** Wall-clock time in epoch milliseconds, as `Date.now()` reports it. */
export interface Clock {
	now(): number;
}

/** One-shot timers. `after` returns a function that cancels the timer; cancelling one that already fired does nothing. */
export interface Timers {
	after(delayMs: number, callback: () => void): () => void;
}

/** A signal that aborts once `delayMs` has passed, as `AbortSignal.timeout` returns it. */
export type Deadline = (delayMs: number) => AbortSignal;

/** A uniformly distributed number in [0, 1), as `Math.random()` returns it. */
export type Random = () => number;

/** Where a module reports a failure it handles instead of throwing. `console` satisfies it. */
export interface Diagnostics {
	error(message: string, ...details: readonly unknown[]): void;
}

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
