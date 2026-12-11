import { defineConfig } from "vitest/config";

const suites = {
	unit: ["src/**/*.test.ts", "src/**/*.test.mjs", "tests/unit/*.test.{ts,mjs}"],
	built: ["tests/built/*.test.{ts,mjs}"],
	csp: ["tests/built-csp.test.mjs"],
	production: ["tests/production-acceptance.test.mjs"],
};

const suite = process.env.TEST_SUITE ?? "unit";
if (!Object.hasOwn(suites, suite)) {
	throw new Error(
		`Unknown TEST_SUITE "${suite}"; expected one of ${Object.keys(suites).join(", ")}.`,
	);
}

export default defineConfig({
	test: {
		env: { ASTRO_TELEMETRY_DISABLED: "1" },
		include: suites[suite],
		pool: "forks",
		maxWorkers: suite === "built" ? 4 : suite === "unit" ? 2 : undefined,
		sequence: { hooks: "list" },
		restoreMocks: true,
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});
