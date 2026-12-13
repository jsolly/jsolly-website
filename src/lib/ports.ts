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
