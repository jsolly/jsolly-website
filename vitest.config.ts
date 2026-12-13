import { defineConfig } from "vitest/config";
import type { Env } from "./src/lib/ports.ts";

interface SuiteConfig {
	readonly include: string[];
	readonly maxWorkers: number;
}

/** Each `TEST_SUITE` the scripts in package.json select. */
const SUITES = {
	unit: { include: ["tests/unit/*.test.{ts,mjs}"], maxWorkers: 2 },
	built: { include: ["tests/built/*.test.{ts,mjs}"], maxWorkers: 4 },
	csp: { include: ["tests/built-csp.test.mjs"], maxWorkers: 1 },
	production: {
		include: ["tests/production-acceptance.test.mjs"],
		maxWorkers: 1,
	},
} satisfies Record<string, SuiteConfig>;

type Suite = keyof typeof SUITES;

const isSuite = (name: string): name is Suite => Object.hasOwn(SUITES, name);

function selectSuite(env: Env<"TEST_SUITE">): SuiteConfig {
	const name = env.TEST_SUITE ?? "unit";
	if (!isSuite(name)) {
		throw new Error(
			`Unknown TEST_SUITE "${name}"; expected one of ${Object.keys(SUITES).join(", ")}.`,
		);
	}
	return SUITES[name];
}

const { include, maxWorkers } = selectSuite(process.env);

export default defineConfig({
	test: {
		env: { ASTRO_TELEMETRY_DISABLED: "1" },
		include,
		pool: "forks",
		maxWorkers,
		sequence: { hooks: "list" },
		restoreMocks: true,
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
