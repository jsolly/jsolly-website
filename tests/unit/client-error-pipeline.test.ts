import assert from "node:assert/strict";
import {
	PutLogEventsCommand,
	ResourceNotFoundException,
} from "@aws-sdk/client-cloudwatch-logs";
import { checkRateLimit as realCheckRateLimit } from "@vercel/firewall";
import { describe, it, vi } from "vitest";
import { createClientErrorAdmission } from "../../src/lib/client-error-admission.mjs";
import { CLIENT_ERROR_LOG } from "../../src/lib/client-error-constants.mjs";
import { createClientErrorHandler } from "../../src/lib/client-error-server.mjs";
import {
	clientErrorLogLine,
	createCloudWatchRecorder,
	productionClient,
} from "../../src/lib/client-error-sink.mjs";
import {
	ERROR_CATEGORIES,
	FORWARDING_PROBE,
} from "../../src/lib/error-categories.mjs";
import { installErrorReporting } from "../../src/lib/report-error.mjs";
import { createErrorReporter } from "../../src/lib/report-error-client.mjs";
import {
	captureQuarantinedConsoleErrors,
	inspectQuarantinedAwsClientConfig,
	withQuarantinedFakeTimers,
	withQuarantinedFirewallFetch,
} from "../support/quarantine.ts";

const ORIGIN = "https://www.jsolly.com";
const BUCKET_SECRET = "unit-fixture-only-bucket-identifier";
const SAMPLE_REPORT = { category: "recipe-print", page: "/recipes/meals/" };
const JSON_HEADERS = { Origin: ORIGIN, "Content-Type": "application/json" };
const CREDENTIAL_DETAIL = /secret credential detail/u;
const PROVIDER_NOT_CALLED = /credentials provider not called by this test/u;

const NEVER_SETTLES = () =>
	new Promise<never>(() => {
		// Deliberately never settles to exercise deadline abort handling.
	});

function urlLocation(href: string): Location {
	const url = new URL(href);
	const ancestorOrigins: DOMStringList = {
		length: 0,
		contains: () => false,
		item: () => null,
		[Symbol.iterator]: () => [][Symbol.iterator](),
	};
	return Object.assign(url, {
		ancestorOrigins,
		assign: () => undefined,
		reload: () => undefined,
		replace: () => undefined,
	});
}

function hasConfigProvider(value: unknown): value is {
	configProvider: Promise<{
		connectionTimeout?: number;
		requestTimeout?: number;
	}>;
} {
	return (
		typeof value === "object" &&
		value !== null &&
		"configProvider" in value &&
		value.configProvider instanceof Promise
	);
}

function serverFixture({
	record,
	admit = () => Promise.resolve("allow"),
}: {
	record?: (report: Record<string, unknown>) => Promise<unknown>;
	admit?: (report: Record<string, unknown>) => Promise<string>;
} = {}) {
	const logs: Record<string, unknown>[] = [];
	const failures: string[] = [];
	return {
		logs,
		failures,
		handle: createClientErrorHandler({
			paths: new Set(["/", "/recipes/meals/", "/privacy/"]),
			admit,
			record:
				record ??
				((report: Record<string, unknown>) => {
					logs.push(report);
					return Promise.resolve();
				}),
			logFailure: (value: string) => {
				failures.push(value);
			},
		}),
	};
}

function makeReportRequest(
	body: BodyInit = JSON.stringify(SAMPLE_REPORT),
	headers: Record<string, string> = JSON_HEADERS,
) {
	return new Request(`${ORIGIN}/api/client-error/`, {
		method: "POST",
		headers,
		body,
	});
}

