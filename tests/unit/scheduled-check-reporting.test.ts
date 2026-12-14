import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";
import {
	auditOutcome,
	main as reportAudit,
	reportEvents,
} from "../../monitoring/accessibility-report.ts";
import {
	main as reportSmoke,
	smokeEvents,
} from "../../monitoring/production-smoke-report.ts";
import {
	awsCliWriter,
	type CommandResult,
	type CommandRunner,
	type LogEvent,
	type LogStreamWriter,
	type RunIdentity,
	runFromEnv,
	type ScheduledEvent,
	sendEvents,
} from "../../monitoring/scheduled-check-report.ts";
import type { Clock } from "../../src/lib/ports.ts";
import { recordingLog } from "../support/fake-ports.ts";

const A11Y_FIXTURE = readFileSync(
	new URL("../fixtures/accessibility-results.json", import.meta.url),
	"utf8",
);
const LOG_GROUP = "/shared-infra/scheduled-checks";
const NOW = 1_765_432_100_000;
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const RIGHT_TO_LEFT_OVERRIDE = "\u202e";
const ZERO_WIDTH_SPACE = "\u200b";
const POST_PATH = "/blog/UI-enhancement-leads-to-major-architecture-changes/";
const RESULTS_PATH = "/home/runner/work/_temp/a11y/accessibility-results.json";
const REJECTED_EVENTS = /CloudWatch Logs rejected events/u;

const clock: Clock = { now: () => NOW };

/**
 * CloudWatch Logs in memory, as the scheduled-checks group behaves: a stream is
 * created once, events go only to an existing stream, and a put that CloudWatch
 * rejects stores nothing.
 */
function fakeCloudWatch({
	createFails = false,
	rejected,
}: {
	readonly createFails?: boolean;
	readonly rejected?: unknown;
} = {}) {
	const streams = new Map<string, LogEvent[]>();
	const writer: LogStreamWriter = {
		createStream(stream) {
			if (createFails) throw new Error("aws logs create-log-stream exited 255");
			if (streams.has(stream))
				throw new Error(`ResourceAlreadyExistsException: ${stream}`);
			streams.set(stream, []);
		},
		putEvents(stream, events) {
			const stored = streams.get(stream);
			if (stored === undefined)
				throw new Error(`ResourceNotFoundException: ${stream}`);
			if (rejected !== undefined) return { rejectedLogEventsInfo: rejected };
			stored.push(...events);
			return {};
		},
	};
	const eventsIn = (stream: string): unknown[] =>
		(streams.get(stream) ?? []).map(({ message }) => JSON.parse(message));
	return { writer, streams, eventsIn };
}

/** Each event's value for each named field, in order. */
const fieldsOf = (events: readonly ScheduledEvent[], ...names: string[]) =>
	events.map((event) => names.map((name) => event[name]));

const runEnv = {
	GITHUB_SERVER_URL: "https://github.com",
	GITHUB_REPOSITORY: "jsolly/jsolly-website",
	GITHUB_RUN_ID: "123",
	GITHUB_RUN_ATTEMPT: "2",
	GITHUB_SHA: "a".repeat(40),
} as const;

const run: RunIdentity = {
	serverUrl: "https://github.com",
	owner: "jsolly",
	repo: "jsolly-website",
	runId: "123",
	runAttempt: "2",
	sha: "a".repeat(40),
};

