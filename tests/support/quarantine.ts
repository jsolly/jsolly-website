// Explicit Phase 1 quarantine ledger and temporary test workarounds.
//
// Every helper exported here exists ONLY because the underlying production
// module lacks a native external seam (injectable clock, env, logger, fs,
// HTTP/AWS transport, DOM/storage, or cache). Phase 2 (/gauntlet-loop) must
// refactor the supporting code to expose clean Sans-I/O seams, rewrite the
// callers to use those native seams, and delete this file completely.
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { vi } from "vitest";

const QUARANTINED_ENV_KEYS = ["MAINTENANCE_MODE", "NODE_ENV"] as const;

export type QuarantinedEnvVar = (typeof QUARANTINED_ENV_KEYS)[number];

/**
 * QUARANTINE(phase-2): Mutates `process.env` because production modules read
 * global `process.env` directly:
 * - `api/recipe-browse.mjs:77` (`MAINTENANCE_MODE`)
 */
export async function withQuarantinedEnv<T>(
	overrides: Partial<Record<QuarantinedEnvVar, string | undefined>>,
	fn: () => Promise<T> | T,
): Promise<T> {
	// src/env.d.ts declares these variables read-only for production code.
	const env: Record<string, string | undefined> = process.env;
	const previous = new Map<QuarantinedEnvVar, string | undefined>();
	for (const key of QUARANTINED_ENV_KEYS) {
		if (!Object.hasOwn(overrides, key)) continue;
		const value = overrides[key];
		previous.set(key, env[key]);
		if (value === undefined) {
			Reflect.deleteProperty(env, key);
		} else {
			env[key] = value;
		}
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) {
				Reflect.deleteProperty(env, key);
			} else {
				env[key] = value;
			}
		}
	}
}

/**
 * QUARANTINE(phase-2): Mutates `process.chdir()` because
 * `monitoring/production-smoke.mjs:28` hardcodes
 * `resolve("production-smoke-artifacts")` relative to `process.cwd()`.
 */
export async function withQuarantinedCwd<T>(
	directory: string,
	fn: () => Promise<T> | T,
): Promise<T> {
	const previous = process.cwd();
	process.chdir(directory);
	try {
		return await fn();
	} finally {
		process.chdir(previous);
	}
}

/**
 * QUARANTINE(phase-2): Spies on global `console.error` because these modules
 * call `console.error` (and/or fire implicit `reportError`) without an
 * injectable logger seam:
 * - `src/lib/report-error-client.mjs:66`
 * - `src/lib/client-error-admission.mjs:14,29`
 * - `src/components/recipes/unit-preference.mjs`
 * - `src/components/recipes/recipe-made.mjs`
 * - `src/components/recipes/recipe-navigation.mjs`
 * - `src/components/recipes/recipe-print-session.mjs`
 */
export async function captureQuarantinedConsoleErrors<T>(
	fn: (errors: unknown[][]) => Promise<T> | T,
): Promise<{ result: T; errors: unknown[][] }> {
	const errors: unknown[][] = [];
	const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
		errors.push(args);
	});
	try {
		const result = await fn(errors);
		return { result, errors };
	} finally {
		spy.mockRestore();
	}
}

/**
 * QUARANTINE(phase-2): Mutates `globalThis.window` and `globalThis.document`
 * because `src/components/recipes/recipe-print-session.mjs` reads browser
 * globals directly instead of accepting injected `{ window, document }`.
 */
