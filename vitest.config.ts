import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import type { Env } from "./src/lib/ports.ts";

interface SuiteConfig {
	readonly include: string[];
	readonly exclude: string[];
	/** The most files the suite runs at once on a machine with CPUs to spare. */
	readonly maxWorkers: number;
}

const PRODUCTION_ACCEPTANCE = "tests/production-acceptance.test.ts";

/**
 * Each `TEST_SUITE` the scripts in package.json select: the browser scenarios
 * over the built site, and the live production acceptance. Every file runs
 * Chromium and some run Astro builds, so a worker beyond the machine's CPUs
 * only slows every file down: `selectSuite` caps each suite at the CPUs it
 * may use.
 */
const SUITES = {
	e2e: {
		include: ["tests/*.test.ts"],
		exclude: [PRODUCTION_ACCEPTANCE],
		maxWorkers: 4,
	},
	production: {
		include: [PRODUCTION_ACCEPTANCE],
		exclude: [],
		maxWorkers: 1,
	},
} satisfies Record<string, SuiteConfig>;

type Suite = keyof typeof SUITES;

const isSuite = (name: string): name is Suite => Object.hasOwn(SUITES, name);

function selectSuite(env: Env<"TEST_SUITE">, cpus: number): SuiteConfig {
	const name = env.TEST_SUITE ?? "e2e";
	if (!isSuite(name)) {
		throw new Error(
			`Unknown TEST_SUITE "${name}"; expected one of ${Object.keys(SUITES).join(", ")}.`,
		);
	}
	const suite = SUITES[name];
	return { ...suite, maxWorkers: Math.min(suite.maxWorkers, cpus) };
}

const { include, exclude, maxWorkers } = selectSuite(
	process.env,
	availableParallelism(),
);

export default defineConfig({
	test: {
		env: { ASTRO_TELEMETRY_DISABLED: "1" },
		include,
		exclude,
		pool: "forks",
		maxWorkers,
		sequence: { hooks: "list" },
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
