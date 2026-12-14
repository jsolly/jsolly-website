// The writer every check shares for jsolly/shared-infra's scheduled-checks
// contract (docs/shared-infra.md): one JSON object per log event in
// /shared-infra/scheduled-checks, stream `<repo>/<check>/<run id>-<attempt>`.
// shared-infra alarms on `"level":"error"` lines and, per check, on a missing
// heartbeat. A reporting job runs a reporter with OIDC credentials from
// arn:aws:iam::730335616323:role/github-actions-scheduled-checks, through the
// runner's preinstalled AWS CLI, and installs no dependencies alongside the
// token: this module and the reporters import only Node builtins and
// dependency-free local modules.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeClock } from "../src/lib/node-ports.ts";
import type { Clock, Env, Logger } from "../src/lib/ports.ts";
import { isReleaseId } from "../src/lib/release-id.ts";

const LOG_GROUP = "/shared-infra/scheduled-checks";
// Named on every call, so a run never depends on an environment or profile default.
const AWS_REGION = "us-east-1";
const AWS_TIMEOUT_MS = 30_000;
const MAX_FIELD = 500;
// Control (Cc: C0, C1, DEL, CR, LF) and format (Cf: bidi overrides, zero-width)
// characters, and the Unicode line and paragraph separators.
const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu;
const HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;
const RUN_NUMBER = /^[1-9]\d*$/u;

/** How a GitHub Actions job ended, as `needs.<job>.result` reports it. */
export type JobResult = "success" | "failure" | "cancelled" | "skipped";

const JOB_RESULTS: readonly JobResult[] = [
	"success",
	"failure",
	"cancelled",
	"skipped",
];

/** One log event: every value is a number or one line of text. */
export type ScheduledEvent = Readonly<Record<string, string | number>>;

/** The workflow run a report belongs to. */
export interface RunIdentity {
	readonly serverUrl: string;
	readonly owner: string;
	readonly repo: string;
	readonly runId: string;
	readonly runAttempt: string;
	readonly sha: string;
}

/** The GitHub Actions variables that identify a run. */
export type RunVariable =
	| "GITHUB_SERVER_URL"
	| "GITHUB_REPOSITORY"
	| "GITHUB_RUN_ID"
	| "GITHUB_RUN_ATTEMPT"
	| "GITHUB_SHA";

export interface LogEvent {
	readonly timestamp: number;
	readonly message: string;
}

/** CloudWatch Logs' PutLogEvents answer: `rejectedLogEventsInfo` is present when it dropped events. */
interface PutLogEventsResult {
	readonly rejectedLogEventsInfo?: unknown;
}

/** The two CloudWatch Logs calls a report makes, both against the scheduled-checks group. */
export interface LogStreamWriter {
	createStream(stream: string): void;
	putEvents(stream: string, events: readonly LogEvent[]): PutLogEventsResult;
}

export interface CommandResult {
	readonly status: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly error?: Error;
}

/** Runs a command to completion, with `env` added to the inherited environment. */
export type CommandRunner = (
	command: "aws",
	args: readonly string[],
	env: Readonly<Record<string, string>>,
) => CommandResult;

/** What every reporter reaches outside itself. */
export interface ReportDeps {
	readonly writer: LogStreamWriter;
	readonly clock: Clock;
	readonly log: Logger;
}

/** Narrows a `needs.<job>.result` value; any other value is a workflow bug, never reported text. */
export function parseJobResult(value: string, job: string): JobResult {
	const result = JOB_RESULTS.find((known) => known === value);
	if (result === undefined)
		throw new Error(`Unknown ${job} job result: ${value}`);
	return result;
}