export async function withQuarantinedJsdomGlobals<T>(
	html: string,
	fn: (dom: JSDOM) => Promise<T> | T,
): Promise<T> {
	const dom = new JSDOM(html);
	const hadWindow = Object.hasOwn(globalThis, "window");
	const hadDocument = Object.hasOwn(globalThis, "document");
	const previousWindow = globalThis.window;
	const previousDocument = globalThis.document;
	Object.defineProperty(globalThis, "window", {
		value: dom.window,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(globalThis, "document", {
		value: dom.window.document,
		configurable: true,
		writable: true,
	});
	try {
		return await fn(dom);
	} finally {
		if (hadWindow) {
			Object.defineProperty(globalThis, "window", {
				value: previousWindow,
				configurable: true,
				writable: true,
			});
		} else {
			Reflect.deleteProperty(globalThis, "window");
		}
		if (hadDocument) {
			Object.defineProperty(globalThis, "document", {
				value: previousDocument,
				configurable: true,
				writable: true,
			});
		} else {
			Reflect.deleteProperty(globalThis, "document");
		}
		dom.window.close();
	}
}

/**
 * QUARANTINE(phase-2): Stubs `NODE_ENV=production` and global `fetch` so
 * `src/lib/client-error-admission.mjs`'s default `@vercel/firewall` integration
 * can be exercised without a real Vercel Firewall endpoint.
 */
export async function withQuarantinedFirewallFetch<T>(
	fetcher: (
		url: string | URL | Request,
		init?: RequestInit,
	) => Promise<Response> | Response,
	fn: () => Promise<T> | T,
): Promise<T> {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubGlobal("fetch", fetcher);
	try {
		return await fn();
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	}
}

/**
 * QUARANTINE(phase-2): Uses Vitest fake timers because
 * `src/lib/client-error-sink.mjs:59-72` hardcodes `setTimeout`/`clearTimeout`
 * instead of accepting injectable timer primitives.
 */
export async function withQuarantinedFakeTimers<T>(
	fn: () => Promise<T> | T,
): Promise<T> {
	vi.useFakeTimers();
	try {
		return await fn();
	} finally {
		vi.useRealTimers();
	}
}

/**
 * QUARANTINE(phase-2): Probes private AWS SDK client config fields because
 * `src/lib/client-error-sink.mjs:105-121` directly constructs
 * `new CloudWatchLogsClient(...)` without exporting pure
 * `productionClientOptions()`.
 */
export async function inspectQuarantinedAwsClientConfig(client: {
	config: {
		region: () => Promise<string>;
		maxAttempts: () => Promise<number>;
		credentials: () => Promise<unknown>;
		requestHandler: {
			configProvider: Promise<{
				connectionTimeout?: number;
				requestTimeout?: number;
			}>;
		};
	};
}): Promise<{
	region: string;
	maxAttempts: number;
	connectionTimeout: number | undefined;
	requestTimeout: number | undefined;
}> {
	const [region, maxAttempts, handlerConfig] = await Promise.all([
		client.config.region(),
		client.config.maxAttempts(),
		client.config.requestHandler.configProvider,
	]);
	return {
		region,
		maxAttempts,
		connectionTimeout: handlerConfig.connectionTimeout,
		requestTimeout: handlerConfig.requestTimeout,
	};
}

/**
 * QUARANTINE(phase-2): Synthesizes a 40-hex release SHA per test case because
 * `src/components/recipes/recipe-pack.mjs:3` and
 * `src/components/recipes/recipe-browse-library.mjs:6` hold unresettable
 * module-level singleton `Map` caches keyed by `releaseId`.
 */
let nextQuarantinedShaCounter = 1;
export function nextQuarantinedReleaseSha(): string {
	const hex = nextQuarantinedShaCounter.toString(16).padStart(40, "0");
	nextQuarantinedShaCounter += 1;
	return hex;
}

/**
 * QUARANTINE(phase-2): Hand-rolled Astro `LoaderContext` double because
 * `src/lib/blog/post-loader.ts:28-53` couples frontmatter validation directly
 * to Astro's `glob()` loader instead of exposing a pure `loadPostFile()` seam.
 */
export function createQuarantinedAstroLoaderContext(
	baseDir: string,
	parseDataImpl: (entry: {
		id: string;
		data: Record<string, unknown>;
		filePath?: string;
	}) => Promise<Record<string, unknown>>,
) {
	const entries = new Map<
		string,
		{ id: string; data: Record<string, unknown>; body?: string }
	>();
	return {
		entries,
		context: {
			collection: "blog",
			store: {
				get: (id: string) => entries.get(id),
				entries: () => [...entries.entries()],
				set: (entry: {
					id: string;
					data: Record<string, unknown>;
					body?: string;
				}) => {
					entries.set(entry.id, entry);
					return true;
				},
				values: () => [...entries.values()],
				keys: () => [...entries.keys()],
				delete: (id: string) => {
					entries.delete(id);
				},
				clear: () => {
					entries.clear();
				},
				has: (id: string) => entries.has(id),
			},
			meta: new Map<string, string>(),
			logger: {
				info: () => undefined,
				warn: () => undefined,
				error: () => undefined,
				debug: () => undefined,
				fork: () => ({
					info: () => undefined,
					warn: () => undefined,
					error: () => undefined,
					debug: () => undefined,
				}),
			},
			config: {
				root: pathToFileURL(`${baseDir}/`),
				srcDir: new URL("src/", pathToFileURL(`${baseDir}/`)),
			},
			parseData: parseDataImpl,
			generateDigest: (data: unknown) => JSON.stringify(data),
			entryTypes: new Map([
				[
					".md",
					{
						extensions: [".md"],
						getEntryInfo: ({ contents }: { contents: string }) => ({
							data: {},
							body: contents,
							rawData: "",
						}),
					},
				],
			]),
		},
	};
}

/*
 * Additional browser/tooling quarantines that cannot be expressed as a single
 * helper function and MUST be resolved and eliminated in Phase 2 (/gauntlet-loop):
 * - build/recipes/service-worker.js: implicit build-prepended globals + 742-line
 *   I/O-tangled worker forcing direct caches/registration.update/recipes-pwa-fixture
 *   HTML-mutation hacks
 * - src/components/recipes/recipe-pwa-client.mjs: module-level auto-boot + private
 *   state + hidden .recipe-pwa container forcing page.clock.fastForward(60_000) and
 *   synthetic focus events
 * - src/components/recipes/RecipeLibrary.svelte: 616-line god component flipping
 *   data-hydrated before async refreshSaved() completes, forcing
 *   ServiceWorker.prototype.postMessage proxying and #meal-results data-match-count
 * - api/recipe-browse.mjs: unseeded randomBytes(8) shuffle, process-global libraries
 *   Map cache, process.env.MAINTENANCE_MODE read, and process.cwd() defaults
 * - monitoring/production-smoke.mjs: hardcoded artifactsDir + built-site smoke
 *   omitting serviceWorker/verifyRecipeWorker second context
 * - src/components/recipes/tools/order-ingredients.mjs: top-level readFile/writeFile
 *   side effects on import with no argv[1] guard; audit-units.mjs,
 *   reconcile-nutrition.mjs, and build/markdown-build.mjs omit realpathSync on argv[1]
 * - src/components/recipes/FilterMultiSelect.svelte & NutritionHelp.svelte:
 *   bits-ui 2.19.5 FocusScope remount timing workarounds
 */
