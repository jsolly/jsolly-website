import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "vitest";
import {
	auditOutcome,
	reportEvents,
} from "../../monitoring/accessibility-report.mjs";
import { smokeEvents } from "../../monitoring/production-smoke-report.mjs";
import { runFromEnv } from "../../monitoring/scheduled-check-report.mjs";
import {
	createQuarantinedFakeAwsCli,
	fakeAwsCallShape,
	fakeAwsEventsOf,
	fakeAwsSentTo,
} from "../support/quarantine.ts";

const WRITER_SCRIPT = fileURLToPath(
	new URL("../../monitoring/scheduled-check-report.mjs", import.meta.url),
);
const A11Y_SCRIPT = fileURLToPath(
	new URL("../../monitoring/accessibility-report.mjs", import.meta.url),
);
const SMOKE_SCRIPT = fileURLToPath(
	new URL("../../monitoring/production-smoke-report.mjs", import.meta.url),
);
const A11Y_FIXTURE = fileURLToPath(
	new URL("../fixtures/accessibility-results.json", import.meta.url),
);

const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const RIGHT_TO_LEFT_OVERRIDE = "\u202e";
const ZERO_WIDTH_SPACE = "\u200b";
const POST_PATH = "/blog/UI-enhancement-leads-to-major-architecture-changes/";
const REJECTED_EVENTS = /CloudWatch Logs rejected events/u;

interface ScheduledEvent {
	level?: unknown;
	event?: unknown;
	message?: unknown;
	count?: unknown;
	outcome?: unknown;
	violations?: unknown;
	rule?: unknown;
	page?: unknown;
	width?: unknown;
	impact?: unknown;
	help?: unknown;
	sha?: unknown;
	release_sha?: unknown;
	[key: string]: unknown;
}

interface AuditFixtureResult {
	path: string;
	width: number;
	violations: Record<string, unknown>[];
	incomplete: unknown[];
}

function asRecords(items: unknown[]): ScheduledEvent[] {
	return items.map((item) => {
		if (typeof item !== "object" || item === null) {
			throw new Error(`Expected event object, got ${typeof item}`);
		}
		return Object.fromEntries(Object.entries(item));
	});
}

