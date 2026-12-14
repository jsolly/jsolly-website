// Verifies the live legacy blogthedata hosts against
// legacy/blogthedata/url-map.json and url-union.json: redirects, HTTP->HTTPS
// upgrades, served files, 404s, destinations and security.txt expiry. It
// imports the repository's own modules, so run `npm ci` first; it needs no
// build.
//
// Modes:
//   --production [--sample]   Check meta.hosts over https and http, and the destinations on jsolly.com.
//   --base-url <url>          Check every url-map row on one https (or loopback http) deployment.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	ContractError,
	JSOLLY_ORIGIN,
	LEGACY_PROJECT,
	parseUrlMap,
	parseUrlUnion,
} from "../build/blogthedata-redirects.ts";
import { nodeClock, nodeDeadline } from "../src/lib/node-ports.ts";
import type { Clock, Logger } from "../src/lib/ports.ts";
import {
	fullPlan,
	GROUP,
	type Plan,
	type ReadFile,
	samplePlan,
} from "./cutover/plan.ts";
import { type CutoverRequest, cutoverFetch } from "./cutover/transport.ts";
import {
	type CheckResult,
	type Target,
	verifyCutover,
} from "./cutover/verify.ts";

const REQUEST_TIMEOUT_MS = 30_000;
// The longest body a check reads: every served file is a few KiB at most.
const MAX_BODY_BYTES = 1 << 20;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const USAGE = `usage: node monitoring/verify-blogthedata-cutover.ts
  --production [--sample]
  --base-url <url>`;

/** What the verifier reaches: the network, the clock, the repository's files and its report. */
export interface CutoverDeps {
	readonly request: CutoverRequest;
	readonly clock: Clock;
	readonly readFile: ReadFile;
	readonly log: Logger;
}

type Mode =
	| { readonly kind: "production"; readonly sample: boolean }
	| { readonly kind: "base-url"; readonly origin: string };

class UsageError extends Error {
	override readonly name = "UsageError";
}

function baseOrigin(text: string): string {
	if (!URL.canParse(text)) {
		throw new UsageError(`--base-url ${text} must start with https://`);
	}
	const url = new URL(text);
	const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
	if (url.protocol !== "https:" && !loopback) {
		throw new UsageError(`--base-url ${text} must start with https://`);
	}
	if (
		url.pathname !== "/" ||
		url.search !== "" ||
		url.hash !== "" ||
		url.username !== "" ||
		url.password !== ""
	) {
		throw new UsageError(`--base-url ${text} must be an origin, with no path`);
	}
	return url.origin;
}

function flags(argv: readonly string[]) {
	try {
		return parseArgs({
			args: [...argv],
			options: {
				production: { type: "boolean", default: false },
				sample: { type: "boolean", default: false },
				"base-url": { type: "string" },
			},
			strict: true,
			allowPositionals: false,
		}).values;
	} catch (error) {
		// parseArgs reports a bad command line with an ERR_PARSE_ARGS_* code.
		if (
			error instanceof TypeError &&
			"code" in error &&
			typeof error.code === "string" &&
			error.code.startsWith("ERR_PARSE_ARGS_")
		) {
			throw new UsageError(error.message, { cause: error });
		}
		throw error;
	}
}

function parseMode(argv: readonly string[]): Mode {
	const { production, sample, "base-url": baseUrl } = flags(argv);
	if (production === (baseUrl !== undefined)) {
		throw new UsageError("pass exactly one of --production and --base-url");
	}
	if (baseUrl === undefined) {
		return { kind: "production", sample };
	}
	if (sample) {
		throw new UsageError("--sample runs with --production only");
	}
	return { kind: "base-url", origin: baseOrigin(baseUrl) };
}

function legacyJson(readFile: ReadFile, name: string): string {
	return new TextDecoder().decode(readFile(`${LEGACY_PROJECT}/${name}`));
}

// The mode's plan, the deployments it probes, and the line that names them.
function run(
	mode: Mode,
	readFile: ReadFile,
): {
	readonly summary: string;
	readonly plan: Plan;
	readonly targets: readonly Target[];
} {
	const map = parseUrlMap(legacyJson(readFile, "url-map.json"));
	const full = (): Plan =>
		fullPlan(
			map,
			parseUrlUnion(legacyJson(readFile, "url-union.json")),
			readFile,
		);
	const destinations = `destinations on ${JSOLLY_ORIGIN}`;
	if (mode.kind === "base-url") {
		return {
			summary: `url-map.json on ${mode.origin}; ${destinations}`,
			plan: full(),
			targets: [{ origin: mode.origin, upgradeOrigin: null }],
		};
	}
	const { hosts } = map.meta;
	return {
		summary: `${mode.sample ? "the url-map.json sample" : "url-map.json"} on ${hosts.join(", ")} (https and http); ${destinations}`,
		plan: mode.sample ? samplePlan(map, readFile) : full(),
		targets: hosts.map((host) => ({
			origin: `https://${host}`,
			upgradeOrigin: `http://${host}`,
		})),
	};
}

// Every failure, then each group's tally in report order, then the total.
function report(results: readonly CheckResult[], log: Logger): 0 | 1 {
	const failures = results.filter((result) => result.problem !== null);
	for (const { group, url, problem } of failures) {
		log.info(`✗ ${group} ${url}: ${problem}`);
	}
	for (const group of Object.values(GROUP)) {
		const inGroup = results.filter((result) => result.group === group);
		if (inGroup.length === 0) continue;
		const failed = inGroup.filter((result) => result.problem !== null).length;
		log.info(
			`${failed > 0 ? "✗" : "✓"} ${group}: ${inGroup.length - failed} of ${inGroup.length} passed`,
		);
	}
	log.info(
		failures.length > 0
			? `✗ ${failures.length} of ${results.length} checks failed.`
			: `✓ all ${results.length} checks passed.`,
	);
	return failures.length > 0 ? 1 : 0;
}

/**
 * Runs the checks `argv` asks for: 0 when all pass, 1 when any fails or a
 * committed data file breaks its contract, 2 for a usage error. Anything else
 * that goes wrong is a bug and rejects.
 */
export async function main(
	argv: readonly string[],
	{ request, clock, readFile, log }: CutoverDeps,
): Promise<0 | 1 | 2> {
	try {
		const { summary, plan, targets } = run(parseMode(argv), readFile);
		log.info(`Checking ${summary}.`);
		const results = await verifyCutover({
			plan,
			targets,
			destinationOrigin: JSOLLY_ORIGIN,
			request,
			startedAt: clock.now(),
			onRetry: ({ url, code }) => log.error(`⚠ retrying ${url} after ${code}`),
		});
		return report(results, log);
	} catch (error) {
		if (error instanceof UsageError) {
			log.error(`✗ ${error.message}\n${USAGE}`);
			return 2;
		}
		if (error instanceof ContractError) {
			log.error(`✗ ${error.message}`);
			return 1;
		}
		throw error;
	}
}

if (import.meta.main) {
	const root = fileURLToPath(new URL("..", import.meta.url));
	process.exit(
		await main(process.argv.slice(2), {
			request: cutoverFetch({
				fetch,
				deadline: () => nodeDeadline(REQUEST_TIMEOUT_MS),
				maxBodyBytes: MAX_BODY_BYTES,
			}),
			clock: nodeClock,
			// Only committed paths reach readFile: the two data files, jsolly.com's
			// security.txt, and the served rows' files, which url-map.json's
			// contract keeps under legacy/blogthedata/public.
			readFile: (path) => readFileSync(join(root, path)),
			log: console,
		}),
	);
}
