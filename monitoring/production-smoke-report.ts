// Report a scheduled or manual Production smoke run to shared-infra's
// scheduled-checks log group through the shared writer
// (monitoring/scheduled-check-report.ts). A failed run writes one `check-failed`
// error line, which pages through the shared error alarm; every run writes one
// heartbeat last, whose absence for about 30 hours pages through the check's own
// alarm (docs/shared-infra.md, Coverage). It exits 1 when it reported a failure,
// and fails when the AWS CLI fails or CloudWatch rejects an event.
import type { Env } from "../src/lib/ports.ts";
import { isReleaseId } from "../src/lib/release-id.ts";
import {
	boundedEvents,
	commonFields,
	nodeReportDeps,
	parseJobResult,
	type ReportDeps,
	type RunIdentity,
	type RunVariable,
	requireVariable,
	runFromEnv,
	type ScheduledEvent,
	sendEvents,
} from "./scheduled-check-report.ts";

const CHECK = "production-smoke";
const USAGE =
	"usage: node monitoring/production-smoke-report.ts (it takes no arguments; it reads its run from the environment)";

/**
 * Pure: the events for one run, from the smoke job's result (an unknown one
 * throws) and the release it verified, which is empty, or not a release SHA,
 * when the job failed before resolving one; only a full SHA is reported. The
 * heartbeat is always last; the message comes from this fixed text only, never
 * from the run's output, which stays in its production-smoke artifact.
 */
export function smokeEvents({
	run,
	jobResult: rawJobResult,
	releaseSha,
}: {
	readonly run: RunIdentity;
	readonly jobResult: string;
	readonly releaseSha: string;
}): ScheduledEvent[] {
	const jobResult = parseJobResult(rawJobResult, "smoke");
	const common = {
		...commonFields(run, CHECK),
		...(isReleaseId(releaseSha) ? { release_sha: releaseSha } : {}),
	};
	const passed = jobResult === "success";
	return boundedEvents([
		...(passed
			? []
			: [
					{
						level: "error",
						event: "check-failed",
						...common,
						message: `The production smoke job ended ${jobResult}. See the run and its production-smoke artifact for the failing step.`,
					},
				]),
		{
			level: "info",
			event: "heartbeat",
			...common,
			outcome: passed ? "pass" : "fail",
		},
	]);
}

type SmokeVariable = RunVariable | "SMOKE_JOB_RESULT" | "SMOKE_RELEASE_SHA";

export interface SmokeReportDeps extends ReportDeps {
	readonly env: Env<SmokeVariable>;
}

/**
 * Reports one smoke run; 1 when it reported a failure. The workflow's report
 * job is continue-on-error, so only the smoke job decides the run's conclusion.
 */
export function main(argv: readonly string[], deps: SmokeReportDeps): 0 | 1 {
	if (argv.length > 0) throw new Error(USAGE);
	const { env } = deps;
	const run = runFromEnv(env);
	const events = smokeEvents({
		run,
		jobResult: requireVariable(env, "SMOKE_JOB_RESULT"),
		releaseSha: env.SMOKE_RELEASE_SHA ?? "",
	});
	return sendEvents({ run, check: CHECK, events }, deps) ? 1 : 0;
}

if (import.meta.main)
	process.exitCode = main(process.argv.slice(2), {
		...nodeReportDeps(),
		env: process.env,
	});
