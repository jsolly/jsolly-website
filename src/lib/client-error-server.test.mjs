import assert from "node:assert/strict";
import { it } from "vitest";
import { createClientErrorHandler } from "./client-error-server.mjs";

const ORIGIN = "https://www.jsolly.com";
const REPORT = { category: "recipe-print", page: "/recipes/meals/" };
const HEADERS = { Origin: ORIGIN, "Content-Type": "application/json" };
const CREDENTIAL_DETAIL = /secret credential detail/u;

function fixture({ record, admit = async () => "allow" } = {}) {
	const logs = [];
	const failures = [];
	return {
		logs,
		failures,
		handle: createClientErrorHandler({
			paths: new Set(["/", "/recipes/meals/", "/privacy/"]),
			admit,
			record: record ?? (async (report) => logs.push(report)),
			logFailure: (value) => failures.push(value),
		}),
	};
}
const request = (body = JSON.stringify(REPORT), headers = HEADERS) =>
	new Request(`${ORIGIN}/api/client-error/`, { method: "POST", headers, body });

it("accepts a fixed category on a published path and records only the allowed fields", async () => {
	const { handle, logs, failures } = fixture();
	const response = await handle(request());
	assert.equal(response.status, 204);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.deepEqual(logs, [
		{
			level: "error",
			category: "recipe-print",
			page: "/recipes/meals/",
			message: "Recipe printing failed.",
		},
	]);
	assert.deepEqual(failures, []);
	assert.equal(await response.text(), "");
});

it("answers 502 and logs the validated report with the error's name and status but not its message", async () => {
	const failure = new Error("secret credential detail");
	failure.name = "AccessDeniedException";
	failure.$metadata = { httpStatusCode: 400 };
	const { handle, failures } = fixture({
		record: () => Promise.reject(failure),
	});
	const response = await handle(request());
	assert.equal(response.status, 502);
	assert.equal(await response.text(), "");
	assert.deepEqual(failures.map(JSON.parse), [
		{
			event: "client-error-forward-failed",
			category: "recipe-print",
			page: "/recipes/meals/",
			message: "Recipe printing failed.",
			error: "AccessDeniedException",
			status: 400,
		},
	]);
	assert.doesNotMatch(failures.join(""), CREDENTIAL_DETAIL);
});

it("records each fixed recipe-update phase with only its fixed text and published path", async () => {
	const cases = [
		["recipe-update-download", "A recipe app download failed."],
		["recipe-update-version", "A recipe worker version could not be verified."],
		["recipe-update-check", "A recipe app update check failed."],
		["recipe-update-activation", "A recipe app update could not be applied."],
		[
			"recipe-update-library",
			"The recipe library update could not be checked.",
		],
	];
	await Promise.all(
		cases.map(async ([category, message]) => {
			const { handle, logs, failures } = fixture();
			const response = await handle(
				request(JSON.stringify({ category, page: REPORT.page })),
			);
			assert.equal(response.status, 204);
			assert.deepEqual(logs, [
				{ level: "error", category, page: REPORT.page, message },
			]);
			assert.deepEqual(failures, []);
		}),
	);
});

it("drops an opaque recipe registration report without writing or consuming admission", async () => {
	let checks = 0;
	const { handle, logs, failures } = fixture({
		admit: () => {
			checks += 1;
			return Promise.resolve("allow");
		},
	});
	const response = await handle(
		request(
			JSON.stringify({
				category: "recipe-update-registration",
				page: REPORT.page,
			}),
		),
	);
	assert.equal(response.status, 204);
	assert.equal(await response.text(), "");
	assert.deepEqual(logs, []);
	assert.deepEqual(failures, []);
	assert.equal(checks, 0);
});

