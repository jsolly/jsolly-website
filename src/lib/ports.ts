// Shared vocabulary for the seams through which cores reach the outside world.
//
// Cores accept these as parameters; only an outermost entry (a CLI `main`,
// a Vercel function's default export, an Astro page or island mount, the
// service-worker entry, a tool config) binds the production value. This module
// imports nothing and uses erasable syntax only, so Edge, browser, worker and
// Node-run code can all depend on it.

/**
 * The environment variables a module reads, and only those:
 * `Env<"VERCEL_ENV" | "NODE_ENV">` rejects a read of any other name at compile
 * time. With each name declared on `NodeJS.ProcessEnv` (src/env.d.ts),
 * `process.env` satisfies the `Env`, so an entry passes it straight through; a
 * test passes a plain object literal naming just the variables it sets.
 */
export type Env<Name extends string> = {
	readonly [Variable in Name]?: string | undefined;
};