describe("Shared scheduled-check writer", () => {
	it("bounds raw multi-line and bidi strings defensively even if a caller forgets to sanitize", (t) => {
		const { file, run } = createQuarantinedFakeAwsCli(t, "raw-check");
		const raw = `first line\nsecond line\u202e${"x".repeat(900)}`;
		const script = file(
			"send-raw.mjs",
			`import { runFromEnv, sendEvents } from ${JSON.stringify(WRITER_SCRIPT)};
const run = runFromEnv(process.env);
const errors = sendEvents({ run, check: "raw-check", events: [
  { level: "error", event: "check-failed", message: ${JSON.stringify(raw)}, count: 3 },
] });
console.log(JSON.stringify({ errors }));
`,
		);
		const result = run(script, {
			GITHUB_SERVER_URL: "https://github.com",
			GITHUB_REPOSITORY: "jsolly/jsolly-website",
			GITHUB_RUN_ID: "41244187263",
			GITHUB_RUN_ATTEMPT: "1",
			GITHUB_SHA: "d".repeat(40),
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /\{"errors":1\}/u);
		const [sent] = asRecords(fakeAwsEventsOf(result.calls));
		assert.ok(sent);
		assert.equal(sent.count, 3);
		assert.equal(typeof sent.message, "string");
		const message = String(sent.message);
		assert.equal(message.length, 500);
		assert.ok(message.startsWith("first line second line "));
		assert.ok(message.endsWith("…"));
		assert.doesNotMatch(message, /[\n\u202e]/u);
	});

	it.fails("QUARANTINE(bug): scheduled-check-report rejects GITHUB_REPOSITORY without owner/repo slash", () => {
		assert.throws(
			() =>
				runFromEnv({
					GITHUB_SERVER_URL: "https://github.com",
					GITHUB_REPOSITORY: "jsolly-website",
					GITHUB_RUN_ID: "41244187263",
					GITHUB_RUN_ATTEMPT: "1",
					GITHUB_SHA: "d".repeat(40),
				}),
			/GITHUB_REPOSITORY/u,
		);
	});
});

describe("Accessibility scheduled check reporting", () => {
	const run = {
		serverUrl: "https://github.com",
		repository: "jsolly/jsolly-website",
		repo: "jsolly-website",
		runId: "123",
		runAttempt: "2",
		sha: "a".repeat(40),
	};
	const common = {
		repo: "jsolly-website",
		check: "a11y",
		run_url:
			"https://github.com/jsolly/jsolly-website/actions/runs/123/attempts/2",
		sha: "a".repeat(40),
	};
	const fixtureEvents = [
		{
			level: "error",
			event: "a11y-violation",
			...common,
			page: "/about/",
			width: 390,
			rule: "color-contrast",
			impact: "serious",
			help: "Elements must meet minimum color contrast ratio thresholds",
		},
		{
			level: "error",
			event: "a11y-violation",
			...common,
			page: POST_PATH,
			width: 1280,
			rule: "image-alt",
			impact: "critical",
			help: "Images must have alternative text",
		},
		{
			level: "error",
			event: "a11y-violation",
			...common,
			page: POST_PATH,
			width: 1280,
			rule: "link-name",
			impact: "serious",
			help: "Links must have discernible text",
		},
		{
			level: "info",
			event: "heartbeat",
			...common,
			outcome: "fail",
			violations: 3,
		},
	];

	const cleanAudit = (
		routes: string[],
	): {
		expected: number;
		error: string | null;
		results: AuditFixtureResult[];
	} => ({
		expected: routes.length * 2,
		error: null,
		results: routes.flatMap((path) =>
			[1280, 390].map(
				(width): AuditFixtureResult => ({
					path,
					width,
					violations: [],
					incomplete: [],
				}),
			),
		),
	});

	const report = (
		text: string | null,
		jobResult: string,
		{ artifactId = "", synthetic = false } = {},
	): ScheduledEvent[] =>
		asRecords(
			reportEvents({
				run,
				...auditOutcome(text, jobResult, artifactId),
				synthetic,
			}),
		);

	const failureOf = (events: ScheduledEvent[]) =>
		events.find((event) => event.event === "check-failed")?.message;

	function cliFixture(t: TestContext) {
		const {
			root,
			file,
			run: runScript,
		} = createQuarantinedFakeAwsCli(t, "a11y");
		const cli = (
			results: string,
			jobResult: string,
			{ artifactId = "", synthetic = "false", mode = "" } = {},
		) =>
			runScript(
				A11Y_SCRIPT,
				{
					GITHUB_SERVER_URL: run.serverUrl,
					GITHUB_REPOSITORY: run.repository,
					GITHUB_RUN_ID: run.runId,
					GITHUB_RUN_ATTEMPT: run.runAttempt,
					GITHUB_SHA: run.sha,
					AUDIT_JOB_RESULT: jobResult,
					A11Y_ARTIFACT_ID: artifactId,
					A11Y_RESULTS: results,
					A11Y_SYNTHETIC: synthetic,
				},
				mode,
			);
		return { root, file, cli };
	}

	it("emits one violation event per page/width/rule without leaking markup, caps at 50, and sends passing or synthetic heartbeats", () => {
		const fixtureOut = report(readFileSync(A11Y_FIXTURE, "utf8"), "failure");
		assert.deepEqual(fixtureOut, fixtureEvents);
		for (const leaked of [
			"Secret page markup",
			"contact-me-heading",
			"<a href",
		]) {
			assert.equal(JSON.stringify(fixtureOut).includes(leaked), false, leaked);
		}

		assert.deepEqual(
			report(JSON.stringify(cleanAudit(["/", "/about/"])), "success"),
			[
				{
					level: "info",
					event: "heartbeat",
					...common,
					outcome: "pass",
					violations: 0,
				},
			],
		);

		const manyRoutes = Array.from(
			{ length: 30 },
			(_, index) => `/recipes/source-keto-recipe-${index}/`,
		);
		const largeAudit = cleanAudit(manyRoutes);
		for (const result of largeAudit.results) {
			result.violations = [
				{
					id: "color-contrast",
					impact: "serious",
					help: "Elements must meet minimum color contrast ratio thresholds",
					nodes: [],
				},
			];
		}
		const truncated = report(JSON.stringify(largeAudit), "failure");
		assert.equal(
			truncated.filter((event) => event.event === "a11y-violation").length,
			50,
		);
		assert.deepEqual(truncated.at(-2), {
			level: "error",
			event: "violations-truncated",
			...common,
			omitted: 10,
		});
		assert.equal(truncated.at(-1)?.event, "heartbeat");
		assert.equal(truncated.at(-1)?.violations, 60);
		assert.equal(truncated.length, 52);

		const cleanSingle = JSON.stringify(cleanAudit(["/"]));
		const synthetic = report(cleanSingle, "success", { synthetic: true });
		assert.deepEqual(
			synthetic.map((event) => [event.level, event.event, event.rule]),
			[
				["error", "a11y-violation", "synthetic-alert-test"],
				["info", "heartbeat", undefined],
			],
		);
		assert.equal(synthetic.at(-1)?.outcome, "fail");
		assert.equal(report(cleanSingle, "success").at(-1)?.outcome, "pass");
	});

	it("reports crashed, incomplete, missing, handoff-failed, and unreadable audits with fixed check-failed messages", () => {
		const crashed = JSON.parse(readFileSync(A11Y_FIXTURE, "utf8"));
		crashed.error =
			"Hydration failed for 390px /recipes/meals/\n    at http://127.0.0.1:1/x.js TOKEN=secret";
		crashed.results = crashed.results.slice(0, 3);
		const crashedEvents = report(JSON.stringify(crashed), "failure");
		assert.deepEqual(
			crashedEvents.map((event) => event.event),
			[
				"a11y-violation",
				"a11y-violation",
				"a11y-violation",
				"check-failed",
				"heartbeat",
			],
		);
		assert.equal(
			failureOf(crashedEvents),
			"The audit stopped before completing; see the run's accessibility-results artifact.",
		);
		assert.equal(JSON.stringify(crashedEvents).includes("secret"), false);
		assert.equal(crashedEvents.at(-1)?.outcome, "fail");

		const incomplete = cleanAudit(["/", "/about/"]);
		incomplete.results.pop();
		assert.equal(
			failureOf(report(JSON.stringify(incomplete), "failure")),
			"Incomplete accessibility audit: 3/4 page-viewports.",
		);
		assert.equal(
			failureOf(report(JSON.stringify(cleanAudit(["/"])), "failure")),
			"The audit job ended failure after a clean audit.",
		);
		assert.deepEqual(report(null, "failure"), [
			{
				level: "error",
				event: "check-failed",
				...common,
				message:
					"The audit job ended failure without accessibility results (setup, build or audit start failed).",
			},
			{
				level: "info",
				event: "heartbeat",
				...common,
				outcome: "fail",
				violations: 0,
			},
		]);
		for (const jobResult of ["success", "failure"]) {
			assert.equal(
				failureOf(report(null, jobResult, { artifactId: "4242" })),
				`The audit job ended ${jobResult} and published its accessibility results, but they did not reach the reporter (artifact handoff failed).`,
			);
		}

		for (const text of [
			"{",
			"[]",
			"null",
			'{"expected":2,"error":null}',
			'{"expected":1,"error":null,"results":[{"violations":[null]}]}',
			'{"expected":1,"error":{"stack":"x"},"results":[]}',
			'{"expected":1,"error":null,"results":[{"width":390,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":1,"width":390,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":"390\\n","violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":0,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":800,"violations":[]}]}',
		]) {
			assert.deepEqual(
				report(text, "success").map((event) => [event.event, event.message]),
				[
					[
						"check-failed",
						"The audit wrote unreadable accessibility results; see the run's accessibility-results artifact.",
					],
					["heartbeat", undefined],
				],
				text,
			);
		}
	});

	it("sanitizes unsafe Unicode/control characters and truncates strings without splitting surrogate pairs", () => {
		const audit = cleanAudit(["/about/"]);
		audit.expected = 1;
		const firstResult = audit.results[0];
		assert.ok(firstResult);
		audit.results = [firstResult];
		firstResult.path = `/a\r\nb\u0085c/${"p".repeat(900)}`;
		firstResult.violations = [
			{
				id: `color${RIGHT_TO_LEFT_OVERRIDE}contrast${ZERO_WIDTH_SPACE}`,
				impact: "serious\u0007",
				help: `Help\u2028${"h".repeat(900)}`,
				requestId: "abc",
				nodes: [],
			},
		];
		const sanitized = asRecords(
			reportEvents({
				run: { ...run, sha: `${"b".repeat(40)}\n` },
				...auditOutcome(JSON.stringify(audit), "failure", "4242"),
			}),
		);
		assert.ok(sanitized.every((event) => !("requestId" in event)));
		const values = sanitized.flatMap((event) => Object.values(event));
		assert.deepEqual(
			values
				.filter((value): value is string => typeof value === "string")
				.filter((value) => value.length > 500 || UNSAFE_CHARS.test(value)),
			[],
		);
		assert.ok(
			values
				.filter((value) => typeof value !== "string")
				.every(
					(value) =>
						typeof value === "number" &&
						Number.isSafeInteger(value) &&
						value >= 0,
				),
		);
		const [violation] = sanitized;
		assert.ok(violation);
		assert.equal(String(violation.page).length, 500);
		assert.ok(String(violation.page).startsWith("/a b c/p"));
		assert.equal(violation.width, 1280);
		assert.equal(violation.rule, "color contrast");
		assert.equal(violation.impact, "serious");
		assert.equal(String(violation.help).length, 500);
		assert.equal(violation.sha, "b".repeat(40));

		const surrogateAudit = cleanAudit(["/about/"]);
		surrogateAudit.expected = 1;
		const surrogateResult = surrogateAudit.results[0];
		assert.ok(surrogateResult);
		surrogateAudit.results = [surrogateResult];
		surrogateResult.violations = [
			{
				id: "color-contrast",
				impact: "serious",
				help: `${"p".repeat(498)}\u{1f600}${"q".repeat(10)}`,
				nodes: [],
			},
			{
				id: "image-alt",
				impact: "critical",
				help: "Lone \ud83d surrogate",
				nodes: [],
			},
		];
		const [cut, lone] = report(JSON.stringify(surrogateAudit), "failure");
		assert.equal(cut?.help, `${"p".repeat(498)}…`);
		assert.ok(String(cut?.help).isWellFormed());
		assert.equal(lone?.help, "Lone \ufffd surrogate");

		surrogateResult.violations = [
			{
				id: "color-contrast",
				impact: "serious",
				help: `${"p".repeat(497)}\u{1f600}${"q".repeat(10)}`,
				nodes: [],
			},
		];
		const [kept] = report(JSON.stringify(surrogateAudit), "failure");
		assert.equal(kept?.help, `${"p".repeat(497)}\u{1f600}…`);
		assert.ok(String(kept?.help).isWellFormed());
	});

	it.fails("QUARANTINE(bug): accessibility auditOutcome rejects unknown GitHub job results instead of interpolating them", () => {
		assert.throws(
			() => auditOutcome(null, "neutral", ""),
			/Unknown audit job result/u,
		);
	});

	it("publishes accessibility events to the run's CloudWatch stream and exits non-zero on violations, missing/unreadable files, or AWS failures", (t) => {
		const { root, file, cli } = cliFixture(t);
		const expectedStream = fakeAwsSentTo("jsolly-website/a11y/123-2");

		const failed = cli(A11Y_FIXTURE, "failure");
		assert.deepEqual(fakeAwsCallShape(failed.calls), expectedStream);
		assert.equal(failed.status, 1, failed.stderr);
		assert.deepEqual(fakeAwsEventsOf(failed.calls), fixtureEvents);
		assert.deepEqual(failed.leftovers, []);

		const cleanFile = file("clean.json", JSON.stringify(cleanAudit(["/"])));
		const passing = cli(cleanFile, "success");
		assert.deepEqual(fakeAwsCallShape(passing.calls), expectedStream);
		assert.equal(passing.status, 0, passing.stderr);
		assert.deepEqual(passing.leftovers, []);
		assert.deepEqual(fakeAwsEventsOf(passing.calls), [
			{
				level: "info",
				event: "heartbeat",
				...common,
				outcome: "pass",
				violations: 0,
			},
		]);

		const synthetic = cli(cleanFile, "success", { synthetic: "true" });
		assert.deepEqual(fakeAwsCallShape(synthetic.calls), expectedStream);
		assert.equal(synthetic.status, 1);
		assert.deepEqual(
			asRecords(fakeAwsEventsOf(synthetic.calls)).map((e) => e.event),
			["a11y-violation", "heartbeat"],
		);

		const missing = cli(
			join(root, "absent", "accessibility-results.json"),
			"failure",
		);
		assert.deepEqual(fakeAwsCallShape(missing.calls), expectedStream);
		assert.equal(missing.status, 1, missing.stderr);
		assert.deepEqual(
			asRecords(fakeAwsEventsOf(missing.calls)).map((e) => e.event),
			["check-failed", "heartbeat"],
		);

		const unreadable = cli(file("bad.json", "{"), "success");
		assert.deepEqual(fakeAwsCallShape(unreadable.calls), expectedStream);
		assert.equal(unreadable.status, 1, unreadable.stderr);
		const unreadableEvents = asRecords(fakeAwsEventsOf(unreadable.calls));
		assert.deepEqual(
			unreadableEvents.map((e) => e.event),
			["check-failed", "heartbeat"],
		);
		assert.equal(
			unreadableEvents[0]?.message,
			"The audit wrote unreadable accessibility results; see the run's accessibility-results artifact.",
		);

		const handoff = cli(
			join(root, "absent", "accessibility-results.json"),
			"failure",
			{ artifactId: "4242" },
		);
		assert.deepEqual(fakeAwsCallShape(handoff.calls), expectedStream);
		assert.equal(handoff.status, 1, handoff.stderr);
		assert.deepEqual(
			asRecords(fakeAwsEventsOf(handoff.calls)).map((e) => [
				e.event,
				e.message,
			]),
			[
				[
					"check-failed",
					"The audit job ended failure and published its accessibility results, but they did not reach the reporter (artifact handoff failed).",
				],
				["heartbeat", undefined],
			],
		);

		const createFailed = cli(cleanFile, "success", { mode: "create-fails" });
		assert.notEqual(createFailed.status, 0);
		assert.deepEqual(
			createFailed.calls.map(({ args }) => args[1]),
			["create-log-stream"],
		);
		assert.deepEqual(createFailed.leftovers, []);

		const rejected = cli(cleanFile, "success", { mode: "rejected" });
		assert.notEqual(rejected.status, 0);
		assert.match(rejected.stderr, REJECTED_EVENTS);
	});
});

describe("Production smoke scheduled check reporting", () => {
	const release = "e".repeat(40);
	const run = {
		serverUrl: "https://github.com",
		repository: "jsolly/jsolly-website",
		repo: "jsolly-website",
		runId: "41244187263",
		runAttempt: "1",
		sha: "d".repeat(40),
	};
	const common = {
		repo: "jsolly-website",
		check: "production-smoke",
		run_url:
			"https://github.com/jsolly/jsolly-website/actions/runs/41244187263/attempts/1",
		sha: "d".repeat(40),
		release_sha: release,
	};
	const ended = (result: string) =>
		`The production smoke job ended ${result}. See the run and its production-smoke artifact for the failing step.`;

	function smokeReporter(t: TestContext) {
		const { run: runScript } = createQuarantinedFakeAwsCli(
			t,
			"production-smoke",
		);
		return (env: Record<string, string>, mode = "") =>
			runScript(
				SMOKE_SCRIPT,
				{
					GITHUB_SERVER_URL: run.serverUrl,
					GITHUB_REPOSITORY: run.repository,
					GITHUB_RUN_ID: run.runId,
					GITHUB_RUN_ATTEMPT: run.runAttempt,
					GITHUB_SHA: run.sha,
					SMOKE_RELEASE_SHA: release,
					...env,
				},
				mode,
			);
	}

	it("emits passing heartbeats, pages on failure/cancelled/skipped, filters invalid release SHAs, and rejects unknown job results", () => {
		assert.deepEqual(
			smokeEvents({ run, jobResult: "success", releaseSha: release }),
			[{ level: "info", event: "heartbeat", ...common, outcome: "pass" }],
		);

		for (const result of ["failure", "cancelled", "skipped"]) {
			assert.deepEqual(
				smokeEvents({ run, jobResult: result, releaseSha: release }),
				[
					{
						level: "error",
						event: "check-failed",
						...common,
						message: ended(result),
					},
					{ level: "info", event: "heartbeat", ...common, outcome: "fail" },
				],
				result,
			);
		}

		const { release_sha: _, ...withoutRelease } = common;
		assert.deepEqual(
			smokeEvents({ run, jobResult: "failure", releaseSha: "" }).at(-1),
			{
				level: "info",
				event: "heartbeat",
				...withoutRelease,
				outcome: "fail",
			},
		);

		for (const releaseSha of [
			"main",
			`${release}\n`,
			release.slice(1),
			"<img src=x>",
		]) {
			assert.deepEqual(
				asRecords(smokeEvents({ run, jobResult: "failure", releaseSha })).map(
					({ release_sha }) => release_sha,
				),
				[undefined, undefined],
			);
		}

		assert.throws(
			() => smokeEvents({ run, jobResult: "neutral", releaseSha: release }),
			/Unknown smoke job result: neutral/u,
		);
	});

	it("publishes smoke events to its CloudWatch stream and fails on smoke errors, missing result env, or AWS errors", (t) => {
		const report = smokeReporter(t);
		const expectedStream = fakeAwsSentTo(
			"jsolly-website/production-smoke/41244187263-1",
		);

		const failed = report({ SMOKE_JOB_RESULT: "failure" });
		assert.equal(failed.status, 1, failed.stderr);
		assert.deepEqual(fakeAwsCallShape(failed.calls), expectedStream);
		assert.deepEqual(
			asRecords(fakeAwsEventsOf(failed.calls)).map(({ event }) => event),
			["check-failed", "heartbeat"],
		);
		assert.deepEqual(failed.leftovers, []);

		const passed = report({ SMOKE_JOB_RESULT: "success" });
		assert.equal(passed.status, 0, passed.stderr);
		assert.deepEqual(fakeAwsCallShape(passed.calls), expectedStream);
		assert.deepEqual(fakeAwsEventsOf(passed.calls), [
			{ level: "info", event: "heartbeat", ...common, outcome: "pass" },
		]);
		assert.deepEqual(passed.leftovers, []);

		const missing = report({ SMOKE_JOB_RESULT: "" });
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /SMOKE_JOB_RESULT is required/u);
		assert.deepEqual(missing.calls, []);

		const createFailed = report(
			{ SMOKE_JOB_RESULT: "success" },
			"create-fails",
		);
		assert.notEqual(createFailed.status, 0);
		assert.deepEqual(
			createFailed.calls.map(({ args }) => args[1]),
			["create-log-stream"],
		);
		assert.deepEqual(createFailed.leftovers, []);

		const rejected = report({ SMOKE_JOB_RESULT: "success" }, "rejected");
		assert.notEqual(rejected.status, 0);
		assert.match(rejected.stderr, REJECTED_EVENTS);
	});
});
