import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	type PutLogEventsCommand,
	type PutLogEventsCommandOutput,
	ResourceNotFoundException,
} from "@aws-sdk/client-cloudwatch-logs";
import type { AwsCredentialsProviderInit } from "@vercel/oidc-aws-credentials-provider";
import { describe, expectTypeOf, it } from "vitest";
import template from "../../config/aws/client-errors/template.json" with {
	type: "json",
};
import {
	createClientErrorAdmission,
	type RateLimitCheck,
} from "../../src/lib/client-error-admission.ts";
import {
	type Admission,
	type ClientErrorReport,
	createClientErrorHandler,
} from "../../src/lib/client-error-server.ts";
import {
	createCloudWatchRecorder,
	productionClientConfig,
	type SendLogEvents,
} from "../../src/lib/client-error-sink.ts";
import type { ErrorCategory } from "../../src/lib/error-categories.ts";
import {
	createLazyReporter,
	reportUncaughtFailures,
} from "../../src/lib/report-error.ts";
import {
	createErrorReporter,
	type ReportError,
} from "../../src/lib/report-error-client.ts";
import { type LoggedLine, recordingLog } from "../support/fake-ports.ts";

const ORIGIN = "https://www.jsolly.com";
const ENDPOINT = "/api/client-error/";
const BUCKET_SECRET = "unit-fixture-only-bucket-identifier";
const OTHER_SECRET = "another-unit-fixture-bucket-identifier";
const SAMPLE_REPORT = { category: "recipe-print", page: "/recipes/meals/" };
const JSON_HEADERS = { Origin: ORIGIN, "Content-Type": "application/json" };
const REPORTING_FAILED =
	"Client error reporting failed; reports may not reach monitoring.";
const LOAD_FAILED =
	"Client error reporter could not load; monitoring is unavailable.";
const CREDENTIAL_DETAIL = /secret credential detail/u;
const PROVIDER_DETAIL = /private provider detail/u;
const HEX_KEY = /^[0-9a-f]{64}$/u;
const LEVEL_FILTER = /^\{ \$\.level = "(?<level>[a-z]+)" \}$/u;
const JSON_BLOCK = /```json\n(?<line>.+)\n```/gu;
const CHROME = {
	onLine: true,
	userAgent:
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
};
const DEADLINE_EXPIRED = new DOMException("deadline", "TimeoutError");

// The CloudWatch destination and alarm filter config/aws/client-errors/template.json creates.
const { ClientErrorLogGroup, ClientErrorLogStream, ClientErrorMetricFilter } =
	template.Resources;
const LOG_GROUP = ClientErrorLogGroup.Properties.LogGroupName;
const LOG_STREAM = ClientErrorLogStream.Properties.LogStreamName;
// docs/client-errors.md creates the stack in this account and region.
const ROLE_ARN = `arn:aws:iam::730335616323:role/${template.Resources.ClientErrorWriterRole.Properties.RoleName}`;
const REGION = "us-east-1";
const { level: COUNTED_LEVEL } =
	LEVEL_FILTER.exec(ClientErrorMetricFilter.Properties.FilterPattern)?.groups ??
	{};
// The recorded lines docs/client-errors.md shows: a classified registration error, then a plain error.
const [DOCUMENTED_REGISTRATION_LINE, DOCUMENTED_ERROR_LINE] = Array.from(
	readFileSync(
		new URL("../../docs/client-errors.md", import.meta.url),
		"utf8",
	).matchAll(JSON_BLOCK),
	({ groups: { line } = {} }) => line,
);

// Chromium's rejections of navigator.serviceWorker.register().
function registrationError(name: string, message: string): Error {
	return Object.assign(new Error(message), { name });
}
const SCRIPT_404 = registrationError(
	"TypeError",
	"Failed to register a ServiceWorker for scope ('https://www.jsolly.com/recipes/') with script ('https://www.jsolly.com/recipes/service-worker.js'): A bad HTTP response code (404) was received when fetching the script.",
);
const PERMISSION_DENIED = registrationError(
	"SecurityError",
	"Failed to register a ServiceWorker: The user denied permission to use Service Worker.",
);

function parseJSON(text: string): unknown {
	return JSON.parse(text);
}

/** A logged line's JSON: these modules log each failure as one error line of JSON, with no details. */
function loggedJSON([level, line, ...details]: LoggedLine): unknown {
	if (level !== "error" || details.length > 0)
		throw new Error(`Unexpected ${level} line with ${details.length} details`);
	return parseJSON(line);
}

/** Deadlines that expire only when the test says so. */
function manualDeadlines() {
	const requested: number[] = [];
	const signals: AbortController[] = [];
	return {
		requested,
		deadline: (ms: number) => {
			requested.push(ms);
			const controller = new AbortController();
			signals.push(controller);
			return controller.signal;
		},
		expire: () => {
			for (const controller of signals) controller.abort(DEADLINE_EXPIRED);
		},
	};
}

const accepted = () => Promise.resolve(new Response(null, { status: 204 }));

