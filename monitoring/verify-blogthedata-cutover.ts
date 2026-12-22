// Verifies the live legacy blogthedata hosts against
// legacy/blogthedata/url-map.json: redirects, HTTP->HTTPS upgrades, served
// files, 404s, destinations and security.txt expiry. It imports the
// repository's own modules, so run `npm ci` first; it needs no build.
//
// Modes:
//   --production [--sample]   Check meta.hosts over https and http, and the destinations on jsolly.com.
//   --base-url <url>          Check every url-map row on one deployment.
import { parseArgs } from "node:util";
import {
	ContractError,
	LEGACY_PROJECT,
	parseUrlMap,
} from "../build/blogthedata-redirects.ts";
import { SITE_ORIGIN } from "../src/content/constants.ts";
import {
	fullPlan,
	GROUP,
	type Plan,
	repoFile,
	samplePlan,
} from "./cutover/plan.ts";
import {
	type CheckResult,
	type Target,
	verifyCutover,
} from "./cutover/verify.ts";

const USAGE = `usage: node monitoring/verify-blogthedata-cutover.ts
  --production [--sample]
  --base-url <url>`;

type Mode =
	| { readonly kind: "production"; readonly sample: boolean }
	| { readonly kind: "base-url"; readonly origin: string };

function parseMode(): Mode {
	const {
		production,
		sample,
		"base-url": baseUrl,
	} = parseArgs({
		options: {
			production: { type: "boolean", default: false },
			sample: { type: "boolean", default: false },
			"base-url": { type: "string" },
		},
	}).values;
	if (production === (baseUrl !== undefined) || (sample && !production)) {
		throw new Error(USAGE);
	}
	return baseUrl === undefined
		? { kind: "production", sample }
		: { kind: "base-url", origin: new URL(baseUrl).origin };
}

// The mode's plan, the deployments it probes, and the line that names them.
function run(mode: Mode): {
	readonly summary: string;
	readonly plan: Plan;
	readonly targets: readonly Target[];
} {
	const map = parseUrlMap(
		new TextDecoder().decode(repoFile(`${LEGACY_PROJECT}/url-map.json`)),
	);
	const destinations = `destinations on ${SITE_ORIGIN}`;
	if (mode.kind === "base-url") {
		return {
			summary: `url-map.json on ${mode.origin}; ${destinations}`,
			plan: fullPlan(map),
			targets: [{ origin: mode.origin, upgradeOrigin: null }],
		};
	}
	const { hosts } = map.meta;
	return {
		summary: `${mode.sample ? "the url-map.json sample" : "url-map.json"} on ${hosts.join(", ")} (https and http); ${destinations}`,
		plan: mode.sample ? samplePlan(map) : fullPlan(map),
		targets: hosts.map((host) => ({
			origin: `https://${host}`,
			upgradeOrigin: `http://${host}`,
		})),
	};
}

// Every failure, then each group's tally in report order, then the total.
function report(results: readonly CheckResult[]): 0 | 1 {
	const failures = results.filter((result) => result.problem !== null);
	for (const { group, url, problem } of failures) {
		console.info(`✗ ${group} ${url}: ${problem}`);
	}
	for (const group of Object.values(GROUP)) {
		const inGroup = results.filter((result) => result.group === group);
		if (inGroup.length === 0) continue;
		const failed = inGroup.filter((result) => result.problem !== null).length;
		console.info(
			`${failed > 0 ? "✗" : "✓"} ${group}: ${inGroup.length - failed} of ${inGroup.length} passed`,
		);
	}
	console.info(
		failures.length > 0
			? `✗ ${failures.length} of ${results.length} checks failed.`
			: `✓ all ${results.length} checks passed.`,
	);
	return failures.length > 0 ? 1 : 0;
}

// Exits 0 when every check passes and 1 when any fails or url-map.json breaks
// its contract. Anything else that goes wrong rejects.
try {
	const { summary, plan, targets } = run(parseMode());
	console.info(`Checking ${summary}.`);
	process.exitCode = report(await verifyCutover(plan, targets));
} catch (error) {
	if (!(error instanceof ContractError)) throw error;
	console.error(`✗ ${error.message}`);
	process.exitCode = 1;
}
