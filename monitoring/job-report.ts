// Report a scheduled or manual run of one check's job to shared-infra's
// scheduled-checks log group through the shared writer
// (monitoring/scheduled-check-report.ts):
//
//   node monitoring/job-report.ts production-smoke | usda-contract
//
// A failed job writes one `check-failed` error line, which pages through the
// shared error alarm; every run writes one heartbeat last, whose absence for
// about 30 hours pages through the check's own alarm (docs/shared-infra.md,
// Coverage). It exits 1 when it reported a failure, and fails when the AWS CLI
// fails or CloudWatch rejects an event. Each workflow's report job is
// continue-on-error, so only the checked job decides the run's conclusion.
//
// It reads the job's result from JOB_RESULT (an unknown one throws) and, for
// production-smoke, the release it verified from RELEASE_SHA, which is empty,
// or not a release SHA, when the job failed before resolving one; only a full
// SHA is reported. The message comes from the fixed text below only, never
// from the run's output.
import { isReleaseId } from "../src/lib/release-id.ts";
import {
	commonFields,
	type JobResult,
	parseJobResult,
	requireVariable,
	runFromEnv,
	sendEvents,
} from "./scheduled-check-report.ts";

const CHECKS: Readonly<Record<string, (result: JobResult) => string>> = {
	"production-smoke": (result) =>
		`The production smoke job ended ${result}. See the run and its production-smoke artifact for the failing step.`,
	"usda-contract": (result) =>
		`The USDA FoodData Central contract job ended ${result}. See the run's log for the failing assertion.`,
};
const USAGE = `usage: node monitoring/job-report.ts <${Object.keys(CHECKS).join(" | ")}> (it reads its run from the environment)`;

const [check, ...extra] = process.argv.slice(2);
const failureMessage = check === undefined ? undefined : CHECKS[check];
if (check === undefined || failureMessage === undefined || extra.length > 0)
	throw new Error(USAGE);
const run = runFromEnv();
const jobResult = parseJobResult(requireVariable("JOB_RESULT"), check);
const { RELEASE_SHA: releaseSha = "" } = process.env;
const common = {
	...commonFields(run, check),
	...(isReleaseId(releaseSha) ? { release_sha: releaseSha } : {}),
};
const passed = jobResult === "success";
const failed = sendEvents({
	run,
	check,
	events: [
		...(passed
			? []
			: [
					{
						level: "error",
						event: "check-failed",
						...common,
						message: failureMessage(jobResult),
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
