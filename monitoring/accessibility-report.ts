// Report a full axe audit to shared-infra's scheduled-checks log group through
// the shared writer (monitoring/scheduled-check-report.ts). Every run writes one
// heartbeat; violations are one error line per page, width and rule (at most
// MAX_VIOLATIONS, then one truncation line); a run without complete, readable
// results writes `check-failed` with a fixed message. It exits 1 whenever it
// reported an error line, and fails when the AWS CLI fails or CloudWatch
// rejects an event.
import { readFileSync } from "node:fs";
import { isRecord } from "../src/lib/guards.ts";
import { WIDTHS, type Width } from "./constants.ts";
import {
	commonFields,
	type JobResult,
	parseJobResult,
	requireVariable,
	runFromEnv,
	type ScheduledEvent,
	sendEvents,
} from "./scheduled-check-report.ts";

const CHECK = "a11y";
const MAX_VIOLATIONS = 50;
const ARTIFACT_ID = /^[1-9]\d*$/u;

/** The parts of one axe violation a report carries: never its nodes, whose markup stays in the artifact. */
interface Violation {
	readonly id: string;
	readonly impact: string;
	readonly help: string;
}

/** One audited page at one width. */
interface PageResult {
	readonly path: string;
	readonly width: Width;
	readonly violations: readonly Violation[];
}

/** What one run reports: its results, and the check-failed message when they are incomplete. */
interface AuditOutcome {
	readonly results: readonly PageResult[];
	readonly failure: string | null;
}

interface Audit {
	readonly expected: number;
	readonly error: string | null;
	readonly results: readonly PageResult[];
}

function parseViolation(value: unknown): Violation | null {
	if (!isRecord(value)) return null;
	const { id, impact, help } = value;
	return typeof id === "string" &&
		typeof impact === "string" &&
		typeof help === "string"
		? { id, impact, help }
		: null;
}

function parsePageResult(value: unknown): PageResult | null {
	if (!isRecord(value)) return null;
	const { path, width: rawWidth, violations: rawViolations } = value;
	const width = WIDTHS.find((known) => known === rawWidth);
	if (
		typeof path !== "string" ||
		width === undefined ||
		!Array.isArray(rawViolations)
	)
		return null;
	const violations = rawViolations.map(parseViolation);
	return violations.every((violation) => violation !== null)
		? { path, width, violations }
		: null;
}

// The results file check-accessibility.ts writes, or null when it is malformed.
function parseAudit(text: string): Audit | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	const { expected, error, results: rawResults } = value;
	if (
		!Number.isSafeInteger(expected) ||
		typeof expected !== "number" ||
		expected < 0 ||
		(error !== null && typeof error !== "string") ||
		!Array.isArray(rawResults)
	)
		return null;
	const results = rawResults.map(parsePageResult);
	return results.every((result) => result !== null)
		? { expected, error, results }
		: null;
}

// The check-failed message for readable results, or null when they are complete.
function auditFailure(
	{ error, expected, results }: Audit,
	jobResult: JobResult,
) {
	if (error !== null)
		return "The audit stopped before completing; see the run's accessibility-results artifact.";
	if (results.length !== expected)
		return `Incomplete accessibility audit: ${results.length}/${expected} page-viewports.`;
	if (
		jobResult !== "success" &&
		!results.some(({ violations }) => violations.length)
	)
		return `The audit job ended ${jobResult} after a clean audit.`;
	return null;
}

/**
 * What one run reports, from what the audit job handed over: the
 * accessibility-results.json text (null when none arrived), that job's result
 * and the ID of the artifact it published (empty when it published none).
 * `failure` comes from this fixed vocabulary only: the audit's own error text
 * (stack traces, URLs, browser output) stays in the run's artifact.
 */
function auditOutcome(
	text: string | null,
	jobResult: JobResult,
	artifactId: string,
): AuditOutcome {
	if (text === null)
		return {
			results: [],
			failure: artifactId
				? `The audit job ended ${jobResult} and published its accessibility results, but they did not reach the reporter (artifact handoff failed).`
				: `The audit job ended ${jobResult} without accessibility results (setup, build or audit start failed).`,
		};
	const audit = parseAudit(text);
	if (audit === null)
		return {
			results: [],
			failure:
				"The audit wrote unreadable accessibility results; see the run's accessibility-results artifact.",
		};
	return { results: audit.results, failure: auditFailure(audit, jobResult) };
}

/** The log events for one run. The heartbeat is always last, whatever the outcome. */
function reportEvents(
	common: ReturnType<typeof commonFields>,
	{ results, failure }: AuditOutcome,
	withSynthetic: boolean,
): ScheduledEvent[] {
	const violations: ScheduledEvent[] = results.flatMap(
		({ path, width, violations: found }) =>
			found.map(({ id, impact, help }) => ({
				level: "error",
				event: "a11y-violation",
				...common,
				page: path,
				width,
				rule: id,
				impact,
				help,
			})),
	);
	if (withSynthetic)
		violations.push({
			level: "error",
			event: "a11y-violation",
			...common,
			page: "/synthetic-alert-test/",
			width: 1280,
			rule: "synthetic-alert-test",
			impact: "minor",
			help: "Synthetic violation requested by workflow_dispatch to test alert delivery; not a real finding.",
		});
	const events = violations.slice(0, MAX_VIOLATIONS);
	if (violations.length > MAX_VIOLATIONS)
		events.push({
			level: "error",
			event: "violations-truncated",
			...common,
			omitted: violations.length - MAX_VIOLATIONS,
		});
	if (failure !== null)
		events.push({
			level: "error",
			event: "check-failed",
			...common,
			message: failure,
		});
	events.push({
		level: "info",
		event: "heartbeat",
		...common,
		outcome: events.length ? "fail" : "pass",
		violations: violations.length,
	});
	return events;
}

function artifactIdFromEnv(): string {
	const { A11Y_ARTIFACT_ID: id = "" } = process.env;
	if (id !== "" && !ARTIFACT_ID.test(id))
		throw new Error(
			`A11Y_ARTIFACT_ID must be empty or an artifact ID, got ${JSON.stringify(id)}`,
		);
	return id;
}

function syntheticFromEnv(): boolean {
	const value = requireVariable("A11Y_SYNTHETIC");
	if (value !== "true" && value !== "false")
		throw new Error(
			`A11Y_SYNTHETIC must be true or false, got ${JSON.stringify(value)}`,
		);
	return value === "true";
}

/** The results file's text, or null when the file does not exist. */
function readIfPresent(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return null;
		throw error;
	}
}

const USAGE =
	"usage: node monitoring/accessibility-report.ts (it takes no arguments; it reads its run from the environment)";

// Reports one audit run; exits 1 when it reported an error line, which fails the run.
if (process.argv.length > 2) throw new Error(USAGE);
const run = runFromEnv();
const rawJobResult = requireVariable("AUDIT_JOB_RESULT");
const resultsPath = requireVariable("A11Y_RESULTS");
const publishedArtifact = artifactIdFromEnv();
const synthetic = syntheticFromEnv();
const resultsText = readIfPresent(resultsPath);
const events = reportEvents(
	commonFields(run, CHECK),
	auditOutcome(
		resultsText,
		parseJobResult(rawJobResult, "audit"),
		publishedArtifact,
	),
	synthetic,
);
process.exitCode = sendEvents({ run, check: CHECK, events }) ? 1 : 0;