it("records a classified recipe registration failure with its cause and no visitor text", async () => {
	const { handle, logs } = fixture();
	const response = await handle(
		request(
			JSON.stringify({
				category: "recipe-update-registration",
				page: REPORT.page,
				causeName: "TypeError",
				causeCode: "http:404",
			}),
		),
	);
	assert.equal(response.status, 204);
	assert.deepEqual(logs, [
		{
			level: "error",
			category: "recipe-update-registration",
			page: REPORT.page,
			message: "Recipe offline registration failed.",
			causeName: "TypeError",
			causeMessage: "Service worker script returned HTTP 404.",
		},
	]);
});

it("rejects a registration report whose cause is not a canonical sentence", async () => {
	const { handle, logs, failures } = fixture();
	const response = await handle(
		request(
			JSON.stringify({
				category: "recipe-update-registration",
				page: REPORT.page,
				causeName: "TypeError",
				causeCode: "private diagnostic exception text",
			}),
		),
	);
	assert.equal(response.status, 400);
	assert.deepEqual(logs, []);
	assert.deepEqual(failures, []);
	assert.equal(await response.text(), "");
});

it("logs a failed registration forward with the validated cause and not the provider message", async () => {
	const failure = new Error("secret credential detail");
	failure.name = "AccessDeniedException";
	failure.$metadata = { httpStatusCode: 400 };
	const { handle, failures } = fixture({
		record: () => Promise.reject(failure),
	});
	const response = await handle(
		request(
			JSON.stringify({
				category: "recipe-update-registration",
				page: REPORT.page,
				causeName: "TypeError",
				causeCode: "evaluation",
			}),
		),
	);
	assert.equal(response.status, 502);
	assert.deepEqual(failures.map(JSON.parse), [
		{
			event: "client-error-forward-failed",
			category: "recipe-update-registration",
			page: REPORT.page,
			message: "Recipe offline registration failed.",
			causeName: "TypeError",
			causeMessage: "Service worker script evaluation failed.",
			error: "AccessDeniedException",
			status: 400,
		},
	]);
	assert.doesNotMatch(failures.join(""), CREDENTIAL_DETAIL);
});

it("logs a transport failure's code, since its name alone is the generic Error", async () => {
	const reset = Object.assign(new Error("socket hang up"), {
		code: "ECONNRESET",
	});
	const { handle, failures } = fixture({ record: () => Promise.reject(reset) });
	assert.equal((await handle(request())).status, 502);
	const [failure] = failures.map(JSON.parse);
	assert.equal(failure.error, "Error");
	assert.equal(failure.code, "ECONNRESET");
});

it("records the production smoke's forwarding probe at info level, never as an error", async () => {
	const { handle, logs } = fixture();
	const response = await handle(
		request(JSON.stringify({ category: "forwarding-probe", page: "/" })),
	);
	assert.equal(response.status, 204);
	assert.deepEqual(logs, [
		{
			level: "info",
			category: "forwarding-probe",
			page: "/",
			message: "Production smoke verified client-error forwarding.",
		},
	]);
});

it("logs a failed forwarding probe as a forward failure, without the probe's info level", async () => {
	const { handle, failures } = fixture({
		record: () =>
			Promise.reject(
				Object.assign(new Error("denied"), {
					name: "InvalidIdentityTokenException",
				}),
			),
	});
	const response = await handle(
		request(JSON.stringify({ category: "forwarding-probe", page: "/" })),
	);
	assert.equal(response.status, 502);
	assert.deepEqual(failures.map(JSON.parse), [
		{
			event: "client-error-forward-failed",
			category: "forwarding-probe",
			page: "/",
			message: "Production smoke verified client-error forwarding.",
			error: "InvalidIdentityTokenException",
		},
	]);
});

it("rejects missing, cross-origin, or noncanonical origins without logging", async () => {
	const { handle, logs } = fixture();
	const responses = await Promise.all([
		handle(request(undefined, { "Content-Type": "application/json" })),
		handle(
			request(undefined, { ...HEADERS, Origin: "https://elsewhere.example" }),
		),
		handle(
			new Request("https://preview.example/api/client-error/", {
				method: "POST",
				headers: HEADERS,
				body: JSON.stringify(REPORT),
			}),
		),
	]);
	assert.deepEqual(
		responses.map((response) => response.status),
		[403, 403, 403],
	);
	assert.deepEqual(logs, []);
});

