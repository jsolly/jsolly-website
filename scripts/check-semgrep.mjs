#!/usr/bin/env node
// Semgrep p/default over the repository root (`npm run check:semgrep`).
// Needs network: the CLI fetches p/default from semgrep.dev and fails closed when that
// host cannot be reached. A reviewed false positive carries an inline
// `nosemgrep: <rule-id> -- <reason>` comment on or above the line.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The Semgrep CLI release run through uvx. The ruleset is not committed, so the pin is this release. */
const SEMGREP_VERSION = "1.183.0";
const TIMEOUT_MS = 10 * 60 * 1000;
const ALLOWED_SKIP = "semgrepignore_patterns_match";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

if (process.argv.length > 2) {
	console.error(
		"usage: check-semgrep.mjs (it takes no arguments; it scans the repository root)",
	);
	process.exit(2);
}

function fail(message) {
	console.error(`semgrep: ${message}`);
	process.exit(1);
}

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const result = spawnSync(
	"uvx",
	[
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
	],
	{
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		timeout: TIMEOUT_MS,
		env: {
			...process.env,
			SEMGREP_SEND_METRICS: "off",
			SEMGREP_ENABLE_VERSION_CHECK: "0",
		},
	},
);

if (result.error) {
	const timedOut = "code" in result.error && result.error.code === "ETIMEDOUT";
	fail(
		timedOut
			? `did not finish within ${TIMEOUT_MS / 1000} seconds`
			: `cannot run uvx (is uv installed?): ${result.error.message}`,
	);
}
if (result.signal !== null) fail(`was terminated by ${result.signal}`);
if (result.status !== 0 && result.status !== 1) {
	fail(`exited ${result.status}: ${result.stderr.trim().slice(-2000)}`);
}

let output;
try {
	output = JSON.parse(result.stdout);
} catch {
	fail(
		`printed no JSON (exit ${result.status}): ${result.stderr.trim().slice(-2000)}`,
	);
}
if (
	!isRecord(output) ||
	!Array.isArray(output.results) ||
	!Array.isArray(output.errors)
) {
	fail("produced no results/errors lists");
}
if (output.errors.length > 0) {
	const first = output.errors[0];
	const detail =
		isRecord(first) && typeof first.message === "string" ? first.message : "";
	fail(`reported ${output.errors.length} scan error(s): ${detail}`);
}
const paths = output.paths;
const scanned =
	isRecord(paths) && Array.isArray(paths.scanned) ? paths.scanned.length : 0;
if (scanned === 0) fail("scanned no files");
const skipped = isRecord(paths) ? paths.skipped : undefined;
if (!Array.isArray(skipped))
	fail("output lists no skipped files (it needs --verbose)");
const holes = skipped
	.map((entry) =>
		isRecord(entry)
			? `${String(entry.path)} (${String(entry.reason)})`
			: String(entry),
	)
	.filter((entry) => !entry.endsWith(`(${ALLOWED_SKIP})`));
if (holes.length > 0) {
	fail(
		`skipped ${holes.length} file(s) it did not scan: ${holes.slice(0, 5).join(", ")}`,
	);
}

const findings = output.results.map((item) => {
	if (!isRecord(item) || !isRecord(item.start) || !isRecord(item.extra))
		fail("returned a malformed result");
	const rule = item.check_id;
	const path = item.path;
	const line = item.start.line;
	const message = item.extra.message;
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
});
if (findings.length > 0) {
	for (const finding of findings) {
		console.error(
			`semgrep: ${finding.path}:${finding.line} ${finding.rule}\n    ${finding.message}`,
		);
	}
	console.error(
		"semgrep: fix the finding, or mark a reviewed false positive with an inline `nosemgrep: <rule-id> -- <reason>` comment",
	);
	process.exit(1);
}
console.log(`semgrep ${SEMGREP_VERSION} p/default: no findings`);