describe("Browser error reporter", () => {
	it("sends only category and pathname without cookies, referrer, query, or fragment", async () => {
		const calls: [string, RequestInit][] = [];
		const report = createErrorReporter({
			location: () =>
				urlLocation(
					"https://www.jsolly.com/recipes/meals/?searched=private#private",
				),
			fetcher: (reqUrl: string, reqOptions: RequestInit) => {
				calls.push([reqUrl, reqOptions]);
				return Promise.resolve(new Response(null, { status: 204 }));
			},
		});
		await report("recipe-print");
		assert.equal(calls.length, 1);
		const [url, options] = calls[0] ?? [];
		assert.equal(url, "/api/client-error/");
		assert.equal(typeof options?.body, "string");
		assert.deepEqual(JSON.parse(String(options?.body)), {
			category: "recipe-print",
			page: "/recipes/meals/",
		});
		assert.equal(options?.credentials, "omit");
		assert.equal(options?.referrerPolicy, "no-referrer");
		assert.equal(options?.redirect, "error");
		assert.equal(options?.cache, "no-store");
		assert.equal(options?.method, "POST");
		assert.ok(options?.signal instanceof AbortSignal);
	});

	it("deduplicates categories, shares one recipe-update slot across phases, and caps at three reports per page load", async () => {
		const directCalls: { category: string; page: string }[] = [];
		const directReport = createErrorReporter({
			location: () => urlLocation("https://www.jsolly.com/"),
			fetcher: (_url: string, options: RequestInit) => {
				directCalls.push(JSON.parse(String(options.body)));
				return Promise.resolve(new Response(null, { status: 204 }));
			},
		});
		await directReport("recipe-print");
		await directReport("recipe-print");
		await directReport("recipe-share");
		await directReport("recipe-copy");
		await directReport("client-runtime");
		assert.deepEqual(
			directCalls.map((call) => call.category),
			["recipe-print", "recipe-share", "recipe-copy"],
		);

		const phases = [
			"recipe-update",
			"recipe-update-registration",
			"recipe-update-download",
			"recipe-update-version",
			"recipe-update-check",
			"recipe-update-activation",
			"recipe-update-library",
		];
		await Promise.all(
			phases.map(async (first) => {
				const calls: { category: string; page: string }[] = [];
				const report = createErrorReporter({
					location: () => urlLocation("https://www.jsolly.com/recipes/"),
					fetcher: (_url: string, options: RequestInit) => {
						calls.push(JSON.parse(String(options.body)));
						return Promise.resolve(new Response(null, { status: 204 }));
					},
				});
				await report(first);
				await Promise.all(phases.map((phase) => report(phase)));
				await report("recipe-print");
				await report("recipe-share");
				await report("client-runtime");
				assert.deepEqual(calls, [
					{ category: first, page: "/recipes/" },
					{ category: "recipe-print", page: "/recipes/" },
					{ category: "recipe-share", page: "/recipes/" },
				]);
			}),
		);
	});

	it("contains failed reporting and emits one sanitized local error per reporter", async () => {
		const { errors } = await captureQuarantinedConsoleErrors(async () => {
			await Promise.all(
				[
					() => Promise.reject(new Error("private network detail")),
					() =>
						Promise.resolve(
							new Response("private endpoint detail", { status: 503 }),
						),
				].map(async (fetcher) => {
					const report = createErrorReporter({
						location: () => urlLocation("https://www.jsolly.com/"),
						fetcher,
					});
					await assert.doesNotReject(report("recipe-print"));
					await assert.doesNotReject(report("recipe-share"));
				}),
			);
			const brokenLocation = createErrorReporter({
				location: () => {
					throw new Error("private browser detail");
				},
			});
			await assert.doesNotReject(brokenLocation("recipe-print"));
			await assert.doesNotReject(brokenLocation("recipe-share"));
		});

		assert.equal(errors.length, 3);
		for (const call of errors) {
			assert.deepEqual(call, [
				"Client error reporting failed; reports may not reach monitoring.",
			]);
		}
	});

	it("ignores local/preview origins, unknown categories, and the forwarding probe, while classifying registration causes", async () => {
		const blockedCalls: unknown[] = [];
		const noopFetcher = (...args: unknown[]) => {
			blockedCalls.push(args);
			return Promise.resolve(new Response(null, { status: 204 }));
		};
		await createErrorReporter({
			location: () => urlLocation("http://localhost:4321/"),
			fetcher: noopFetcher,
		})("recipe-print");
		await createErrorReporter({
			location: () => urlLocation("https://preview.example/"),
			fetcher: noopFetcher,
		})("recipe-print");
		await createErrorReporter({
			location: () => urlLocation("https://www.jsolly.com/"),
			fetcher: noopFetcher,
		})("private exception message");
		await createErrorReporter({
			location: () => urlLocation("https://www.jsolly.com/"),
			fetcher: noopFetcher,
		})(FORWARDING_PROBE.category);
		assert.deepEqual(blockedCalls, []);
		assert.equal(
			Object.hasOwn(ERROR_CATEGORIES, FORWARDING_PROBE.category),
			false,
		);

		const classifiedCalls: Record<string, unknown>[] = [];
		const report = createErrorReporter({
			location: () => urlLocation("https://www.jsolly.com/recipes/meals/"),
			fetcher: (_url: string, options: RequestInit) => {
				classifiedCalls.push(JSON.parse(String(options.body)));
				return Promise.resolve(new Response(null, { status: 204 }));
			},
		});
		const httpError = new Error(
			"Failed to register a ServiceWorker for scope ('https://www.jsolly.com/recipes/') with script ('https://www.jsolly.com/recipes/service-worker.js'): A bad HTTP response code (404) was received when fetching the script.",
		);
		httpError.name = "TypeError";
		const deniedError = new Error(
			"Failed to register a ServiceWorker: The user denied permission to use Service Worker.",
		);
		deniedError.name = "SecurityError";
		await report("recipe-update-registration", deniedError);
		await report("recipe-update-registration", httpError);
		await report("recipe-print", httpError);
		assert.deepEqual(classifiedCalls, [
			{
				category: "recipe-update-registration",
				page: "/recipes/meals/",
				causeName: "TypeError",
				causeCode: "http:404",
			},
		]);
		assert.equal(JSON.stringify(classifiedCalls).includes("https://"), false);
	});

	it("maps uncaught errors, unhandled rejections, and Astro hydration errors to fixed categories until stopped", () => {
		const target = new EventTarget();
		const reports: string[] = [];
		const stop: unknown = Reflect.apply(installErrorReporting, undefined, [
			target,
			(category: string) => {
				reports.push(category);
			},
		]);
		assert.equal(typeof stop, "function");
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
		if (typeof stop === "function") {
			stop();
		}
		target.dispatchEvent(new Event("error"));
		target.dispatchEvent(new Event("astro:hydration-error"));
		assert.deepEqual(reports, [
			"client-runtime",
			"client-async",
			"client-runtime",
		]);
	});
});