function reporterFixture({
	href = `${ORIGIN}/recipes/meals/`,
	respond = accepted,
	location = () => new URL(href),
	navigator = CHROME,
}: {
	readonly href?: string;
	readonly respond?: () => Promise<Response>;
	readonly location?: () => Pick<Location, "origin" | "pathname">;
	readonly navigator?: Pick<Navigator, "onLine" | "userAgent">;
} = {}) {
	const requests: { input: unknown; init: RequestInit | undefined }[] = [];
	const { log, lines } = recordingLog();
	const deadlines = manualDeadlines();
	const report = createErrorReporter({
		location,
		navigator,
		fetch: (input, init) => {
			requests.push({ input, init });
			return respond();
		},
		deadline: deadlines.deadline,
		log,
	});
	const bodies = () =>
		requests.map(({ init }) => {
			const body = init?.body;
			if (typeof body !== "string") throw new TypeError("Body is not text");
			return parseJSON(body);
		});
	return { report, requests, bodies, lines, deadlines };
}

function serverFixture({
	record,
	admit = () => Promise.resolve("allow"),
}: {
	readonly record?: (report: ClientErrorReport) => Promise<void>;
	readonly admit?: (report: ClientErrorReport) => Promise<Admission>;
} = {}) {
	const recorded: ClientErrorReport[] = [];
	const { log, lines } = recordingLog();
	return {
		recorded,
		failures: () => lines.map(loggedJSON),
		handle: createClientErrorHandler({
			paths: new Set(["/", "/recipes/meals/", "/privacy/"]),
			admit,
			record:
				record ??
				((report) => {
					recorded.push(report);
					return Promise.resolve();
				}),
			log,
		}),
	};
}

const NOW = 1793434246210;
const WRITTEN: PutLogEventsCommandOutput = { $metadata: {} };

/** A CloudWatch write that keeps each command and the signal it was sent with. */
function recordingSend(
	answer: () => Promise<PutLogEventsCommandOutput> = () =>
		Promise.resolve(WRITTEN),
) {
	const sent: { command: PutLogEventsCommand; abortSignal: AbortSignal }[] = [];
	const send: SendLogEvents = (command, { abortSignal }) => {
		sent.push({ command, abortSignal });
		return answer();
	};
	return { sent, send };
}

function makeReportRequest(
	body: BodyInit = JSON.stringify(SAMPLE_REPORT),
	headers: Record<string, string> = JSON_HEADERS,
) {
	return new Request(`${ORIGIN}${ENDPOINT}`, {
		method: "POST",
		headers,
		body,
	});
}

