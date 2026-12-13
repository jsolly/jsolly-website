// Explicit Phase 1 quarantine ledger and temporary test workarounds.
//
// Every helper exported here exists ONLY because the underlying production
// module lacks a native external seam (injectable clock, env, logger, fs,
// HTTP/AWS transport, DOM/storage, or cache). Phase 2 (/gauntlet-loop) must
// refactor the supporting code to expose clean Sans-I/O seams, rewrite the
// callers to use those native seams, and delete this file completely.
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import type { TestContext } from "vitest";
import { vi } from "vitest";

const QUARANTINED_ENV_KEYS = [
	"MAINTENANCE_MODE",
	"VERCEL_GIT_COMMIT_SHA",
	"GITHUB_SHA",
	"NODE_ENV",
] as const;

export type QuarantinedEnvVar = (typeof QUARANTINED_ENV_KEYS)[number];

/**
 * QUARANTINE(phase-2): Mutates `process.env` because production modules read
 * global `process.env` directly:
 * - `src/lib/agent-response.ts:28` (`MAINTENANCE_MODE`)
 * - `api/recipe-browse.mjs:77` (`MAINTENANCE_MODE`)
 * - `src/lib/build-release.ts:6-9` (`VERCEL_GIT_COMMIT_SHA`, `GITHUB_SHA`)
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
 * `src/components/recipes/recipe-pack.mjs:3`,
 * `src/components/recipes/recipe-browse-library.ts` (`libraries`) and
 * `src/components/recipes/recipe-browse-search.ts` (`searches`) hold unresettable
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

const SCHEDULED_CHECK_LOG_GROUP = [
	"--log-group-name",
	"/shared-infra/scheduled-checks",
];

export interface FakeAwsCliCall {
	args: string[];
	pager: string | undefined;
	events: { timestamp: number; message: string }[] | null;
}

export const fakeAwsCallShape = (calls: FakeAwsCliCall[]) => ({
	commands: calls.map(({ args }) => args.slice(0, 6)),
	createTail: calls[0]?.args.slice(6),
	pager: calls[1]?.pager,
	oneTimestamp: calls[1]?.events?.every(
		({ timestamp }) => timestamp === calls[1]?.events?.[0]?.timestamp,
	),
});

export const fakeAwsSentTo = (stream: string) => ({
	commands: [
		[
			"logs",
			"create-log-stream",
			...SCHEDULED_CHECK_LOG_GROUP,
			"--log-stream-name",
			stream,
		],
		[
			"logs",
			"put-log-events",
			...SCHEDULED_CHECK_LOG_GROUP,
			"--log-stream-name",
			stream,
		],
	],
	createTail: ["--region", "us-east-1", "--output", "json"],
	pager: "",
	oneTimestamp: true,
});

function parseFakeAwsCall(line: string): FakeAwsCliCall {
	const parsed: unknown = JSON.parse(line);
	if (typeof parsed !== "object" || parsed === null || !("args" in parsed)) {
		throw new Error(`Invalid fake AWS call log line: ${line}`);
	}
	const record = parsed;
	const args =
		"args" in record &&
		Array.isArray(record.args) &&
		record.args.every((item): item is string => typeof item === "string")
			? record.args
			: [];
	const pager =
		"pager" in record && typeof record.pager === "string"
			? record.pager
			: undefined;
	const events =
		"events" in record && Array.isArray(record.events)
			? record.events.flatMap((item) => {
					if (
						typeof item === "object" &&
						item !== null &&
						"timestamp" in item &&
						typeof item.timestamp === "number" &&
						"message" in item &&
						typeof item.message === "string"
					) {
						return [{ timestamp: item.timestamp, message: item.message }];
					}
					return [];
				})
			: null;
	return { args, pager, events };
}

export const fakeAwsEventsOf = (calls: FakeAwsCliCall[]): unknown[] =>
	(calls[1]?.events ?? []).map(({ message }) => JSON.parse(message));

/**
 * QUARANTINE(phase-2): PATH-hijacking fake `aws` binary + subprocess runner
 * because `monitoring/scheduled-check-report.mjs` hardcodes
 * `spawnSync("aws", ...)`, `Date.now()`, `mkdtempSync`, and `console.log`
 * with no injectable runner/clock seam.
 */
export function createQuarantinedFakeAwsCli(t: TestContext, check: string) {
	const root = mkdtempSync(join(tmpdir(), `${check}-report-test-`));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "bin"));
	const calls = join(root, "calls.jsonl");
	writeFileSync(
		join(root, "bin", "aws"),
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = args.find((arg) => arg.startsWith("file://"));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({
  args, pager: process.env.AWS_PAGER,
  events: file ? JSON.parse(fs.readFileSync(file.slice(7), "utf8")) : null,
}) + "\\n");
const mode = process.env.AWS_STUB_MODE;
if (args[1] === "create-log-stream" && mode === "create-fails") process.exit(255);
if (args[1] === "put-log-events")
  console.log(mode === "rejected" ? '{"rejectedLogEventsInfo":{"tooOldLogEventEndIndex":0}}' : "{}");
`,
	);
	chmodSync(join(root, "bin", "aws"), 0o755);
	const file = (name: string, text: string) => {
		writeFileSync(join(root, name), text);
		return join(root, name);
	};
	const run = (script: string, env: Record<string, string>, mode = "") => {
		rmSync(calls, { force: true });
		const { PATH = "" } = process.env;
		const child = spawnSync(process.execPath, [script], {
			encoding: "utf8",
			env: {
				PATH: `${join(root, "bin")}:${PATH}`,
				TMPDIR: root,
				AWS_STUB_MODE: mode,
				...env,
			},
		});
		return {
			status: child.status,
			stdout: child.stdout,
			stderr: child.stderr,
			calls: existsSync(calls)
				? readFileSync(calls, "utf8").trim().split("\n").map(parseFakeAwsCall)
				: [],
			leftovers: readdirSync(root).filter((name) =>
				name.startsWith(`${check}-report-`),
			),
		};
	};
	return { root, file, run };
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
 * - middleware.ts: eager module-load import of gitignored route-manifest.js and
 *   process.env.VERCEL_ENV read blocking direct createMiddleware() unit testing
 * - monitoring/production-smoke.mjs: hardcoded artifactsDir + built-site smoke
 *   omitting serviceWorker/verifyRecipeWorker second context
 * - src/components/recipes/tools/order-ingredients.mjs: top-level readFile/writeFile
 *   side effects on import with no argv[1] guard; audit-units.mjs,
 *   reconcile-nutrition.mjs, and build/markdown-build.mjs omit realpathSync on argv[1]
 * - src/components/recipes/FilterMultiSelect.svelte & NutritionHelp.svelte:
 *   bits-ui 2.19.5 FocusScope remount timing workarounds
 */
