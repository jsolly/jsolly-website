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

/** Where a command-line entry writes its lines: `info` to standard output, `error` to standard error. `console` satisfies it. */
export interface Logger {
	info(line: string): void;
	error(line: string): void;
}

/** A signal that aborts once `ms` milliseconds pass, as `AbortSignal.timeout(ms)` returns. */
export type Deadline = (ms: number) => AbortSignal;