describe("Browser error reporter", () => {
	it("posts only the category and pathname, without cookies, referrer, query or fragment, under a five-second deadline", async () => {
		const { report, requests, bodies, deadlines, lines } = reporterFixture({
			href: `${ORIGIN}/recipes/meals/?searched=private#private`,
		});
		await report("recipe-print");
		assert.equal(requests.length, 1);
		const [{ input, init } = { input: null, init: undefined }] = requests;
		assert.equal(input, ENDPOINT);
		assert.deepEqual(bodies(), [
			{ category: "recipe-print", page: "/recipes/meals/" },
		]);
		assert.equal(init?.method, "POST");
		assert.deepEqual(init?.headers, { "Content-Type": "application/json" });
		assert.equal(init?.credentials, "omit");
		assert.equal(init?.referrerPolicy, "no-referrer");
		assert.equal(init?.redirect, "error");
		assert.equal(init?.cache, "no-store");
		assert.deepEqual(deadlines.requested, [5000]);
		assert.ok(init?.signal instanceof AbortSignal);
		assert.equal(init.signal.aborted, false);
		deadlines.expire();
		assert.equal(init.signal.aborted, true);
		assert.deepEqual(lines, []);
	});

	it("deduplicates categories, shares one recipe-update slot across phases, and caps at three reports per page load", async () => {
		const direct = reporterFixture({ href: `${ORIGIN}/` });
		await direct.report("recipe-print");
		await direct.report("recipe-print");
		await direct.report("recipe-share");
		await direct.report("recipe-copy");
		await direct.report("client-runtime");
		assert.deepEqual(direct.bodies(), [
			{ category: "recipe-print", page: "/" },
			{ category: "recipe-share", page: "/" },
			{ category: "recipe-copy", page: "/" },
		]);

		const phases = [
			"recipe-update",
			"recipe-update-registration",
			"recipe-update-download",
			"recipe-update-version",
			"recipe-update-check",
			"recipe-update-activation",
			"recipe-update-library",
		] as const;
		await Promise.all(
			phases.map(async (first) => {
				const page = reporterFixture({ href: `${ORIGIN}/recipes/` });
				const registration = first === "recipe-update-registration";
				await page.report(first, registration ? SCRIPT_404 : undefined);
				await Promise.all(phases.map((phase) => page.report(phase)));
				await page.report("recipe-print");
				await page.report("recipe-share");
				await page.report("client-runtime");
				assert.deepEqual(page.bodies(), [
					registration
						? {
								category: first,
								page: "/recipes/",
								causeName: "TypeError",
								causeCode: "http:404",
							}
						: { category: first, page: "/recipes/" },
					{ category: "recipe-print", page: "/recipes/" },
					{ category: "recipe-share", page: "/recipes/" },
				]);
				assert.deepEqual(page.lines, []);
			}),
		);
	});

	it("contains failed reporting and writes one fixed local line per reporter", async () => {
		const failures = [
			reporterFixture({
				respond: () => Promise.reject(new Error("private network detail")),
			}),
			reporterFixture({
				respond: () =>
					Promise.resolve(
						new Response("private endpoint detail", { status: 503 }),
					),
			}),
			reporterFixture({
				location: () => {
					throw new Error("private browser detail");
				},
			}),
		];
		await Promise.all(
			failures.map(async ({ report }) => {
				await assert.doesNotReject(report("recipe-print"));
				await assert.doesNotReject(report("recipe-share"));
			}),
		);
		for (const { lines } of failures) {
			assert.deepEqual(lines, [["error", REPORTING_FAILED]]);
		}
	});

	it("sends nothing from local or preview origins, refuses a cause on any other category, and classifies registration causes", async () => {
		for (const href of ["http://localhost:4321/", "https://preview.example/"]) {
			const page = reporterFixture({ href });
			// biome-ignore lint/performance/noAwaitInLoops: one page per origin, each checked on its own
			await page.report("recipe-print");
			assert.deepEqual(page.requests, []);
			assert.deepEqual(page.lines, []);
		}

		const page = reporterFixture();
		await page.report("recipe-print", SCRIPT_404);
		await page.report("recipe-update-registration", PERMISSION_DENIED);
		assert.deepEqual(page.requests, []);
		assert.deepEqual(page.lines, [["error", REPORTING_FAILED]]);
		await page.report("recipe-update-registration", SCRIPT_404);
		assert.deepEqual(page.bodies(), [
			{
				category: "recipe-update-registration",
				page: "/recipes/meals/",
				causeName: "TypeError",
				causeCode: "http:404",
			},
		]);
		assert.equal(JSON.stringify(page.bodies()).includes("https://"), false);

		const crawler = reporterFixture({
			navigator: {
				onLine: true,
				userAgent:
					"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
			},
		});
		await crawler.report("recipe-update-registration", SCRIPT_404);
		assert.deepEqual(crawler.requests, []);
		assert.deepEqual(crawler.lines, []);
	});

	it("accepts only the browser vocabulary at compile time", () => {
		expectTypeOf<"private exception message">().not.toExtend<
			Parameters<ReportError>[0]
		>();
		expectTypeOf<"forwarding-probe">().not.toExtend<ErrorCategory>();
		expectTypeOf<"recipe-print">().toExtend<Parameters<ReportError>[0]>();
	});

	it("loads the reporter on the first report only, and retries a failed load after one fixed local line", async () => {
		// The reporter chunk fails to download twice, then arrives.
		const failedLoads = 2;
		const loads: number[] = [];
		const received: [ErrorCategory, unknown][] = [];
		const { log, lines } = recordingLog();
		const report = createLazyReporter({
			load: () => {
				loads.push(loads.length + 1);
				if (loads.length <= failedLoads) {
					return Promise.reject(new Error("chunk unavailable"));
				}
				return Promise.resolve((category, cause) => {
					received.push([category, cause]);
					return Promise.resolve();
				});
			},
			log,
		});
		assert.deepEqual(loads, []);

		await report("recipe-print");
		await report("recipe-share");
		assert.deepEqual(loads, [1, 2]);
		assert.deepEqual(received, []);
		assert.deepEqual(lines, [["error", LOAD_FAILED]]);

		await report("recipe-update-registration", SCRIPT_404);
		await report("blog-copy");
		assert.deepEqual(loads, [1, 2, 3]);
		assert.deepEqual(received, [
			["recipe-update-registration", SCRIPT_404],
			["blog-copy", undefined],
		]);
		assert.deepEqual(lines, [["error", LOAD_FAILED]]);
	});

	it("maps uncaught errors, unhandled rejections, and Astro hydration errors to fixed categories until stopped", () => {
		const target = new EventTarget();
		const reports: ErrorCategory[] = [];
		const stop = reportUncaughtFailures(target, (category) => {
			reports.push(category);
			return Promise.resolve();
		});
		target.dispatchEvent(
			Object.assign(new Event("error"), { message: "private exception" }),
		);
		target.dispatchEvent(
			Object.assign(new Event("unhandledrejection"), {
				reason: "private promise value",
			}),
		);
		target.dispatchEvent(
			Object.assign(new Event("astro:hydration-error"), {
				detail: {
					error: "private hydration failure",
					componentUrl: "private",
				},
			}),
		);
		stop();
		target.dispatchEvent(new Event("error"));
		target.dispatchEvent(new Event("astro:hydration-error"));
		target.dispatchEvent(new Event("unhandledrejection"));
		assert.deepEqual(reports, [
			"client-runtime",
			"client-async",
			"client-runtime",
		]);
	});
});

