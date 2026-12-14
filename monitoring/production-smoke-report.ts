// Report a scheduled or manual Production smoke run to shared-infra's
// scheduled-checks log group through the shared writer
// (monitoring/scheduled-check-report.ts). A failed run writes one `check-failed`
// error line, which pages through the shared error alarm; every run writes one
// heartbeat last, whose absence for about 30 hours pages through the check's own
// alarm (docs/shared-infra.md, Coverage). It exits 1 when it reported a failure,
// and fails when the AWS CLI fails or CloudWatch rejects an event. The
// workflow's report job is continue-on-error, so only the smoke job decides the
// run's conclusion.
//
// It reads the smoke job's result (an unknown one throws) and the release it
// verified, which is empty, or not a release SHA, when the job failed before
// resolving one; only a full SHA is reported. The message comes from this fixed
// text only, never from the run's output, which stays in its production-smoke
// artifact.
import { isReleaseId } from "../src/lib/release-id.ts";
import {
	commonFields,
	parseJobResult,
	requireVariable,
	runFromEnv,
	sendEvents,
} from "./scheduled-check-report.ts";

const CHECK = "production-smoke";
const USAGE =
	"usage: node monitoring/production-smoke-report.ts (it takes no arguments; it reads its run from the environment)";

if (process.argv.length > 2) throw new Error(USAGE);
const run = runFromEnv();
const jobResult = parseJobResult(requireVariable("SMOKE_JOB_RESULT"), "smoke");
const { SMOKE_RELEASE_SHA: releaseSha = "" } = process.env;
const common = {
	...commonFields(run, CHECK),
	...(isReleaseId(releaseSha) ? { release_sha: releaseSha } : {}),
};
const passed = jobResult === "success";
const failed = sendEvents({
	run,
	check: CHECK,
	events: [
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
	],
});
process.exitCode = failed ? 1 : 0;
