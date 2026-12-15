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
interface RunIdentity {
	readonly serverUrl: string;
	readonly owner: string;
	readonly repo: string;
	readonly runId: string;
	readonly runAttempt: string;
	readonly sha: string;
}

/** Narrows a `needs.<job>.result` value; any other value is a workflow bug, never reported text. */
export function parseJobResult(value: string, job: string): JobResult {
	const result = JOB_RESULTS.find((known) => known === value);
	if (result === undefined)
		throw new Error(`Unknown ${job} job result: ${value}`);
	return result;
}

/** The named environment variable, which must be set and non-empty. */
export function requireVariable(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function requireMatch(
	name: string,
	pattern: Pick<RegExp, "test">,
	shape: string,
): string {
	const value = requireVariable(name);
	if (!pattern.test(value))
		throw new Error(`${name} must be ${shape}, got ${JSON.stringify(value)}`);
	return value;
}

/** The run's identity from GitHub's environment; a missing or malformed value throws, naming its variable. */
export function runFromEnv(): RunIdentity {
	const serverUrl = requireVariable("GITHUB_SERVER_URL");
	if (!URL.canParse(serverUrl) || new URL(serverUrl).origin !== serverUrl)
		throw new Error(
			`GITHUB_SERVER_URL must be an origin, got ${JSON.stringify(serverUrl)}`,
		);
	const repository = requireVariable("GITHUB_REPOSITORY");
	const [owner, repo, ...rest] = repository.split("/");
	if (!owner || !repo || rest.length)
		throw new Error(
			`GITHUB_REPOSITORY must be owner/repo, got ${JSON.stringify(repository)}`,
		);
	return {
		serverUrl,
		owner,
		repo,
		runId: requireMatch("GITHUB_RUN_ID", RUN_NUMBER, "a run number"),
		runAttempt: requireMatch(
			"GITHUB_RUN_ATTEMPT",
			RUN_NUMBER,
			"an attempt number",
		),
		sha: requireMatch("GITHUB_SHA", { test: isReleaseId }, "a full commit SHA"),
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

/**
 * One AWS CLI call against the scheduled-checks group's region, its JSON
 * answer parsed. The CLI's own error output goes straight to the job log.
 */
function aws(args: readonly string[]): unknown {
	const call = `aws ${args.slice(0, 2).join(" ")}`;
	const { status, signal, stdout, error } = spawnSync(
		"aws",
		[...args, "--region", AWS_REGION, "--output", "json"],
		{
			encoding: "utf8",
			env: { ...process.env, AWS_PAGER: "" },
			stdio: ["ignore", "pipe", "inherit"],
			timeout: AWS_TIMEOUT_MS,
		},
	);
	if (error) throw error;
	if (status !== 0) throw new Error(`${call} exited ${status ?? signal}`);
	const output = stdout.trim();
	if (!output) return {};
	try {
		return JSON.parse(output);
	} catch (cause) {
		throw new Error(`${call} printed invalid JSON`, { cause });
	}
}

/**
 * Writes the run's events to its own stream, all with one timestamp, bounding
 * every value so no caller can send raw text. PutLogEvents reads its events
 * from a private temporary file, removed before this returns. Throws when a
 * call fails or CloudWatch rejects an event; returns how many error lines it
 * wrote.
 */
export function sendEvents({
	run,
	check,
	events: unbounded,
}: {
	readonly run: RunIdentity;
	readonly check: string;
	readonly events: readonly ScheduledEvent[];
}): number {
	const events: ScheduledEvent[] = unbounded.map((event) =>
		Object.fromEntries(
			Object.entries(event).map(([key, value]) => [
				key,
				typeof value === "number" ? value : bounded(value),
			]),
		),
	);
	const stream = `${run.repo}/${check}/${run.runId}-${run.runAttempt}`;
	const target = ["--log-group-name", LOG_GROUP, "--log-stream-name", stream];
	const timestamp = Date.now();
	aws(["logs", "create-log-stream", ...target]);
	const dir = mkdtempSync(join(tmpdir(), "scheduled-check-"));
	let answer: unknown;
	try {
		const file = join(dir, "events.json");
		writeFileSync(
			file,
			JSON.stringify(
				events.map((event) => ({ timestamp, message: JSON.stringify(event) })),
			),
		);
		answer = aws([
			"logs",
			"put-log-events",
			...target,
			"--log-events",
			`file://${file}`,
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (typeof answer !== "object" || answer === null)
		throw new Error("aws logs put-log-events printed a non-object");
	if (
		"rejectedLogEventsInfo" in answer &&
		answer.rejectedLogEventsInfo !== undefined
	)
		throw new Error(
			`CloudWatch Logs rejected events: ${JSON.stringify(answer.rejectedLogEventsInfo)}`,
		);
	const errors = events.filter(({ level }) => level === "error").length;
	console.info(
		`Reported ${events.length} events to ${LOG_GROUP}:${stream}; ${errors} error lines.`,
	);
	return errors;
}