describe("Server error ingestion handler", () => {
	it("accepts published paths and fixed categories, recipe-update phases, classified registration causes, and info forwarding probes", async () => {
		const { handle, recorded, failures } = serverFixture();
		const basic = await handle(makeReportRequest());
		assert.equal(basic.status, 204);
		assert.equal(basic.headers.get("cache-control"), "no-store");
		assert.equal(basic.headers.get("x-robots-tag"), "noindex");
		assert.equal(await basic.text(), "");
		assert.deepEqual(recorded, [
			{
				level: "error",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
			},
		]);
		assert.deepEqual(failures(), []);

		const phases = [
			["recipe-update-download", "A recipe app download failed."],
			[
				"recipe-update-version",
				"A recipe worker version could not be verified.",
			],
			["recipe-update-check", "A recipe app update check failed."],
			["recipe-update-activation", "A recipe app update could not be applied."],
			[
				"recipe-update-library",
				"The recipe library update could not be checked.",
			],
		] as const;
		await Promise.all(
			phases.map(async ([category, message]) => {
				const phase = serverFixture();
				const res = await phase.handle(
					makeReportRequest(
						JSON.stringify({ category, page: SAMPLE_REPORT.page }),
					),
				);
				assert.equal(res.status, 204);
				assert.deepEqual(phase.recorded, [
					{ level: "error", category, page: SAMPLE_REPORT.page, message },
				]);
				assert.deepEqual(phase.failures(), []);
			}),
		);

		const classified = serverFixture();
		const classifiedRes = await classified.handle(
			makeReportRequest(
				JSON.stringify({
					category: "recipe-update-registration",
					page: SAMPLE_REPORT.page,
					causeName: "TypeError",
					causeCode: "http:404",
				}),
			),
		);
		assert.equal(classifiedRes.status, 204);
		assert.deepEqual(classified.recorded, [
			{
				level: "error",
				category: "recipe-update-registration",
				page: SAMPLE_REPORT.page,
				message: "Recipe offline registration failed.",
				cause: {
					name: "TypeError",
					message: "Service worker script returned HTTP 404.",
				},
			},
		]);

		const probe = serverFixture();
		const probeRes = await probe.handle(
			makeReportRequest(
				JSON.stringify({ category: "forwarding-probe", page: "/" }),
			),
		);
		assert.equal(probeRes.status, 204);
		assert.deepEqual(probe.recorded, [
			{
				level: "info",
				category: "forwarding-probe",
				page: "/",
				message: "Production smoke verified client-error forwarding.",
			},
		]);
	});

	it("drops opaque registration reports without writing or consuming admission and rejects non-canonical causes", async () => {
		let checks = 0;
		const opaque = serverFixture({
			admit: () => {
				checks += 1;
				return Promise.resolve("allow");
			},
		});
		const opaqueRes = await opaque.handle(
			makeReportRequest(
				JSON.stringify({
					category: "recipe-update-registration",
					page: SAMPLE_REPORT.page,
				}),
			),
		);
		assert.equal(opaqueRes.status, 204);
		assert.equal(await opaqueRes.text(), "");
		assert.deepEqual(opaque.recorded, []);
		assert.deepEqual(opaque.failures(), []);
		assert.equal(checks, 0);

		const invalidCause = serverFixture();
		const invalidCauseRes = await invalidCause.handle(
			makeReportRequest(
				JSON.stringify({
					category: "recipe-update-registration",
					page: SAMPLE_REPORT.page,
					causeName: "TypeError",
					causeCode: "private diagnostic exception text",
				}),
			),
		);
		assert.equal(invalidCauseRes.status, 400);
		assert.equal(await invalidCauseRes.text(), "");
		assert.deepEqual(invalidCause.recorded, []);
		assert.deepEqual(invalidCause.failures(), []);
	});

	it("returns 502 and logs sanitized metadata when forwarding fails for errors, classified causes, transport errors, and probes", async () => {
		const denied = Object.assign(new Error("secret credential detail"), {
			name: "AccessDeniedException",
			$metadata: { httpStatusCode: 400 },
		});
		const basic = serverFixture({ record: () => Promise.reject(denied) });
		const basicRes = await basic.handle(makeReportRequest());
		assert.equal(basicRes.status, 502);
		assert.equal(await basicRes.text(), "");
		assert.deepEqual(basic.failures(), [
			{
				event: "client-error-forward-failed",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
				error: "AccessDeniedException",
				status: 400,
			},
		]);
		assert.doesNotMatch(JSON.stringify(basic.failures()), CREDENTIAL_DETAIL);

		const registration = serverFixture({
			record: () => Promise.reject(denied),
		});
		const registrationRes = await registration.handle(
			makeReportRequest(
				JSON.stringify({
					category: "recipe-update-registration",
					page: SAMPLE_REPORT.page,
					causeName: "TypeError",
					causeCode: "evaluation",
				}),
			),
		);
		assert.equal(registrationRes.status, 502);
		assert.deepEqual(registration.failures(), [
			{
				event: "client-error-forward-failed",
				category: "recipe-update-registration",
				page: SAMPLE_REPORT.page,
				message: "Recipe offline registration failed.",
				causeName: "TypeError",
				causeMessage: "Service worker script evaluation failed.",
				error: "AccessDeniedException",
				status: 400,
			},
		]);
		assert.doesNotMatch(
			JSON.stringify(registration.failures()),
			CREDENTIAL_DETAIL,
		);

		const reset = serverFixture({
			record: () =>
				Promise.reject(
					Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
				),
		});
		assert.equal((await reset.handle(makeReportRequest())).status, 502);
		assert.deepEqual(reset.failures(), [
			{
				event: "client-error-forward-failed",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
				error: "Error",
				code: "ECONNRESET",
			},
		]);

		const thrownValue = serverFixture({
			record: () => Promise.reject("private rejection value"),
		});
		assert.equal((await thrownValue.handle(makeReportRequest())).status, 502);
		assert.deepEqual(thrownValue.failures(), [
			{
				event: "client-error-forward-failed",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
				error: "Unknown error",
			},
		]);

		const probe = serverFixture({
			record: () =>
				Promise.reject(
					Object.assign(new Error("denied"), {
						name: "InvalidIdentityTokenException",
					}),
				),
		});
		const probeRes = await probe.handle(
			makeReportRequest(
				JSON.stringify({ category: "forwarding-probe", page: "/" }),
			),
		);
		assert.equal(probeRes.status, 502);
		assert.deepEqual(probe.failures(), [
			{
				event: "client-error-forward-failed",
				category: "forwarding-probe",
				page: "/",
				message: "Production smoke verified client-error forwarding.",
				error: "InvalidIdentityTokenException",
			},
		]);
	});

	it("enforces origin, HTTP method, content type, payload schema, published path, size limits, and UTF-8 validity", async () => {
		const { handle, recorded } = serverFixture();

		const originResponses = await Promise.all([
			handle(
				makeReportRequest(undefined, { "Content-Type": "application/json" }),
			),
			handle(
				makeReportRequest(undefined, {
					...JSON_HEADERS,
					Origin: "https://elsewhere.example",
				}),
			),
			handle(
				new Request(`https://preview.example${ENDPOINT}`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify(SAMPLE_REPORT),
				}),
			),
		]);
		assert.deepEqual(
			originResponses.map((res) => res.status),
			[403, 403, 403],
		);

		const getRes = await handle(new Request(`${ORIGIN}${ENDPOINT}`));
		assert.equal(getRes.status, 405);
		assert.equal(getRes.headers.get("allow"), "POST");
		const textRes = await handle(
			makeReportRequest(undefined, {
				...JSON_HEADERS,
				"Content-Type": "text/plain",
			}),
		);
		assert.equal(textRes.status, 415);
		const charsetRes = await handle(
			makeReportRequest(undefined, {
				...JSON_HEADERS,
				"Content-Type": "application/json; charset=utf-8",
			}),
		);
		assert.equal(charsetRes.status, 204);

		const badBodies = [
			{ ...SAMPLE_REPORT, message: "secret form text" },
			{ ...SAMPLE_REPORT, stack: "private stack trace" },
			{ ...SAMPLE_REPORT, category: "secret form text" },
			{ ...SAMPLE_REPORT, category: "__proto__" },
			{ ...SAMPLE_REPORT, category: 7 },
			{ page: SAMPLE_REPORT.page },
			{ category: SAMPLE_REPORT.category },
			null,
			[],
			"secret form text",
		];
		const badBodyResponses = await Promise.all(
			badBodies.map((body) => handle(makeReportRequest(JSON.stringify(body)))),
		);
		assert.deepEqual(
			badBodyResponses.map((res) => res.status),
			badBodies.map(() => 400),
		);

		const badPages = [
			"/private-name/",
			"/recipes/meals/?q=secret",
			"/recipes/meals/#secret",
			"/recipes/%6deals/",
			"https://www.jsolly.com/privacy/",
		];
		const badPageResponses = await Promise.all(
			badPages.map((page) =>
				handle(makeReportRequest(JSON.stringify({ ...SAMPLE_REPORT, page }))),
			),
		);
		assert.deepEqual(
			badPageResponses.map((res) => res.status),
			badPages.map(() => 400),
		);

		const oversizedStream = await handle(
			makeReportRequest(
				JSON.stringify({ ...SAMPLE_REPORT, message: "x".repeat(600) }),
			),
		);
		assert.equal(oversizedStream.status, 413);
		const oversizedDeclared = await handle(
			makeReportRequest(undefined, {
				...JSON_HEADERS,
				"Content-Length": "513",
			}),
		);
		assert.equal(oversizedDeclared.status, 413);
		const malformedLength = await handle(
			makeReportRequest(undefined, {
				...JSON_HEADERS,
				"Content-Length": "1e2",
			}),
		);
		assert.equal(malformedLength.status, 413);

		const malformedResponses = await Promise.all([
			handle(makeReportRequest("secret text")),
			handle(makeReportRequest(new Uint8Array([255]))),
			handle(
				new Request(`${ORIGIN}${ENDPOINT}`, {
					method: "POST",
					headers: JSON_HEADERS,
				}),
			),
		]);
		assert.deepEqual(
			malformedResponses.map((res) => res.status),
			[400, 400, 400],
		);
		assert.deepEqual(
			await Promise.all(malformedResponses.map((res) => res.text())),
			["", "", ""],
		);
		assert.deepEqual(recorded, [
			{
				level: "error",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
			},
		]);
	});

	it("honors admission decisions with Retry-After and validates input before consuming budget", async () => {
		for (const [decision, status] of [
			["limited", 429],
			["duplicate", 204],
			["unavailable", 503],
		] as const) {
			const { handle, recorded, failures } = serverFixture({
				admit: () => Promise.resolve(decision),
			});
			// biome-ignore lint/performance/noAwaitInLoops: sequential assertions per admission decision
			const res = await handle(makeReportRequest());
			assert.equal(res.status, status);
			assert.equal(
				res.headers.get("retry-after"),
				status === 204 ? null : "60",
			);
			assert.equal(res.headers.get("cache-control"), "no-store");
			assert.deepEqual(recorded, []);
			assert.deepEqual(failures(), []);
		}

		const admitted: ClientErrorReport[] = [];
		const { handle } = serverFixture({
			admit: (report) => {
				admitted.push(report);
				return Promise.resolve("allow");
			},
		});
		assert.equal(
			(
				await handle(
					makeReportRequest(JSON.stringify({ category: "unknown", page: "/" })),
				)
			).status,
			400,
		);
		assert.deepEqual(admitted, []);
		assert.equal((await handle(makeReportRequest())).status, 204);
		assert.deepEqual(admitted, [
			{
				level: "error",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
			},
		]);
	});
});