it("rejects GET and non-JSON submission types", async () => {
	const { handle, logs } = fixture();
	const get = await handle(new Request(`${ORIGIN}/api/client-error/`));
	assert.equal(get.status, 405);
	assert.equal(get.headers.get("allow"), "POST");
	const text = await handle(
		request(undefined, { ...HEADERS, "Content-Type": "text/plain" }),
	);
	assert.equal(text.status, 415);
	assert.deepEqual(logs, []);
});

it("rejects extra fields, unknown categories, and non-object JSON without logging raw input", async () => {
	const { handle, logs } = fixture();
	const bodies = [
		{ ...REPORT, message: "secret form text" },
		{ ...REPORT, stack: "private stack trace" },
		{ ...REPORT, category: "secret form text" },
		{ ...REPORT, category: "__proto__" },
		{ page: REPORT.page },
		null,
		[],
		"secret form text",
	];
	const responses = await Promise.all(
		bodies.map((body) => handle(request(JSON.stringify(body)))),
	);
	assert.deepEqual(
		responses.map((response) => response.status),
		bodies.map(() => 400),
	);
	assert.deepEqual(logs, []);
});

it("rejects arbitrary paths, query strings, fragments and encoded variants", async () => {
	const { handle, logs } = fixture();
	const pages = [
		"/private-name/",
		"/recipes/meals/?q=secret",
		"/recipes/meals/#secret",
		"/recipes/%6deals/",
		"https://www.jsolly.com/privacy/",
	];
	const responses = await Promise.all(
		pages.map((page) => handle(request(JSON.stringify({ ...REPORT, page })))),
	);
	assert.deepEqual(
		responses.map((response) => response.status),
		pages.map(() => 400),
	);
	assert.deepEqual(logs, []);
});

it("bounds the streamed body even without a Content-Length header", async () => {
	const { handle, logs } = fixture();
	const response = await handle(
		request(JSON.stringify({ ...REPORT, message: "x".repeat(600) })),
	);
	assert.equal(response.status, 413);
	assert.deepEqual(logs, []);
});

it("rejects excessive declared body size before parsing", async () => {
	const { handle, logs } = fixture();
	const response = await handle(
		request(undefined, { ...HEADERS, "Content-Length": "513" }),
	);
	assert.equal(response.status, 413);
	assert.deepEqual(logs, []);
});

it("rejects malformed JSON and invalid UTF-8 without echoing or logging it", async () => {
	const { handle, logs } = fixture();
	const responses = await Promise.all([
		handle(request("secret text")),
		handle(request(new Uint8Array([255]))),
	]);
	assert.deepEqual(
		responses.map((response) => response.status),
		[400, 400],
	);
	assert.deepEqual(
		await Promise.all(responses.map((response) => response.text())),
		["", ""],
	);
	assert.deepEqual(logs, []);
});

it("does not write or log rejected and duplicate reports, and tells clients when to retry", async () => {
	for (const [decision, status] of [
		["limited", 429],
		["duplicate", 204],
		["unavailable", 503],
	]) {
		const { handle, logs, failures } = fixture({ admit: async () => decision });
		// biome-ignore lint/performance/noAwaitInLoops: Sequential assertions identify the admission decision under test.
		const response = await handle(request());
		assert.equal(response.status, status);
		assert.equal(
			response.headers.get("retry-after"),
			status === 204 ? null : "60",
		);
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.deepEqual(logs, []);
		assert.deepEqual(failures, []);
	}
});

it("validates reports before consuming the shared budget", async () => {
	let checks = 0;
	const { handle } = fixture({
		admit: () => {
			checks++;
			return Promise.resolve("allow");
		},
	});
	assert.equal(
		(await handle(request(JSON.stringify({ category: "unknown", page: "/" }))))
			.status,
		400,
	);
	assert.equal(checks, 0);
	assert.equal((await handle(request())).status, 204);
	assert.equal(checks, 1);
});
