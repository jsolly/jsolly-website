// Semgrep p/default over the repository root (`npm run check:semgrep`).
// Needs network: the CLI fetches p/default from semgrep.dev and fails closed when that
// host cannot be reached. A reviewed false positive carries an inline
// `nosemgrep: <rule-id> -- <reason>` comment on or above the line.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fieldsOf, isRecord } from "../src/lib/guards.ts";
import type { Logger } from "../src/lib/ports.ts";

/** The Semgrep CLI release run through uvx. The ruleset is not committed, so the pin is this release. */
const SEMGREP_VERSION = "1.183.0";
const TIMEOUT_MS = 10 * 60 * 1000;
const ALLOWED_SKIP = "semgrepignore_patterns_match";
const USAGE =
	"usage: check-semgrep.ts (it takes no arguments; it scans the repository root)";

/** The scan: uvx runs the pinned Semgrep over the working directory, as JSON with every skipped file listed. */
const SEMGREP_COMMAND = [
	"uvx",
	"--python",
	"3.12",
	`semgrep@${SEMGREP_VERSION}`,
	"scan",
	"--config",
	"p/default",
	"--metrics",
	"off",
	"--disable-version-check",
	"--verbose",
	"--json",
	".",
] as const;

/** How the scan process ended, as `spawnSync` reports it. */
export interface ScanRun {
	readonly status: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	/** Why the process could not run or finish, when it could not. */
	readonly error?: Error | undefined;
}

export interface SemgrepDeps {
	/** Runs `command` in the repository root and waits for it to end. */
	readonly run: (
		command: readonly [program: string, ...args: string[]],
	) => ScanRun;
	readonly log: Logger;
}

interface Finding {
	readonly rule: string;
	readonly path: string;
	readonly line: number;
	readonly message: string;
}

/** The scan itself did not complete cleanly, so its findings cannot be trusted. */
class ScanFailure extends Error {
	override readonly name = "ScanFailure";
}

function fail(message: string): never {
	throw new ScanFailure(message);
}

/** `value` as a list of unchecked items, or null when it is not a list. */
const listOf = (value: unknown): readonly unknown[] | null =>
	Array.isArray(value) ? value : null;

function parseOutput(run: ScanRun): unknown {
	try {
		return JSON.parse(run.stdout);
	} catch {
		return fail(
			`printed no JSON (exit ${run.status}): ${run.stderr.trim().slice(-2000)}`,
		);
	}
}

function parseFinding(item: unknown): Finding {
	const { check_id: rule, path, start, extra } = fieldsOf(item);
	if (!isRecord(item) || !isRecord(start) || !isRecord(extra))
		fail("returned a malformed result");
	const { line } = start;
	const { message } = extra;
	if (
		typeof rule !== "string" ||
		typeof path !== "string" ||
		typeof line !== "number"
	) {
		fail("returned a result without rule, path and line");
	}
	return {
		rule,
		path,
		line,
		message: typeof message === "string" ? message : "",
	};
}

/** The findings of a scan that completed; throws a ScanFailure when it did not. */
function scanFindings(run: ScanRun): readonly Finding[] {
	if (run.error) {
		const timedOut = "code" in run.error && run.error.code === "ETIMEDOUT";
		fail(
			timedOut
				? `did not finish within ${TIMEOUT_MS / 1000} seconds`
				: `cannot run uvx (is uv installed?): ${run.error.message}`,
		);
	}
	if (run.signal !== null) fail(`was terminated by ${run.signal}`);
	if (run.status !== 0 && run.status !== 1) {
		fail(`exited ${run.status}: ${run.stderr.trim().slice(-2000)}`);
	}
	const {
		results: resultList,
		errors: errorList,
		paths,
	} = fieldsOf(parseOutput(run));
	const results = listOf(resultList);
	const errors = listOf(errorList);
	if (results === null || errors === null) {
		return fail("produced no results/errors lists");
	}
	if (errors.length > 0) {
		const { message } = fieldsOf(errors[0]);
		const detail = typeof message === "string" ? message : "";
		fail(`reported ${errors.length} scan error(s): ${detail}`);
	}
	const { scanned, skipped } = fieldsOf(paths);
	if (!listOf(scanned)?.length) fail("scanned no files");
	const skippedFiles = listOf(skipped);
	if (skippedFiles === null)
		return fail("output lists no skipped files (it needs --verbose)");
	const holes = skippedFiles
		.map((entry) => {
			if (!isRecord(entry)) return String(entry);
			const { path, reason } = entry;
			return `${String(path)} (${String(reason)})`;
		})
		.filter((entry) => !entry.endsWith(`(${ALLOWED_SKIP})`));
	if (holes.length > 0) {
		fail(
			`skipped ${holes.length} file(s) it did not scan: ${holes.slice(0, 5).join(", ")}`,
		);
	}
	return results.map(parseFinding);
}

/**
 * Scans the repository: 0 with no findings, 1 when Semgrep found something or
 * the scan did not complete cleanly, 2 for a usage error.
 */
export function main(
	argv: readonly string[],
	{ run, log }: SemgrepDeps,
): 0 | 1 | 2 {
	if (argv.length > 0) {
		log.error(USAGE);
		return 2;
	}
	let findings: readonly Finding[];
	try {
		findings = scanFindings(run(SEMGREP_COMMAND));
	} catch (error) {
		if (!(error instanceof ScanFailure)) throw error;
		log.error(`semgrep: ${error.message}`);
		return 1;
	}
	if (findings.length > 0) {
		for (const finding of findings) {
			log.error(
				`semgrep: ${finding.path}:${finding.line} ${finding.rule}\n    ${finding.message}`,
			);
		}
		log.error(
			"semgrep: fix the finding, or mark a reviewed false positive with an inline `nosemgrep: <rule-id> -- <reason>` comment",
		);
		return 1;
	}
	log.info(`semgrep ${SEMGREP_VERSION} p/default: no findings`);
	return 0;
}

if (import.meta.main) {
	const repoRoot = fileURLToPath(new URL("..", import.meta.url));
	process.exitCode = main(process.argv.slice(2), {
		run: ([program, ...args]) =>
			spawnSync(program, args, {
				cwd: repoRoot,
				encoding: "utf8",
				maxBuffer: 256 * 1024 * 1024,
				timeout: TIMEOUT_MS,
				env: {
					...process.env,
					SEMGREP_SEND_METRICS: "off",
					SEMGREP_ENABLE_VERSION_CHECK: "0",
				},
			}),
		log: console,
	});
}