describe("Rate-limit admission and bucket isolation", () => {
	const REPORT: ClientErrorReport = {
		level: "error",
		category: "recipe-print",
		page: "/recipes/meals/",
		message: "Recipe printing failed.",
	};
	const PROBE: ClientErrorReport = {
		level: "info",
		category: "forwarding-probe",
		page: "/",
		message: "Production smoke verified client-error forwarding.",
	};

	function recordingLimiter(
		decide: (id: string) => ReturnType<RateLimitCheck> = () =>
			Promise.resolve({ rateLimited: false }),
	) {
		const calls: { id: string; options: Parameters<RateLimitCheck>[1] }[] = [];
		const checkRateLimit: RateLimitCheck = (id, options) => {
			calls.push({ id, options });
			return decide(id);
		};
		return { calls, checkRateLimit };
	}

	it("derives secret-keyed, deterministic, distinct bucket keys per scope and sends only the site's host", async () => {
		const { calls, checkRateLimit } = recordingLimiter();
		const { log, lines } = recordingLog();
		const admit = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit,
			log,
		});
		assert.equal(await admit(REPORT), "allow");
		assert.equal(await admit(REPORT), "allow");
		assert.equal(await admit({ ...REPORT, page: "/privacy/" }), "allow");
		assert.deepEqual(lines, []);

		assert.deepEqual(
			calls.map(({ id }) => id),
			[
				"client-error-ingestion",
				"client-error-duplicate",
				"client-error-ingestion",
				"client-error-duplicate",
				"client-error-ingestion",
				"client-error-duplicate",
			],
		);
		for (const { options } of calls) {
			// Only the fixed first-party host: no cookie, IP or other visitor header.
			assert.deepEqual(options.headers, { host: "www.jsolly.com" });
			assert.equal(options.timeout, 500);
			assert.match(options.rateLimitKey, HEX_KEY);
			assert.equal(options.rateLimitKey.includes(BUCKET_SECRET), false);
		}
		const [ingest, dup, ingestAgain, dupAgain, otherIngest, otherDup] =
			calls.map(({ options }) => options.rateLimitKey);
		assert.equal(ingest, ingestAgain);
		assert.equal(dup, dupAgain);
		assert.equal(ingest, otherIngest);
		assert.notEqual(ingest, dup);
		assert.notEqual(dup, otherDup);

		const other = recordingLimiter();
		await createClientErrorAdmission({
			bucketSecret: OTHER_SECRET,
			checkRateLimit: other.checkRateLimit,
			log,
		})(REPORT);
		const otherKeys = other.calls.map(({ options }) => options.rateLimitKey);
		assert.equal(otherKeys.length, 2);
		assert.equal(otherKeys.includes(ingest ?? ""), false);
		assert.equal(otherKeys.includes(dup ?? ""), false);
	});

	it("short-circuits exhausted ingestion budgets, identifies duplicates, and skips duplicate checks for probes", async () => {
		const { log, lines } = recordingLog();
		const limited = recordingLimiter(() =>
			Promise.resolve({ rateLimited: true }),
		);
		assert.equal(
			await createClientErrorAdmission({
				bucketSecret: BUCKET_SECRET,
				checkRateLimit: limited.checkRateLimit,
				log,
			})(REPORT),
			"limited",
		);
		assert.deepEqual(
			limited.calls.map(({ id }) => id),
			["client-error-ingestion"],
		);

		const duplicate = recordingLimiter((id) =>
			Promise.resolve({ rateLimited: id === "client-error-duplicate" }),
		);
		assert.equal(
			await createClientErrorAdmission({
				bucketSecret: BUCKET_SECRET,
				checkRateLimit: duplicate.checkRateLimit,
				log,
			})(REPORT),
			"duplicate",
		);

		const probe = recordingLimiter();
		assert.equal(
			await createClientErrorAdmission({
				bucketSecret: BUCKET_SECRET,
				checkRateLimit: probe.checkRateLimit,
				log,
			})(PROBE),
			"allow",
		);
		assert.deepEqual(
			probe.calls.map(({ id }) => id),
			["client-error-ingestion"],
		);
		assert.deepEqual(lines, []);
	});

	it("fails closed on missing rules, firewall blocks, and limiter exceptions, logging each without its detail", async () => {
		const cases = [
			{ failAt: "client-error-ingestion", failure: "not-found" },
			{ failAt: "client-error-ingestion", failure: "blocked" },
			{ failAt: "client-error-ingestion", failure: "throws" },
			{ failAt: "client-error-duplicate", failure: "not-found" },
			{ failAt: "client-error-duplicate", failure: "blocked" },
			{ failAt: "client-error-duplicate", failure: "throws" },
		] as const;
		const { log, lines } = recordingLog();
		for (const { failAt, failure } of cases) {
			const admit = createClientErrorAdmission({
				bucketSecret: BUCKET_SECRET,
				checkRateLimit: (id) => {
					if (id !== failAt) return Promise.resolve({ rateLimited: false });
					if (failure === "throws") {
						throw new Error("private provider detail");
					}
					return Promise.resolve({ rateLimited: false, error: failure });
				},
				log,
			});
			// biome-ignore lint/performance/noAwaitInLoops: each failure mode on its own limiter
			assert.equal(await admit(REPORT), "unavailable");
		}
		assert.deepEqual(lines.map(loggedJSON), [
			{
				event: "client-error-admission-unavailable",
				stage: "ingestion",
				error: "not-found",
			},
			{
				event: "client-error-admission-unavailable",
				stage: "ingestion",
				error: "blocked",
			},
			{
				event: "client-error-admission-unavailable",
				stage: "exception",
				error: "Error",
			},
			{
				event: "client-error-admission-unavailable",
				stage: "duplicate",
				error: "not-found",
			},
			{
				event: "client-error-admission-unavailable",
				stage: "duplicate",
				error: "blocked",
			},
			{
				event: "client-error-admission-unavailable",
				stage: "exception",
				error: "Error",
			},
		]);
		assert.doesNotMatch(JSON.stringify(lines), PROVIDER_DETAIL);
	});

	it("answers unavailable without any counter check when the bucket secret is missing or short, logging it once", async () => {
		for (const bucketSecret of [undefined, "", "x".repeat(31)]) {
			const limiter = recordingLimiter();
			const { log, lines } = recordingLog();
			const admit = createClientErrorAdmission({
				bucketSecret,
				checkRateLimit: limiter.checkRateLimit,
				log,
			});
			// biome-ignore lint/performance/noAwaitInLoops: each invalid secret on its own admission
			assert.equal(await admit(REPORT), "unavailable");
			assert.equal(await admit(PROBE), "unavailable");
			assert.deepEqual(limiter.calls, []);
			assert.deepEqual(lines.map(loggedJSON), [
				{
					event: "client-error-admission-unavailable",
					reason: "missing-or-short-bucket-secret",
				},
			]);
		}
	});
});