describe("Server error ingestion handler", () => {
	it("accepts published paths and fixed categories, recipe-update phases, classified registration causes, and info forwarding probes", async () => {
		const { handle, logs, failures } = serverFixture();
		const basic = await handle(makeReportRequest());
		assert.equal(basic.status, 204);
		assert.equal(basic.headers.get("cache-control"), "no-store");
		assert.equal(await basic.text(), "");
		assert.deepEqual(logs, [
			{
				level: "error",
				category: "recipe-print",
				page: "/recipes/meals/",
				message: "Recipe printing failed.",
			},
		]);
		assert.deepEqual(failures, []);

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
				const phaseFixture = serverFixture();
				const res = await phaseFixture.handle(
					makeReportRequest(
						JSON.stringify({ category, page: SAMPLE_REPORT.page }),
					),
				);
				assert.equal(res.status, 204);
				assert.deepEqual(phaseFixture.logs, [
					{ level: "error", category, page: SAMPLE_REPORT.page, message },
				]);
				assert.deepEqual(phaseFixture.failures, []);
			}),
		);

		const classifiedFixture = serverFixture();
		const classifiedRes = await classifiedFixture.handle(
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
		assert.deepEqual(classifiedFixture.logs, [
			{
				level: "error",
				category: "recipe-update-registration",
				page: SAMPLE_REPORT.page,
				message: "Recipe offline registration failed.",
				causeName: "TypeError",
				causeMessage: "Service worker script returned HTTP 404.",
			},
		]);

		const probeFixture = serverFixture();
		const probeRes = await probeFixture.handle(
			makeReportRequest(
				JSON.stringify({ category: "forwarding-probe", page: "/" }),
			),
		);
		assert.equal(probeRes.status, 204);
		assert.deepEqual(probeFixture.logs, [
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
		const opaqueFixture = serverFixture({
			admit: () => {
				checks += 1;
				return Promise.resolve("allow");
			},
		});
		const opaqueRes = await opaqueFixture.handle(
			makeReportRequest(
				JSON.stringify({
					category: "recipe-update-registration",
					page: SAMPLE_REPORT.page,
				}),
			),
		);
		assert.equal(opaqueRes.status, 204);
		assert.equal(await opaqueRes.text(), "");
		assert.deepEqual(opaqueFixture.logs, []);
		assert.deepEqual(opaqueFixture.failures, []);
		assert.equal(checks, 0);

		const invalidCauseFixture = serverFixture();
		const invalidCauseRes = await invalidCauseFixture.handle(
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
		assert.deepEqual(invalidCauseFixture.logs, []);
		assert.deepEqual(invalidCauseFixture.failures, []);
	});

	it("returns 502 and logs sanitized metadata when forwarding fails for errors, classified causes, transport errors, and probes", async () => {
		const denied = Object.assign(new Error("secret credential detail"), {
			name: "AccessDeniedException",
			$metadata: { httpStatusCode: 400 },
		});
		const basicFailure = serverFixture({
			record: () => Promise.reject(denied),
		});
		const basicRes = await basicFailure.handle(makeReportRequest());
		assert.equal(basicRes.status, 502);
		assert.equal(await basicRes.text(), "");
		assert.deepEqual(
			basicFailure.failures.map((line) => JSON.parse(line)),
			[
				{
					event: "client-error-forward-failed",
					category: "recipe-print",
					page: "/recipes/meals/",
					message: "Recipe printing failed.",
					error: "AccessDeniedException",
					status: 400,
				},
			],
		);
		assert.doesNotMatch(basicFailure.failures.join(""), CREDENTIAL_DETAIL);

		const registrationFailure = serverFixture({
			record: () => Promise.reject(denied),
		});
		const regRes = await registrationFailure.handle(
			makeReportRequest(
				JSON.stringify({
					category: "recipe-update-registration",
					page: SAMPLE_REPORT.page,
					causeName: "TypeError",
					causeCode: "evaluation",
				}),
			),
		);
		assert.equal(regRes.status, 502);
		assert.deepEqual(
			registrationFailure.failures.map((line) => JSON.parse(line)),
			[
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
			],
		);
		assert.doesNotMatch(
			registrationFailure.failures.join(""),
			CREDENTIAL_DETAIL,
		);

		const resetFailure = serverFixture({
			record: () =>
				Promise.reject(
					Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
				),
		});
		assert.equal((await resetFailure.handle(makeReportRequest())).status, 502);
		const [transportLog] = resetFailure.failures.map((line) =>
			JSON.parse(line),
		);
		assert.equal(transportLog.error, "Error");
		assert.equal(transportLog.code, "ECONNRESET");

		const probeFailure = serverFixture({
			record: () =>
				Promise.reject(
					Object.assign(new Error("denied"), {
						name: "InvalidIdentityTokenException",
					}),
				),
		});
		const probeRes = await probeFailure.handle(
			makeReportRequest(
				JSON.stringify({ category: "forwarding-probe", page: "/" }),
			),
		);
		assert.equal(probeRes.status, 502);
		assert.deepEqual(
			probeFailure.failures.map((line) => JSON.parse(line)),
			[
				{
					event: "client-error-forward-failed",
					category: "forwarding-probe",
					page: "/",
					message: "Production smoke verified client-error forwarding.",
					error: "InvalidIdentityTokenException",
				},
			],
		);
	});

	it("enforces origin, HTTP method, content type, payload schema, published path, size limits, and UTF-8 validity", async () => {
		const { handle, logs } = serverFixture();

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
				new Request("https://preview.example/api/client-error/", {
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

		const getRes = await handle(new Request(`${ORIGIN}/api/client-error/`));
		assert.equal(getRes.status, 405);
		assert.equal(getRes.headers.get("allow"), "POST");
		const textRes = await handle(
			makeReportRequest(undefined, {
				...JSON_HEADERS,
				"Content-Type": "text/plain",
			}),
		);
		assert.equal(textRes.status, 415);

		const badBodies = [
			{ ...SAMPLE_REPORT, message: "secret form text" },
			{ ...SAMPLE_REPORT, stack: "private stack trace" },
			{ ...SAMPLE_REPORT, category: "secret form text" },
			{ ...SAMPLE_REPORT, category: "__proto__" },
			{ page: SAMPLE_REPORT.page },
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

		const malformedResponses = await Promise.all([
			handle(makeReportRequest("secret text")),
			handle(makeReportRequest(new Uint8Array([255]))),
		]);
		assert.deepEqual(
			malformedResponses.map((res) => res.status),
			[400, 400],
		);
		assert.deepEqual(
			await Promise.all(malformedResponses.map((res) => res.text())),
			["", ""],
		);
		assert.deepEqual(logs, []);
	});

	it("honors admission decisions with Retry-After and validates input before consuming budget", async () => {
		for (const [decision, status] of [
			["limited", 429],
			["duplicate", 204],
			["unavailable", 503],
		] as const) {
			const { handle, logs, failures } = serverFixture({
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
			assert.deepEqual(logs, []);
			assert.deepEqual(failures, []);
		}

		let checks = 0;
		const { handle } = serverFixture({
			admit: () => {
				checks += 1;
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
		assert.equal(checks, 0);
		assert.equal((await handle(makeReportRequest())).status, 204);
		assert.equal(checks, 1);
	});
});

describe("Rate-limit admission and bucket isolation", () => {
	const REPORT = {
		level: "error",
		category: "recipe-print",
		page: "/recipes/meals/",
	};

	it("derives deterministic, distinct bucket keys per scope without leaking secrets or visitor headers", async () => {
		const calls: [
			string,
			{
				headers: Record<string, string>;
				rateLimitKey: string;
				timeout: number;
			},
		][] = [];
		const admit = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit: (
				id: string,
				options: {
					headers: Record<string, string>;
					rateLimitKey: string;
					timeout: number;
				},
			) => {
				calls.push([id, options]);
				return Promise.resolve({ rateLimited: false });
			},
		});

		assert.equal(await admit(REPORT), "allow");
		assert.equal(await admit(REPORT), "allow");
		assert.equal(await admit({ ...REPORT, page: "/privacy/" }), "allow");

		assert.equal(calls.length, 6);
		const [
			firstIngest,
			firstDup,
			secondIngest,
			secondDup,
			otherIngest,
			otherDup,
		] = calls;
		assert.equal(firstIngest?.[0], "client-error-ingestion");
		assert.equal(firstDup?.[0], "client-error-duplicate");
		assert.deepEqual(firstIngest?.[1].headers, { host: "www.jsolly.com" });
		assert.deepEqual(firstDup?.[1].headers, { host: "www.jsolly.com" });
		assert.equal(firstIngest?.[1].timeout, 500);
		assert.equal(firstDup?.[1].timeout, 500);

		// Deterministic across identical reports, distinct across scopes and pages, never exposing raw secret.
		assert.equal(firstIngest?.[1].rateLimitKey, secondIngest?.[1].rateLimitKey);
		assert.equal(firstDup?.[1].rateLimitKey, secondDup?.[1].rateLimitKey);
		assert.equal(firstIngest?.[1].rateLimitKey, otherIngest?.[1].rateLimitKey);
		assert.notEqual(firstIngest?.[1].rateLimitKey, firstDup?.[1].rateLimitKey);
		assert.notEqual(firstDup?.[1].rateLimitKey, otherDup?.[1].rateLimitKey);
		for (const [, opts] of calls) {
			assert.match(opts.rateLimitKey, /^[0-9a-f]{64}$/u);
			assert.equal(opts.rateLimitKey.includes(BUCKET_SECRET), false);
		}

		const outgoing: { url: string | URL | Request; headers: Headers }[] = [];
		await withQuarantinedFirewallFetch(
			(url, init) => {
				outgoing.push({ url, headers: new Headers(init?.headers) });
				return Promise.resolve(new Response(null, { status: 204 }));
			},
			async () => {
				const realAdmission = createClientErrorAdmission({
					checkRateLimit: realCheckRateLimit,
					bucketSecret: BUCKET_SECRET,
				});
				assert.equal(await realAdmission(REPORT), "allow");
			},
		);
		assert.equal(outgoing.length, 2);
		for (const { url, headers } of outgoing) {
			assert.equal(new URL(String(url)).host, "www.jsolly.com");
			assert.equal(
				[...headers.values()].some((value) => value.includes(BUCKET_SECRET)),
				false,
			);
			assert.equal(headers.get("x-real-ip"), "");
			assert.equal(headers.get("cookie"), null);
		}
	});

	it("short-circuits exhausted ingestion budgets, identifies duplicates, and skips duplicate checks for probes", async () => {
		const limitedCalls: string[] = [];
		const limited = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit: (id: string) => {
				limitedCalls.push(id);
				return Promise.resolve({ rateLimited: true });
			},
		});
		assert.equal(await limited(REPORT), "limited");
		assert.deepEqual(limitedCalls, ["client-error-ingestion"]);

		const duplicate = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit: (id: string) =>
				Promise.resolve({ rateLimited: id === "client-error-duplicate" }),
		});
		assert.equal(await duplicate(REPORT), "duplicate");

		const probeCalls: string[] = [];
		const probeAdmit = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit: (id: string) => {
				probeCalls.push(id);
				return Promise.resolve({ rateLimited: false });
			},
		});
		assert.equal(
			await probeAdmit({
				level: "info",
				category: "forwarding-probe",
				page: "/",
			}),
			"allow",
		);
		assert.deepEqual(probeCalls, ["client-error-ingestion"]);
	});

	it("fails closed on missing secrets, missing rules, firewall blocks, and limiter exceptions without leaking details", async () => {
		const { errors: limiterErrors } = await captureQuarantinedConsoleErrors(
			async () => {
				for (const failureAt of [
					"client-error-ingestion",
					"client-error-duplicate",
				]) {
					for (const error of ["not-found", "blocked", "throw"]) {
						const admit = createClientErrorAdmission({
							bucketSecret: BUCKET_SECRET,
							checkRateLimit: (id: string) => {
								if (id !== failureAt) {
									return Promise.resolve({ rateLimited: false });
								}
								if (error === "throw") {
									throw new Error("private provider detail");
								}
								return Promise.resolve({ rateLimited: false, error });
							},
						});
						// biome-ignore lint/performance/noAwaitInLoops: testing each failure mode independently
						assert.equal(await admit(REPORT), "unavailable");
					}
				}
			},
		);
		assert.equal(limiterErrors.length, 6);
		for (const [line] of limiterErrors) {
			const entry = JSON.parse(String(line));
			assert.equal(entry.event, "client-error-admission-unavailable");
			assert.equal(String(line).includes("private provider detail"), false);
		}

		let checks = 0;
		const countCheck = () => {
			checks += 1;
			return Promise.resolve({ rateLimited: false });
		};
		const { errors: secretErrors } = await captureQuarantinedConsoleErrors(
			async () => {
				for (const bucketSecret of [undefined, "", "short"]) {
					const admit = createClientErrorAdmission({
						bucketSecret,
						checkRateLimit: countCheck,
					});
					// biome-ignore lint/performance/noAwaitInLoops: checking each invalid secret value
					assert.equal(await admit(REPORT), "unavailable");
				}
			},
		);
		assert.equal(checks, 0);
		assert.equal(secretErrors.length, 3);
		assert.equal(
			JSON.parse(String(secretErrors[0]?.[0])).reason,
			"missing-or-short-bucket-secret",
		);
	});
});

describe("CloudWatch Logs sink and production client bounds", () => {
	const REPORT = {
		level: "error",
		category: "recipe-update",
		page: "/recipes/",
		message: "A recipe app update failed.",
		causeName: undefined,
		causeMessage: undefined,
	};

	it("formats structured error, classified registration, and info probe lines while rejecting unknown levels", () => {
		assert.deepEqual(JSON.parse(clientErrorLogLine(REPORT)), {
			level: "error",
			message: "Client error reported on /recipes/",
			context: { category: "recipe-update", page: "/recipes/" },
			error: { name: "recipe-update", message: "A recipe app update failed." },
		});

		assert.deepEqual(
			JSON.parse(
				clientErrorLogLine({
					level: "error",
					category: "recipe-update-registration",
					page: "/recipes/meals/",
					message: "Recipe offline registration failed.",
					causeName: "TypeError",
					causeMessage: "Service worker script returned HTTP 404.",
				}),
			),
			{
				level: "error",
				message: "Client error reported on /recipes/meals/",
				context: {
					category: "recipe-update-registration",
					page: "/recipes/meals/",
					causeName: "TypeError",
					causeMessage: "Service worker script returned HTTP 404.",
				},
				error: {
					name: "recipe-update-registration",
					message:
						"Recipe offline registration failed. TypeError: Service worker script returned HTTP 404.",
				},
			},
		);

		assert.deepEqual(
			JSON.parse(
				clientErrorLogLine({
					level: "info",
					category: "forwarding-probe",
					page: "/",
					message: "Production smoke verified client-error forwarding.",
					causeName: undefined,
					causeMessage: undefined,
				}),
			),
			{
				level: "info",
				message: "Production smoke verified client-error forwarding.",
				context: { category: "forwarding-probe", page: "/" },
			},
		);

		for (const level of [undefined, "warn", "ERROR"]) {
			assert.throws(() => clientErrorLogLine({ ...REPORT, level }), {
				name: "TypeError",
			});
		}
	});

	it("sends PutLogEventsCommand, surfaces missing log groups and rejected events, and enforces write deadlines", async () => {
		const sent: unknown[] = [];
		const record = createCloudWatchRecorder({
			client: {
				send: (command: unknown) => {
					sent.push(command);
					return Promise.resolve({});
				},
			},
			now: () => 1793434246210,
		});
		await record(REPORT);
		assert.equal(sent.length, 1);
		assert.ok(sent[0] instanceof PutLogEventsCommand);
		assert.deepEqual(sent[0].input, {
			logGroupName: CLIENT_ERROR_LOG.logGroupName,
			logStreamName: CLIENT_ERROR_LOG.logStreamName,
			logEvents: [
				{ timestamp: 1793434246210, message: clientErrorLogLine(REPORT) },
			],
		});

		const missing = new ResourceNotFoundException({
			message: "The specified log group does not exist.",
			$metadata: { httpStatusCode: 400 },
		});
		const missingRecord = createCloudWatchRecorder({
			client: { send: () => Promise.reject(missing) },
		});
		await assert.rejects(missingRecord(REPORT), {
			name: "ResourceNotFoundException",
		});

		const rejectedRecord = createCloudWatchRecorder({
			client: {
				send: () =>
					Promise.resolve({
						rejectedLogEventsInfo: { tooOldLogEventEndIndex: 0 },
					}),
			},
		});
		await assert.rejects(rejectedRecord(REPORT), {
			name: "ClientErrorEventRejected",
		});

		let signal: AbortSignal | undefined;
		const stalledRecord = createCloudWatchRecorder({
			client: {
				send: (_command: unknown, options: { abortSignal: AbortSignal }) => {
					signal = options.abortSignal;
					return NEVER_SETTLES();
				},
			},
			deadlineMs: 20,
		});
		await assert.rejects(stalledRecord(REPORT), {
			name: "ClientErrorForwardTimeout",
		});
		assert.equal(signal?.aborted, true);

		await withQuarantinedFakeTimers(async () => {
			const syncThrowRecord = createCloudWatchRecorder({
				client: {
					send: () => {
						throw new TypeError("send threw synchronously");
					},
				},
			});
			await assert.rejects(syncThrowRecord(REPORT), { name: "TypeError" });
			assert.equal(vi.getTimerCount(), 0);
		});
	});

	it("configures productionClient with the federated role, region, single write attempt, and bounded timeouts", async () => {
		const requested: unknown[] = [];
		const client = productionClient({
			credentialsProvider: (options: unknown) => {
				requested.push(options);
				return () =>
					Promise.reject(
						new Error("credentials provider not called by this test"),
					);
			},
		});
		assert.equal(requested.length, 1);
		assert.deepEqual(requested[0], {
			roleArn: CLIENT_ERROR_LOG.roleArn,
			clientConfig: {
				region: CLIENT_ERROR_LOG.region,
				maxAttempts: 2,
				requestHandler: {
					connectionTimeout: 1000,
					requestTimeout: 2000,
					throwOnRequestTimeout: true,
				},
			},
		});

		const { requestHandler } = client.config;
		assert.ok(hasConfigProvider(requestHandler));
		const inspected = await inspectQuarantinedAwsClientConfig({
			config: {
				region: () => client.config.region(),
				maxAttempts: () => client.config.maxAttempts(),
				credentials: () => client.config.credentials(),
				requestHandler,
			},
		});
		assert.deepEqual(inspected, {
			region: CLIENT_ERROR_LOG.region,
			maxAttempts: 1,
			connectionTimeout: 1000,
			requestTimeout: 2000,
		});
		await assert.rejects(client.config.credentials(), PROVIDER_NOT_CALLED);
	});
});

describe("End-to-end client error pipeline", () => {
	it("flows a browser failure through handler, admission, and CloudWatch sink and deduplicates repeat reports", async () => {
		const sentCommands: PutLogEventsCommand[] = [];
		const seenBuckets = new Set<string>();
		const admit = createClientErrorAdmission({
			bucketSecret: BUCKET_SECRET,
			checkRateLimit: (id: string, options: { rateLimitKey: string }) => {
				if (id === "client-error-duplicate") {
					if (seenBuckets.has(options.rateLimitKey)) {
						return Promise.resolve({ rateLimited: true });
					}
					seenBuckets.add(options.rateLimitKey);
				}
				return Promise.resolve({ rateLimited: false });
			},
		});
		const record = createCloudWatchRecorder({
			client: {
				send: (sentCommand: PutLogEventsCommand) => {
					sentCommands.push(sentCommand);
					return Promise.resolve({});
				},
			},
			now: () => 1793434246210,
		});
		const handle = createClientErrorHandler({
			paths: new Set(["/recipes/meals/"]),
			admit,
			record,
			logFailure: () => {
				throw new Error("unexpected pipeline forward failure");
			},
		});

		const makeReporter = () =>
			createErrorReporter({
				location: () =>
					urlLocation(
						"https://www.jsolly.com/recipes/meals/?filter=secret#top",
					),
				fetcher: (url: string, options: RequestInit) => {
					const headers = new Headers(options.headers);
					headers.set("Origin", ORIGIN);
					return handle(
						new Request(new URL(url, ORIGIN), {
							...options,
							headers,
						}),
					);
				},
			});

		// First page load reports and forwards one CloudWatch log event.
		await makeReporter()("recipe-print");
		// A second page load hitting the same error is deduplicated by admission with 204 and no second CloudWatch write.
		await makeReporter()("recipe-print");

		assert.equal(sentCommands.length, 1);
		const [command] = sentCommands;
		assert.ok(command instanceof PutLogEventsCommand);
		assert.equal(command.input.logGroupName, CLIENT_ERROR_LOG.logGroupName);
		assert.equal(command.input.logStreamName, CLIENT_ERROR_LOG.logStreamName);
		const [event] = command.input.logEvents ?? [];
		assert.equal(event?.timestamp, 1793434246210);
		assert.deepEqual(JSON.parse(event?.message ?? ""), {
			level: "error",
			message: "Client error reported on /recipes/meals/",
			context: { category: "recipe-print", page: "/recipes/meals/" },
			error: { name: "recipe-print", message: "Recipe printing failed." },
		});
	});
});