describe("Shared scheduled-check writer", () => {
	it("reads the run's identity from GitHub's environment", () => {
		assert.deepEqual(runFromEnv(runEnv), run);
	});

	it("scheduled-check-report rejects GITHUB_REPOSITORY without owner/repo slash", () => {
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

	it("rejects a missing or malformed run variable, naming it", () => {
		for (const [name, value, message] of [
			["GITHUB_SERVER_URL", undefined, /GITHUB_SERVER_URL is required$/u],
			["GITHUB_SERVER_URL", "", /GITHUB_SERVER_URL is required$/u],
			["GITHUB_SERVER_URL", "github.com", /GITHUB_SERVER_URL must be/u],
			["GITHUB_SERVER_URL", "https://github.com/", /GITHUB_SERVER_URL/u],
			["GITHUB_REPOSITORY", "jsolly/jsolly-website/x", /GITHUB_REPOSITORY/u],
			["GITHUB_REPOSITORY", "/jsolly-website", /GITHUB_REPOSITORY/u],
			["GITHUB_REPOSITORY", "jsolly/", /GITHUB_REPOSITORY/u],
			["GITHUB_RUN_ID", "0", /GITHUB_RUN_ID must be a run number/u],
			["GITHUB_RUN_ID", "123/../4", /GITHUB_RUN_ID/u],
			["GITHUB_RUN_ATTEMPT", undefined, /GITHUB_RUN_ATTEMPT is required$/u],
			["GITHUB_RUN_ATTEMPT", "1 ", /GITHUB_RUN_ATTEMPT/u],
			["GITHUB_SHA", "A".repeat(40), /GITHUB_SHA must be a full commit SHA/u],
			["GITHUB_SHA", "a".repeat(39), /GITHUB_SHA/u],
		] as const) {
			assert.throws(
				() => runFromEnv({ ...runEnv, [name]: value }),
				message,
				`${name}=${String(value)}`,
			);
		}
	});

	it("bounds raw multi-line and bidi strings defensively even if a caller forgets to sanitize", () => {
		const cloudWatch = fakeCloudWatch();
		const { log, lines } = recordingLog();
		const raw = `first line\nsecond line\u202e${"x".repeat(900)}`;
		const errors = sendEvents(
			{
				run,
				check: "raw-check",
				events: [
					{ level: "error", event: "check-failed", message: raw, count: 3 },
				],
			},
			{ writer: cloudWatch.writer, clock, log },
		);
		assert.equal(errors, 1);
		assert.deepEqual(
			[...cloudWatch.streams.keys()],
			["jsolly-website/raw-check/123-2"],
		);
		const [stored] =
			cloudWatch.streams.get("jsolly-website/raw-check/123-2") ?? [];
		assert.equal(stored?.timestamp, NOW);
		const [sent] = cloudWatch.eventsIn("jsolly-website/raw-check/123-2");
		const message = `first line second line ${"x".repeat(476)}…`;
		assert.deepEqual(sent, {
			level: "error",
			event: "check-failed",
			message,
			count: 3,
		});
		assert.equal(message.length, 500);
		assert.deepEqual(lines, [
			[
				"info",
				`Reported 1 events to ${LOG_GROUP}:jsolly-website/raw-check/123-2; 1 error lines.`,
			],
		]);
	});

	it("writes through the AWS CLI with a pinned region and no pager, from a private events file removed after the call", () => {
		const calls: {
			readonly args: readonly string[];
			readonly env: Readonly<Record<string, string>>;
			readonly file: string | null;
			readonly events: unknown;
		}[] = [];
		const aws: CommandRunner = (command, args, env) => {
			assert.equal(command, "aws");
			const file =
				args
					.find((arg) => arg.startsWith("file://"))
					?.slice("file://".length) ?? null;
			calls.push({
				args,
				env,
				file,
				events: file === null ? null : JSON.parse(readFileSync(file, "utf8")),
			});
			return {
				status: 0,
				signal: null,
				stdout:
					args[1] === "put-log-events" ? '{"nextSequenceToken":"49"}\n' : "",
			};
		};
		const { log } = recordingLog();
		const heartbeat = {
			level: "info",
			event: "heartbeat",
			repo: "jsolly-website",
			outcome: "pass",
		};
		const errors = sendEvents(
			{ run, check: "a11y", events: [heartbeat] },
			{ writer: awsCliWriter(aws), clock, log },
		);
		assert.equal(errors, 0);
		const [create, put] = calls;
		assert.equal(calls.length, 2);
		const target = [
			"--log-group-name",
			LOG_GROUP,
			"--log-stream-name",
			"jsolly-website/a11y/123-2",
		];
		const tail = ["--region", "us-east-1", "--output", "json"];
		assert.deepEqual(create, {
			args: ["logs", "create-log-stream", ...target, ...tail],
			env: { AWS_PAGER: "" },
			file: null,
			events: null,
		});
		assert.ok(put?.file);
		assert.deepEqual(put, {
			args: [
				"logs",
				"put-log-events",
				...target,
				"--log-events",
				`file://${put.file}`,
				...tail,
			],
			env: { AWS_PAGER: "" },
			file: put.file,
			events: [{ timestamp: NOW, message: JSON.stringify(heartbeat) }],
		});
		assert.equal(existsSync(put.file), false);
	});

	it("fails loudly when the AWS CLI cannot start, exits non-zero, prints invalid JSON, or CloudWatch rejects events", () => {
		const scenarios: readonly {
			readonly name: string;
			readonly create: CommandResult;
			readonly put: CommandResult;
			readonly error: RegExp;
			readonly calls: readonly string[];
		}[] = [
			{
				name: "missing CLI",
				create: {
					status: null,
					signal: null,
					stdout: "",
					error: new Error("spawnSync aws ENOENT"),
				},
				put: { status: 0, signal: null, stdout: "{}" },
				error: /spawnSync aws ENOENT$/u,
				calls: ["create-log-stream"],
			},
			{
				name: "create failure",
				create: { status: 255, signal: null, stdout: "" },
				put: { status: 0, signal: null, stdout: "{}" },
				error: /aws logs create-log-stream exited 255$/u,
				calls: ["create-log-stream"],
			},
			{
				name: "timeout",
				create: { status: 0, signal: null, stdout: "" },
				put: { status: null, signal: "SIGTERM", stdout: "" },
				error: /aws logs put-log-events exited SIGTERM$/u,
				calls: ["create-log-stream", "put-log-events"],
			},
			{
				name: "invalid JSON",
				create: { status: 0, signal: null, stdout: "" },
				put: { status: 0, signal: null, stdout: "<html>" },
				error: /aws logs put-log-events printed invalid JSON$/u,
				calls: ["create-log-stream", "put-log-events"],
			},
			{
				name: "rejected events",
				create: { status: 0, signal: null, stdout: "" },
				put: {
					status: 0,
					signal: null,
					stdout: JSON.stringify({
						rejectedLogEventsInfo: { tooOldLogEventEndIndex: 0 },
					}),
				},
				error:
					/CloudWatch Logs rejected events: \{"tooOldLogEventEndIndex":0\}$/u,
				calls: ["create-log-stream", "put-log-events"],
			},
		];
		for (const scenario of scenarios) {
			const calls: string[] = [];
			const files: string[] = [];
			const aws: CommandRunner = (_command, args) => {
				calls.push(args[1] ?? "");
				const file = args.find((arg) => arg.startsWith("file://"));
				if (file) files.push(file.slice("file://".length));
				return args[1] === "put-log-events" ? scenario.put : scenario.create;
			};
			const { log, lines } = recordingLog();
			assert.throws(
				() =>
					sendEvents(
						{
							run,
							check: "a11y",
							events: [{ level: "info", event: "heartbeat" }],
						},
						{ writer: awsCliWriter(aws), clock, log },
					),
				scenario.error,
				scenario.name,
			);
			assert.deepEqual(calls, scenario.calls, scenario.name);
			assert.deepEqual(
				files.filter((file) => existsSync(file)),
				[],
				scenario.name,
			);
			assert.deepEqual(lines, [], scenario.name);
		}
	});
});

describe("Accessibility scheduled check reporting", () => {
	const common = {
		repo: "jsolly-website",
		check: "a11y",
		run_url:
			"https://github.com/jsolly/jsolly-website/actions/runs/123/attempts/2",
		sha: "a".repeat(40),
	};
	const stream = "jsolly-website/a11y/123-2";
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
	const passingHeartbeat = {
		level: "info",
		event: "heartbeat",
		...common,
		outcome: "pass",
		violations: 0,
	};

	interface FixtureViolation {
		readonly id: string;
		readonly impact: string;
		readonly help: string;
		readonly nodes: readonly unknown[];
		readonly requestId?: string;
	}

	interface FixtureResult {
		path: string;
		width: number;
		violations: FixtureViolation[];
		incomplete: unknown[];
	}

	const cleanAudit = (
		routes: readonly string[],
	): { expected: number; error: string | null; results: FixtureResult[] } => ({
		expected: routes.length * 2,
		error: null,
		results: routes.flatMap((path) =>
			[1280, 390].map((width) => ({
				path,
				width,
				violations: [],
				incomplete: [],
			})),
		),
	});

	const report = (
		text: string | null,
		jobResult: string,
		{ artifactId = "", synthetic = false } = {},
	): ScheduledEvent[] =>
		reportEvents({
			run,
			...auditOutcome({ text, jobResult, artifactId }),
			synthetic,
		});

	const failureOf = (events: readonly ScheduledEvent[]) =>
		fieldsOf(
			events.filter(({ event }) => event === "check-failed"),
			"message",
		).flat()[0];

	it("emits one violation event per page/width/rule without leaking markup, caps at 50, and sends passing or synthetic heartbeats", () => {
		const fixtureOut = report(A11Y_FIXTURE, "failure");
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
			[passingHeartbeat],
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
			truncated.filter(({ event }) => event === "a11y-violation").length,
			50,
		);
		assert.deepEqual(truncated.slice(-2), [
			{
				level: "error",
				event: "violations-truncated",
				...common,
				omitted: 10,
			},
			{
				level: "info",
				event: "heartbeat",
				...common,
				outcome: "fail",
				violations: 60,
			},
		]);
		assert.equal(truncated.length, 52);

		const cleanSingle = JSON.stringify(cleanAudit(["/"]));
		const synthetic = report(cleanSingle, "success", { synthetic: true });
		assert.deepEqual(fieldsOf(synthetic, "level", "event", "rule", "outcome"), [
			["error", "a11y-violation", "synthetic-alert-test", undefined],
			["info", "heartbeat", undefined, "fail"],
		]);
		assert.deepEqual(report(cleanSingle, "success"), [passingHeartbeat]);
	});

	it("reports crashed, incomplete, missing, handoff-failed, and unreadable audits with fixed check-failed messages", () => {
		const fixture: unknown = JSON.parse(A11Y_FIXTURE);
		assert.ok(
			typeof fixture === "object" &&
				fixture !== null &&
				"results" in fixture &&
				Array.isArray(fixture.results),
		);
		const firstThree: unknown[] = fixture.results.slice(0, 3);
		const crashed = {
			...fixture,
			error:
				"Hydration failed for 390px /recipes/meals/\n    at http://127.0.0.1:1/x.js TOKEN=secret",
			results: firstThree,
		};
		const crashedEvents = report(JSON.stringify(crashed), "failure");
		assert.deepEqual(fieldsOf(crashedEvents, "event", "outcome"), [
			["a11y-violation", undefined],
			["a11y-violation", undefined],
			["a11y-violation", undefined],
			["check-failed", undefined],
			["heartbeat", "fail"],
		]);
		assert.equal(
			failureOf(crashedEvents),
			"The audit stopped before completing; see the run's accessibility-results artifact.",
		);
		assert.equal(JSON.stringify(crashedEvents).includes("secret"), false);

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
			'{"expected":-1,"error":null,"results":[]}',
			'{"expected":1.5,"error":null,"results":[]}',
			'{"expected":1,"error":null,"results":[{"violations":[null]}]}',
			'{"expected":1,"error":{"stack":"x"},"results":[]}',
			'{"expected":1,"error":null,"results":[{"width":390,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":1,"width":390,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":"390\\n","violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":0,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":800,"violations":[]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":390,"violations":[{"id":"image-alt"}]}]}',
			'{"expected":1,"error":null,"results":[{"path":"/","width":390,"violations":[{"id":"image-alt","impact":null,"help":"Images must have alternative text"}]}]}',
		]) {
			assert.deepEqual(
				fieldsOf(report(text, "success"), "event", "message"),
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
		const [firstResult] = audit.results;
		assert.ok(firstResult);
		audit.expected = 1;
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
		const sanitized = reportEvents({
			run: { ...run, sha: `${"b".repeat(40)}\n` },
			...auditOutcome({
				text: JSON.stringify(audit),
				jobResult: "failure",
				artifactId: "4242",
			}),
			synthetic: false,
		});
		assert.ok(sanitized.every((event) => !Object.hasOwn(event, "requestId")));
		const values = sanitized.flatMap((event) => Object.values(event));
		assert.deepEqual(
			values
				.filter((value) => typeof value === "string")
				.filter((value) => value.length > 500 || UNSAFE_CHARS.test(value)),
			[],
		);
		assert.ok(
			values
				.filter((value) => typeof value === "number")
				.every((value) => Number.isSafeInteger(value) && value >= 0),
		);
		const [violation] = sanitized;
		assert.deepEqual(violation, {
			level: "error",
			event: "a11y-violation",
			...common,
			sha: "b".repeat(40),
			page: `/a b c/${"p".repeat(492)}…`,
			width: 1280,
			rule: "color contrast",
			impact: "serious",
			help: `Help ${"h".repeat(494)}…`,
		});

		const surrogateAudit = cleanAudit(["/about/"]);
		const [surrogateResult] = surrogateAudit.results;
		assert.ok(surrogateResult);
		surrogateAudit.expected = 1;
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
		const [cut, lone] = fieldsOf(
			report(JSON.stringify(surrogateAudit), "failure"),
			"help",
		).flat();
		assert.equal(cut, `${"p".repeat(498)}…`);
		assert.equal(lone, "Lone \ufffd surrogate");

		surrogateResult.violations = [
			{
				id: "color-contrast",
				impact: "serious",
				help: `${"p".repeat(497)}\u{1f600}${"q".repeat(10)}`,
				nodes: [],
			},
		];
		const [kept] = fieldsOf(
			report(JSON.stringify(surrogateAudit), "failure"),
			"help",
		).flat();
		assert.equal(kept, `${"p".repeat(497)}\u{1f600}…`);
		assert.ok(typeof kept === "string" && kept.isWellFormed());
	});

	it("accessibility auditOutcome rejects unknown GitHub job results instead of interpolating them", () => {
		assert.throws(
			() => auditOutcome({ text: null, jobResult: "neutral", artifactId: "" }),
			/Unknown audit job result/u,
		);
	});

	/** The report job's own variables, over a failed audit with no artifact ID and no synthetic violation. */
	interface A11yOverrides {
		readonly AUDIT_JOB_RESULT?: string;
		readonly A11Y_ARTIFACT_ID?: string;
		readonly A11Y_SYNTHETIC?: string;
	}

	function a11yReporter(
		files: ReadonlyMap<string, string>,
		cloudWatchOptions: Parameters<typeof fakeCloudWatch>[0] = {},
	) {
		const cloudWatch = fakeCloudWatch(cloudWatchOptions);
		const { log, lines } = recordingLog();
		const reported = (env: A11yOverrides) =>
			reportAudit([], {
				env: {
					...runEnv,
					AUDIT_JOB_RESULT: "failure",
					A11Y_RESULTS: RESULTS_PATH,
					A11Y_ARTIFACT_ID: "",
					A11Y_SYNTHETIC: "false",
					...env,
				},
				writer: cloudWatch.writer,
				clock,
				log,
				readResults: (path) => files.get(path) ?? null,
			});
		return { reported, cloudWatch, lines };
	}

	it("publishes the audit's events to the run's own stream, one timestamp each, and exits 1 on any error line", () => {
		const scenarios: readonly {
			readonly name: string;
			readonly results: string | null;
			readonly env: A11yOverrides;
			readonly exit: 0 | 1;
			readonly events: readonly unknown[];
		}[] = [
			{
				name: "violations",
				results: A11Y_FIXTURE,
				env: { AUDIT_JOB_RESULT: "failure" },
				exit: 1,
				events: fixtureEvents,
			},
			{
				name: "clean",
				results: JSON.stringify(cleanAudit(["/"])),
				env: { AUDIT_JOB_RESULT: "success" },
				exit: 0,
				events: [passingHeartbeat],
			},
			{
				name: "synthetic",
				results: JSON.stringify(cleanAudit(["/"])),
				env: { AUDIT_JOB_RESULT: "success", A11Y_SYNTHETIC: "true" },
				exit: 1,
				events: [
					{
						level: "error",
						event: "a11y-violation",
						...common,
						page: "/synthetic-alert-test/",
						width: 1280,
						rule: "synthetic-alert-test",
						impact: "minor",
						help: "Synthetic violation requested by workflow_dispatch to test alert delivery; not a real finding.",
					},
					{ ...passingHeartbeat, outcome: "fail", violations: 1 },
				],
			},
			{
				name: "missing results",
				results: null,
				env: { AUDIT_JOB_RESULT: "failure" },
				exit: 1,
				events: [
					{
						level: "error",
						event: "check-failed",
						...common,
						message:
							"The audit job ended failure without accessibility results (setup, build or audit start failed).",
					},
					{ ...passingHeartbeat, outcome: "fail" },
				],
			},
			{
				name: "artifact handoff failed",
				results: null,
				env: { AUDIT_JOB_RESULT: "failure", A11Y_ARTIFACT_ID: "4242" },
				exit: 1,
				events: [
					{
						level: "error",
						event: "check-failed",
						...common,
						message:
							"The audit job ended failure and published its accessibility results, but they did not reach the reporter (artifact handoff failed).",
					},
					{ ...passingHeartbeat, outcome: "fail" },
				],
			},
			{
				name: "unreadable",
				results: "{",
				env: { AUDIT_JOB_RESULT: "success" },
				exit: 1,
				events: [
					{
						level: "error",
						event: "check-failed",
						...common,
						message:
							"The audit wrote unreadable accessibility results; see the run's accessibility-results artifact.",
					},
					{ ...passingHeartbeat, outcome: "fail" },
				],
			},
		];
		for (const scenario of scenarios) {
			const files = new Map(
				scenario.results === null ? [] : [[RESULTS_PATH, scenario.results]],
			);
			const { reported, cloudWatch, lines } = a11yReporter(files);
			assert.equal(reported(scenario.env), scenario.exit, scenario.name);
			assert.deepEqual([...cloudWatch.streams.keys()], [stream], scenario.name);
			assert.deepEqual(
				cloudWatch.eventsIn(stream),
				scenario.events,
				scenario.name,
			);
			assert.ok(
				(cloudWatch.streams.get(stream) ?? []).every(
					({ timestamp }) => timestamp === NOW,
				),
				scenario.name,
			);
			const errorLines = scenario.events.length - 1;
			assert.deepEqual(
				lines,
				[
					[
						"info",
						`Reported ${scenario.events.length} events to ${LOG_GROUP}:${stream}; ${errorLines} error lines.`,
					],
				],
				scenario.name,
			);
		}
	});

	it("writes nothing for a missing or malformed report variable, and fails when CloudWatch fails", () => {
		const files = new Map([[RESULTS_PATH, A11Y_FIXTURE]]);
		for (const [env, message] of [
			[{ AUDIT_JOB_RESULT: "" }, /AUDIT_JOB_RESULT is required$/u],
			[{ AUDIT_JOB_RESULT: "neutral" }, /Unknown audit job result: neutral$/u],
			[{ A11Y_SYNTHETIC: "" }, /A11Y_SYNTHETIC is required$/u],
			[{ A11Y_SYNTHETIC: "yes" }, /A11Y_SYNTHETIC must be true or false/u],
			[{ A11Y_ARTIFACT_ID: "../4242" }, /A11Y_ARTIFACT_ID must be/u],
		] as const) {
			const { reported, cloudWatch, lines } = a11yReporter(files);
			assert.throws(() => reported(env), message);
			assert.equal(cloudWatch.streams.size, 0);
			assert.deepEqual(lines, []);
		}

		const createFails = a11yReporter(files, { createFails: true });
		assert.throws(
			() => createFails.reported({}),
			/aws logs create-log-stream exited 255/u,
		);
		assert.equal(createFails.cloudWatch.streams.size, 0);
		assert.deepEqual(createFails.lines, []);

		const rejects = a11yReporter(files, {
			rejected: { tooOldLogEventEndIndex: 0 },
		});
		assert.throws(() => rejects.reported({}), REJECTED_EVENTS);
		assert.deepEqual(rejects.cloudWatch.eventsIn(stream), []);
		assert.deepEqual(rejects.lines, []);
	});
});

describe("Production smoke scheduled check reporting", () => {
	const release = "e".repeat(40);
	const common = {
		repo: "jsolly-website",
		check: "production-smoke",
		run_url:
			"https://github.com/jsolly/jsolly-website/actions/runs/123/attempts/2",
		sha: "a".repeat(40),
		release_sha: release,
	};
	const stream = "jsolly-website/production-smoke/123-2";
	const ended = (result: string) =>
		`The production smoke job ended ${result}. See the run and its production-smoke artifact for the failing step.`;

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
				fieldsOf(
					smokeEvents({ run, jobResult: "failure", releaseSha }),
					"release_sha",
				),
				[[undefined], [undefined]],
				releaseSha,
			);
		}

		assert.throws(
			() => smokeEvents({ run, jobResult: "neutral", releaseSha: release }),
			/Unknown smoke job result: neutral/u,
		);
	});

	function smokeReporter(
		cloudWatchOptions: Parameters<typeof fakeCloudWatch>[0] = {},
	) {
		const cloudWatch = fakeCloudWatch(cloudWatchOptions);
		const { log, lines } = recordingLog();
		const reported = (env: {
			readonly SMOKE_JOB_RESULT: string;
			readonly SMOKE_RELEASE_SHA?: string;
		}) =>
			reportSmoke([], {
				env: { ...runEnv, SMOKE_RELEASE_SHA: release, ...env },
				writer: cloudWatch.writer,
				clock,
				log,
			});
		return { reported, cloudWatch, lines };
	}

	it("publishes smoke events to its CloudWatch stream and fails on smoke errors, missing result env, or AWS errors", () => {
		const failed = smokeReporter();
		assert.equal(failed.reported({ SMOKE_JOB_RESULT: "failure" }), 1);
		assert.deepEqual(failed.cloudWatch.eventsIn(stream), [
			{
				level: "error",
				event: "check-failed",
				...common,
				message: ended("failure"),
			},
			{ level: "info", event: "heartbeat", ...common, outcome: "fail" },
		]);
		assert.deepEqual(failed.lines, [
			["info", `Reported 2 events to ${LOG_GROUP}:${stream}; 1 error lines.`],
		]);

		const passed = smokeReporter();
		assert.equal(passed.reported({ SMOKE_JOB_RESULT: "success" }), 0);
		assert.deepEqual([...passed.cloudWatch.streams.keys()], [stream]);
		assert.deepEqual(passed.cloudWatch.eventsIn(stream), [
			{ level: "info", event: "heartbeat", ...common, outcome: "pass" },
		]);
		assert.ok(
			(passed.cloudWatch.streams.get(stream) ?? []).every(
				({ timestamp }) => timestamp === NOW,
			),
		);

		const { release_sha: _, ...withoutRelease } = common;
		const unresolved = smokeReporter();
		assert.equal(
			unresolved.reported({
				SMOKE_JOB_RESULT: "failure",
				SMOKE_RELEASE_SHA: "",
			}),
			1,
		);
		assert.deepEqual(unresolved.cloudWatch.eventsIn(stream).at(-1), {
			level: "info",
			event: "heartbeat",
			...withoutRelease,
			outcome: "fail",
		});

		for (const [result, message] of [
			["", /SMOKE_JOB_RESULT is required$/u],
			["neutral", /Unknown smoke job result: neutral$/u],
		] as const) {
			const missing = smokeReporter();
			assert.throws(
				() => missing.reported({ SMOKE_JOB_RESULT: result }),
				message,
			);
			assert.equal(missing.cloudWatch.streams.size, 0);
		}

		const createFails = smokeReporter({ createFails: true });
		assert.throws(
			() => createFails.reported({ SMOKE_JOB_RESULT: "success" }),
			/aws logs create-log-stream exited 255/u,
		);
		assert.equal(createFails.cloudWatch.streams.size, 0);

		const rejects = smokeReporter({ rejected: { tooOldLogEventEndIndex: 0 } });
		assert.throws(
			() => rejects.reported({ SMOKE_JOB_RESULT: "success" }),
			REJECTED_EVENTS,
		);
		assert.deepEqual(rejects.cloudWatch.eventsIn(stream), []);
		assert.deepEqual(rejects.lines, []);
	});
});

describe("Scheduled check reporter entries", () => {
	it("refuse any argument before reporting, since each reads its run from the environment alone", () => {
		const cloudWatch = fakeCloudWatch();
		const { log, lines } = recordingLog();
		const deps = { writer: cloudWatch.writer, clock, log };
		assert.throws(
			() =>
				reportSmoke(["--release", "e".repeat(40)], {
					...deps,
					env: { ...runEnv, SMOKE_JOB_RESULT: "success" },
				}),
			{
				message:
					"usage: node monitoring/production-smoke-report.ts (it takes no arguments; it reads its run from the environment)",
			},
		);
		assert.throws(
			() =>
				reportAudit(["results.json"], {
					...deps,
					env: {
						...runEnv,
						AUDIT_JOB_RESULT: "success",
						A11Y_RESULTS: "results.json",
						A11Y_SYNTHETIC: "false",
					},
					readResults: () => null,
				}),
			{
				message:
					"usage: node monitoring/accessibility-report.ts (it takes no arguments; it reads its run from the environment)",
			},
		);
		assert.deepEqual([...cloudWatch.streams.keys()], []);
		assert.deepEqual(lines, []);
	});
});