describe("CloudWatch Logs sink and production client bounds", () => {
	const ERROR_REPORT: ClientErrorReport = {
		level: "error",
		category: "recipe-update",
		page: "/recipes/",
		message: "A recipe app update failed.",
	};
	const REGISTRATION_REPORT: ClientErrorReport = {
		level: "error",
		category: "recipe-update-registration",
		page: "/recipes/",
		message: "Recipe offline registration failed.",
		cause: {
			name: "TypeError",
			message: "Service worker script returned HTTP 404.",
		},
	};
	const PROBE_REPORT: ClientErrorReport = {
		level: "info",
		category: "forwarding-probe",
		page: "/",
		message: "Production smoke verified client-error forwarding.",
	};
	it("writes each report as one event, in the documented shape, that the template's metric filter counts only for errors", async () => {
		const { sent, send } = recordingSend();
		const deadlines = manualDeadlines();
		const record = createCloudWatchRecorder({
			send,
			clock: { now: () => NOW },
			deadline: deadlines.deadline,
		});
		await record(ERROR_REPORT);
		await record(REGISTRATION_REPORT);
		await record(PROBE_REPORT);

		for (const { command } of sent) {
			assert.equal(command.input.logGroupName, LOG_GROUP);
			assert.equal(command.input.logStreamName, LOG_STREAM);
			assert.equal(command.input.logEvents?.length, 1);
			assert.equal(command.input.logEvents[0]?.timestamp, NOW);
		}
		const lines = sent.map(
			({ command }) => command.input.logEvents?.[0]?.message,
		);
		assert.deepEqual(lines.slice(0, 2), [
			DOCUMENTED_ERROR_LINE,
			DOCUMENTED_REGISTRATION_LINE,
		]);
		assert.deepEqual(parseJSON(lines[2] ?? ""), {
			level: "info",
			message: "Production smoke verified client-error forwarding.",
			context: { category: "forwarding-probe", page: "/" },
		});

		assert.equal(COUNTED_LEVEL, "error");
		const counted = lines.map((line) => {
			const entry = parseJSON(line ?? "");
			return (
				typeof entry === "object" &&
				entry !== null &&
				"level" in entry &&
				entry.level === COUNTED_LEVEL
			);
		});
		assert.deepEqual(counted, [true, true, false]);
	});

	it("rejects when CloudWatch refuses or drops the event, or when the send throws", async () => {
		const missing = new ResourceNotFoundException({
			message: "The specified log group does not exist.",
			$metadata: { httpStatusCode: 400 },
		});
		const deadlines = manualDeadlines();
		const clock = { now: () => NOW };
		const refused = recordingSend(() => Promise.reject(missing));
		await assert.rejects(
			createCloudWatchRecorder({
				send: refused.send,
				clock,
				deadline: deadlines.deadline,
			})(ERROR_REPORT),
			{ name: "ResourceNotFoundException" },
		);

		const dropped = recordingSend(() =>
			Promise.resolve({
				$metadata: {},
				rejectedLogEventsInfo: { tooOldLogEventEndIndex: 0 },
			}),
		);
		await assert.rejects(
			createCloudWatchRecorder({
				send: dropped.send,
				clock,
				deadline: deadlines.deadline,
			})(ERROR_REPORT),
			{ name: "ClientErrorEventRejected" },
		);

		await assert.rejects(
			createCloudWatchRecorder({
				send: () => {
					throw new TypeError("send threw synchronously");
				},
				clock,
				deadline: deadlines.deadline,
			})(ERROR_REPORT),
			{ name: "TypeError", message: "send threw synchronously" },
		);
	});

	it("ends the whole forward at its eight-second deadline and aborts the write in flight", async () => {
		const { sent, send } = recordingSend(
			() =>
				new Promise<never>(() => {
					// A stalled write: only the deadline ends it.
				}),
		);
		const deadlines = manualDeadlines();
		const pending = createCloudWatchRecorder({
			send,
			clock: { now: () => NOW },
			deadline: deadlines.deadline,
		})(ERROR_REPORT);
		assert.deepEqual(deadlines.requested, [8000]);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.abortSignal.aborted, false);

		deadlines.expire();
		await assert.rejects(pending, {
			name: "ClientErrorForwardTimeout",
			message: "Client-error forward exceeded 8000 ms",
		});
		assert.equal(sent[0]?.abortSignal.aborted, true);

		const expired = manualDeadlines();
		const late = createCloudWatchRecorder({
			send: () => Promise.resolve(WRITTEN),
			clock: { now: () => NOW },
			deadline: (ms) => {
				const signal = expired.deadline(ms);
				expired.expire();
				return signal;
			},
		});
		await assert.rejects(late(ERROR_REPORT), {
			name: "ClientErrorForwardTimeout",
		});
	});

	it("configures the production client with the federated role, region, single write attempt, and bounded timeouts", () => {
		const requested: AwsCredentialsProviderInit[] = [];
		const provider = () =>
			Promise.reject(new Error("credentials are not resolved by this test"));
		const config = productionClientConfig((init) => {
			requested.push(init);
			return provider;
		});
		const requestHandler = {
			connectionTimeout: 1000,
			requestTimeout: 2000,
			throwOnRequestTimeout: true,
		};
		assert.deepEqual(requested, [
			{
				roleArn: ROLE_ARN,
				clientConfig: { region: REGION, maxAttempts: 2, requestHandler },
			},
		]);
		assert.deepEqual(config, {
			region: REGION,
			maxAttempts: 1,
			requestHandler,
			credentials: provider,
		});
	});

	it("admits only the error and info levels at compile time", () => {
		expectTypeOf<{
			level: "warn";
			category: "recipe-print";
			page: string;
			message: string;
		}>().not.toExtend<ClientErrorReport>();
		expectTypeOf<{
			level: "info";
			category: "recipe-print";
			page: string;
			message: string;
		}>().not.toExtend<ClientErrorReport>();
	});
});

