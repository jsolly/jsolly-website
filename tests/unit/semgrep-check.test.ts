import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { main, type ScanRun } from "../../scripts/check-semgrep.ts";
import { recordingLog } from "../support/fake-ports.ts";

// What `npm run check:semgrep` must run: Semgrep 1.183.0 through uvx, with
// metrics and version checks off and every skipped file listed.
const PINNED_SCAN = [
	"uvx",
	"--python",
	"3.12",
	"semgrep@1.183.0",
	"scan",
	"--config",
	"p/default",
	"--metrics",
	"off",
	"--disable-version-check",
	"--verbose",
	"--json",
	".",
];

const IGNORED = {
	path: "dist/index.html",
	reason: "semgrepignore_patterns_match",
};

/** A scan that exited `status` printing `output` as JSON. */
function exited(output: unknown, status = 0): ScanRun {
	return {
		status,
		signal: null,
		stdout: JSON.stringify(output),
		stderr: "",
	};
}

/** A scan of two files that reported `results` and `errors`. */
const scanned = (
	results: readonly unknown[],
	errors: readonly unknown[] = [],
) => ({
	results,
	errors,
	paths: { scanned: ["src/a.ts", "src/b.ts"], skipped: [IGNORED] },
});

function check(argv: readonly string[], answer: ScanRun) {
	const commands: (readonly string[])[] = [];
	const { log, lines } = recordingLog();
	const code = main(argv, {
		run: (command) => {
			commands.push(command);
			return answer;
		},
		log,
	});
	return { code, commands, lines };
}

describe("Semgrep check", () => {
	it("runs the pinned scan once and passes when it completes with no findings", () => {
		assert.deepEqual(check([], exited(scanned([]))), {
			code: 0,
			commands: [PINNED_SCAN],
			lines: [["info", "semgrep 1.183.0 p/default: no findings"]],
		});
	});

	it("fails naming each finding's path, line and rule, then how to resolve it", () => {
		const finding = (path: string, line: number, rule: string) => ({
			check_id: rule,
			path,
			start: { line, col: 1 },
			extra: { message: `${rule} matched` },
		});
		const { code, lines } = check(
			[],
			exited(
				scanned([
					finding("src/a.ts", 3, "rule.one"),
					finding("src/b.ts", 9, "rule.two"),
				]),
				1,
			),
		);
		assert.equal(code, 1);
		assert.deepEqual(lines, [
			["error", "semgrep: src/a.ts:3 rule.one\n    rule.one matched"],
			["error", "semgrep: src/b.ts:9 rule.two\n    rule.two matched"],
			[
				"error",
				"semgrep: fix the finding, or mark a reviewed false positive with an inline `nosemgrep: <rule-id> -- <reason>` comment",
			],
		]);
	});

	it("fails closed, naming why, whenever the scan itself did not complete cleanly", () => {
		const timedOut = Object.assign(new Error("spawnSync uvx ETIMEDOUT"), {
			code: "ETIMEDOUT",
		});
		const cases: readonly (readonly [ScanRun, string])[] = [
			[
				{ ...exited({}), status: null, error: timedOut },
				"did not finish within 600 seconds",
			],
			[
				{
					...exited({}),
					status: null,
					error: new Error("spawnSync uvx ENOENT"),
				},
				"cannot run uvx (is uv installed?): spawnSync uvx ENOENT",
			],
			[
				{ ...exited({}), status: null, signal: "SIGKILL" },
				"was terminated by SIGKILL",
			],
			[
				{ ...exited({}), status: 2, stderr: "invalid config\n" },
				"exited 2: invalid config",
			],
			[
				{ ...exited({}), stdout: "not json", stderr: "network down\n" },
				"printed no JSON (exit 0): network down",
			],
			[exited({ results: [] }), "produced no results/errors lists"],
			[
				exited(scanned([], [{ message: "rule fetch failed" }])),
				"reported 1 scan error(s): rule fetch failed",
			],
			[
				exited({
					results: [],
					errors: [],
					paths: { scanned: [], skipped: [] },
				}),
				"scanned no files",
			],
			[
				exited({ results: [], errors: [], paths: { scanned: ["src/a.ts"] } }),
				"output lists no skipped files (it needs --verbose)",
			],
			[
				exited({
					results: [],
					errors: [],
					paths: {
						scanned: ["src/a.ts"],
						skipped: [
							IGNORED,
							{ path: "src/huge.ts", reason: "exceeded_size_limit" },
						],
					},
				}),
				"skipped 1 file(s) it did not scan: src/huge.ts (exceeded_size_limit)",
			],
			[exited(scanned(["not a result"]), 1), "returned a malformed result"],
			[
				exited(scanned([{ path: "src/a.ts", start: {}, extra: {} }]), 1),
				"returned a result without rule, path and line",
			],
		];
		for (const [run, problem] of cases) {
			const { code, lines } = check([], run);
			assert.equal(code, 1, problem);
			assert.deepEqual(lines, [["error", `semgrep: ${problem}`]]);
		}
	});

	it("refuses arguments without scanning", () => {
		assert.deepEqual(check(["src/"], exited(scanned([]))), {
			code: 2,
			commands: [],
			lines: [
				[
					"error",
					"usage: check-semgrep.ts (it takes no arguments; it scans the repository root)",
				],
			],
		});
	});
});