/** The named variable, which must be set and non-empty. */
export function requireVariable<Name extends string>(
	env: Env<Name>,
	name: Name,
): string {
	const value = env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function requireMatch(
	env: Env<RunVariable>,
	name: RunVariable,
	pattern: Pick<RegExp, "test">,
	shape: string,
): string {
	const value = requireVariable(env, name);
	if (!pattern.test(value))
		throw new Error(`${name} must be ${shape}, got ${JSON.stringify(value)}`);
	return value;
}

/** The run's identity from GitHub's environment; a missing or malformed value throws, naming its variable. */
export function runFromEnv(env: Env<RunVariable>): RunIdentity {
	const serverUrl = requireVariable(env, "GITHUB_SERVER_URL");
	if (!URL.canParse(serverUrl) || new URL(serverUrl).origin !== serverUrl)
		throw new Error(
			`GITHUB_SERVER_URL must be an origin, got ${JSON.stringify(serverUrl)}`,
		);
	const repository = requireVariable(env, "GITHUB_REPOSITORY");
	const [owner, repo, ...rest] = repository.split("/");
	if (!owner || !repo || rest.length)
		throw new Error(
			`GITHUB_REPOSITORY must be owner/repo, got ${JSON.stringify(repository)}`,
		);
	return {
		serverUrl,
		owner,
		repo,
		runId: requireMatch(env, "GITHUB_RUN_ID", RUN_NUMBER, "a run number"),
		runAttempt: requireMatch(
			env,
			"GITHUB_RUN_ATTEMPT",
			RUN_NUMBER,
			"an attempt number",
		),
		sha: requireMatch(
			env,
			"GITHUB_SHA",
			{ test: isReleaseId },
			"a full commit SHA",
		),
	};
}

// Every string the payload carries: one line, at most MAX_FIELD characters.
// The lines are quoted into alert email and retained, and GitHub's secret
// masking does not apply to them. Lone surrogates become U+FFFD, and the cut
// never splits a surrogate pair, so every value stays well-formed UTF-16 for
// downstream serializers.
function bounded(value: string): string {
	const text = value.toWellFormed().replace(UNSAFE, " ").trim();
	if (text.length <= MAX_FIELD) return text;
	const cut = text.slice(0, MAX_FIELD - 1);
	return `${HIGH_SURROGATE.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** The fields every event of one run carries; the heartbeat filter matches repo and check. */
export function commonFields(run: RunIdentity, check: string) {
	return {
		repo: run.repo,
		check,
		run_url: `${run.serverUrl}/${run.owner}/${run.repo}/actions/runs/${run.runId}/attempts/${run.runAttempt}`,
		sha: run.sha,
	};
}

/** Numbers pass through; every string becomes one bounded line. */
export function boundedEvents(
	events: readonly ScheduledEvent[],
): ScheduledEvent[] {
	return events.map((event) =>
		Object.fromEntries(
			Object.entries(event).map(([key, value]) => [
				key,
				typeof value === "number" ? value : bounded(value),
			]),
		),
	);
}

/**
 * Writes the run's events to its own stream, all with one timestamp, bounding
 * every value again so no caller can send raw text. Throws when a call fails or
 * CloudWatch rejects an event; returns how many error lines it wrote.
 */
export function sendEvents(
	{
		run,
		check,
		events: unbounded,
	}: {
		readonly run: RunIdentity;
		readonly check: string;
		readonly events: readonly ScheduledEvent[];
	},
	{ writer, clock, log }: ReportDeps,
): number {
	const events = boundedEvents(unbounded);
	const stream = `${run.repo}/${check}/${run.runId}-${run.runAttempt}`;
	const timestamp = clock.now();
	writer.createStream(stream);
	const { rejectedLogEventsInfo } = writer.putEvents(
		stream,
		events.map((event) => ({ timestamp, message: JSON.stringify(event) })),
	);
	if (rejectedLogEventsInfo !== undefined)
		throw new Error(
			`CloudWatch Logs rejected events: ${JSON.stringify(rejectedLogEventsInfo)}`,
		);
	const errors = events.filter(({ level }) => level === "error").length;
	log.info(
		`Reported ${events.length} events to ${LOG_GROUP}:${stream}; ${errors} error lines.`,
	);
	return errors;
}

/**
 * The scheduled-checks group through the AWS CLI. PutLogEvents reads its events
 * from a private temporary file, removed before the call returns.
 */
export function awsCliWriter(run: CommandRunner): LogStreamWriter {
	const aws = (args: readonly string[]): unknown => {
		const call = `aws ${args.slice(0, 2).join(" ")}`;
		const result = run(
			"aws",
			[...args, "--region", AWS_REGION, "--output", "json"],
			{ AWS_PAGER: "" },
		);
		if (result.error) throw result.error;
		if (result.status !== 0)
			throw new Error(`${call} exited ${result.status ?? result.signal}`);
		const output = result.stdout.trim();
		if (!output) return {};
		try {
			return JSON.parse(output);
		} catch (error) {
			throw new Error(`${call} printed invalid JSON`, { cause: error });
		}
	};
	const target = (stream: string) => [
		"--log-group-name",
		LOG_GROUP,
		"--log-stream-name",
		stream,
	];
	return {
		createStream(stream) {
			aws(["logs", "create-log-stream", ...target(stream)]);
		},
		putEvents(stream, events) {
			const dir = mkdtempSync(join(tmpdir(), "scheduled-check-"));
			try {
				const file = join(dir, "events.json");
				writeFileSync(file, JSON.stringify(events));
				const answer = aws([
					"logs",
					"put-log-events",
					...target(stream),
					"--log-events",
					`file://${file}`,
				]);
				if (typeof answer !== "object" || answer === null)
					throw new Error("aws logs put-log-events printed a non-object");
				return "rejectedLogEventsInfo" in answer
					? { rejectedLogEventsInfo: answer.rejectedLogEventsInfo }
					: {};
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	};
}

// The production runner: the CLI's own error output goes straight to the job log.
const spawnCommand: CommandRunner = (command, args, env) => {
	const { status, signal, stdout, error } = spawnSync(command, args, {
		encoding: "utf8",
		env: { ...process.env, ...env },
		stdio: ["ignore", "pipe", "inherit"],
		timeout: AWS_TIMEOUT_MS,
	});
	return error ? { status, signal, stdout, error } : { status, signal, stdout };
};

/** The production dependencies, bound only by a reporter's command-line entry. */
export function nodeReportDeps(): ReportDeps {
	return {
		writer: awsCliWriter(spawnCommand),
		clock: nodeClock,
		log: console,
	};
}