describe("End-to-end client error pipeline", () => {
	it("flows a browser failure through handler, admission, and CloudWatch sink and deduplicates repeat reports", async () => {
		const seenBuckets = new Set<string>();
		const { log, lines } = recordingLog();
		const admit = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit: (id, { rateLimitKey }) => {
				if (id === "client-error-duplicate") {
					if (seenBuckets.has(rateLimitKey)) {
						return Promise.resolve({ rateLimited: true });
					}
					seenBuckets.add(rateLimitKey);
				}
				return Promise.resolve({ rateLimited: false });
			},
			log,
		});
		const sink = recordingSend();
		const handle = createClientErrorHandler({
			paths: new Set(["/recipes/meals/"]),
			admit,
			record: createCloudWatchRecorder({
				send: sink.send,
				clock: { now: () => NOW },
				deadline: manualDeadlines().deadline,
			}),
			log,
		});
		const statuses: number[] = [];
		const pageLoad = () =>
			createErrorReporter({
				location: () => new URL(`${ORIGIN}/recipes/meals/?filter=secret#top`),
				navigator: CHROME,
				fetch: async (input, init) => {
					if (typeof input !== "string") {
						throw new TypeError("The reporter posts to a path");
					}
					const headers = new Headers(init?.headers);
					headers.set("Origin", ORIGIN);
					const response = await handle(
						new Request(new URL(input, ORIGIN), { ...init, headers }),
					);
					statuses.push(response.status);
					return response;
				},
				deadline: manualDeadlines().deadline,
				log,
			});

		// The first page load reports and forwards one CloudWatch event; a second
		// page load hitting the same error is a duplicate: 204, no second write.
		await pageLoad()("recipe-print");
		await pageLoad()("recipe-print");

		assert.deepEqual(statuses, [204, 204]);
		assert.deepEqual(lines, []);
		assert.equal(sink.sent.length, 1);
		const [write] = sink.sent;
		assert.ok(write);
		assert.equal(write.command.input.logGroupName, LOG_GROUP);
		assert.equal(write.command.input.logStreamName, LOG_STREAM);
		const [event] = write.command.input.logEvents ?? [];
		assert.equal(event?.timestamp, NOW);
		assert.deepEqual(parseJSON(event?.message ?? ""), {
			level: "error",
			message: "Client error reported on /recipes/meals/",
			context: { category: "recipe-print", page: "/recipes/meals/" },
			error: { name: "recipe-print", message: "Recipe printing failed." },
		});
	});
});
