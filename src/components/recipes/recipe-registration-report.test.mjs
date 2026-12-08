import assert from "node:assert/strict";
import { it } from "vitest";
import {
	classifyRegistrationFailure,
	readRegistrationCause,
	registrationCauseMessage,
} from "./recipe-registration-report.mjs";

const CHROME =
	"Failed to register a ServiceWorker for scope ('https://www.jsolly.com/recipes/') with script ('https://www.jsolly.com/recipes/service-worker.js'): ";

function failure(name, message) {
	const error = new Error(message);
	error.name = name;
	return error;
}

const ONLINE = { online: true, userAgent: "Mozilla/5.0" };

it("does not report registration failures the browser raises for the environment", () => {
	const cases = [
		[
			"permission denied",
			failure(
				"SecurityError",
				`${CHROME}The user denied permission to use Service Worker.`,
			),
			ONLINE,
			"permission",
		],
		[
			"insecure context",
			failure("SecurityError", "The operation is insecure."),
			ONLINE,
			"insecure",
		],
		[
			"empty security error",
			failure("SecurityError", ""),
			ONLINE,
			"permission",
		],
		[
			"unsupported protocol",
			failure(
				"SecurityError",
				"Failed to register a ServiceWorker: The URL protocol of the current origin ('http://insecure.example') is not supported.",
			),
			ONLINE,
			"insecure",
		],
		[
			"firefox security name",
			failure("NS_ERROR_DOM_SECURITY_ERR", ""),
			ONLINE,
			"permission",
		],
		[
			"prerendered document",
			failure(
				"InvalidStateError",
				"Failed to register a ServiceWorker: The document is in an invalid state.",
			),
			ONLINE,
			"inactive-document",
		],
		[
			"navigation abort",
			failure("AbortError", "The operation was aborted."),
			ONLINE,
			"aborted",
		],
		[
			"storage quota",
			failure("QuotaExceededError", "Quota exceeded."),
			ONLINE,
			"quota",
		],
		[
			"unsupported api",
			failure("NotSupportedError", "The operation is not supported."),
			ONLINE,
			"unsupported",
		],
		[
			"missing register",
			failure(
				"TypeError",
				"Cannot read properties of null (reading 'register')",
			),
			ONLINE,
			"unsupported",
		],
		[
			"chrome offline fetch",
			failure(
				"TypeError",
				`${CHROME}An unknown error occurred when fetching the script.`,
			),
			{ online: false, userAgent: "Mozilla/5.0" },
			"network",
		],
		[
			"firefox network",
			failure("TypeError", "NetworkError when attempting to fetch resource."),
			ONLINE,
			"network",
		],
		[
			"safari load failed",
			failure(
				"TypeError",
				"Script https://www.jsolly.com/recipes/service-worker.js?secret=1 load failed",
			),
			ONLINE,
			"network",
		],
		[
			"disconnected",
			failure("TypeError", "net::ERR_INTERNET_DISCONNECTED"),
			ONLINE,
			"network",
		],
		[
			"offline with an unnamed type error",
			failure("TypeError", "private browser detail"),
			{ online: false, userAgent: "Mozilla/5.0" },
			"offline",
		],
		["empty type error", failure("TypeError", ""), ONLINE, "network"],
		[
			"network error name",
			failure("NetworkError", "private browser detail"),
			ONLINE,
			"network",
		],
	];
	for (const [label, error, environment, reason] of cases)
		assert.deepEqual(
			classifyRegistrationFailure(error, environment),
			{ report: false, reason },
			label,
		);
});

it("reports script and scope defects with the browser error name and a canonical message", () => {
	const cases = [
		[
			"http 404",
			failure(
				"TypeError",
				`${CHROME}A bad HTTP response code (404) was received when fetching the script.`,
			),
			{ online: false },
			"TypeError",
			"http:404",
			"Service worker script returned HTTP 404.",
		],
		[
			"http 503",
			failure(
				"TypeError",
				`${CHROME}A bad HTTP response code (503) was received when fetching the script.`,
			),
			ONLINE,
			"TypeError",
			"http:503",
			"Service worker script returned HTTP 503.",
		],
		[
			"redirect",
			failure(
				"TypeError",
				`${CHROME}The script resource is behind a redirect, which is disallowed.`,
			),
			ONLINE,
			"TypeError",
			"redirect",
			"Service worker script was redirected.",
		],
		[
			"mime type",
			failure(
				"TypeError",
				`${CHROME}The script has an unsupported MIME type ('text/html').`,
			),
			ONLINE,
			"TypeError",
			"mime:text/html",
			"Service worker script has an unsupported MIME type (text/html).",
		],
		[
			"mime parameters stay off the report",
			failure(
				"TypeError",
				`${CHROME}The script has an unsupported MIME type ('text/html; charset=utf-8').`,
			),
			ONLINE,
			"TypeError",
			"mime",
			"Service worker script has an unsupported MIME type.",
		],
		[
			"missing mime",
			failure("TypeError", `${CHROME}The script does not have a MIME type.`),
			ONLINE,
			"TypeError",
			"no-mime",
			"Service worker script has no MIME type.",
		],
		[
			"webkit mime",
			failure("SecurityError", "MIME Type is not a JavaScript MIME type"),
			ONLINE,
			"SecurityError",
			"mime",
			"Service worker script has an unsupported MIME type.",
		],
		[
			"evaluation",
			failure("TypeError", `${CHROME}ServiceWorker script evaluation failed`),
			ONLINE,
			"TypeError",
			"evaluation",
			"Service worker script evaluation failed.",
		],
		[
			"syntax",
			failure("SyntaxError", "Unexpected token '{'"),
			ONLINE,
			"SyntaxError",
			"evaluation",
			"Service worker script evaluation failed.",
		],
		[
			"tls",
			failure(
				"TypeError",
				`${CHROME}An SSL certificate error occurred when fetching the script.`,
			),
			ONLINE,
			"TypeError",
			"tls",
			"Service worker script fetch failed the TLS check.",
		],
		[
			"our scope check",
			failure("Error", "Unexpected recipe scope"),
			ONLINE,
			"Error",
			"scope",
			"Service worker scope was not /recipes/.",
		],
		[
			"webkit scope",
			failure(
				"SecurityError",
				"Scope URL should start with the given script URL",
			),
			ONLINE,
			"SecurityError",
			"scope",
			"Service worker scope was not /recipes/.",
		],
	];
	for (const [label, error, environment, name, code, sentence] of cases) {
		const outcome = classifyRegistrationFailure(error, environment);
		assert.deepEqual(outcome, { report: true, name, code }, label);
		assert.equal(
			registrationCauseMessage(outcome.name, outcome.code),
			sentence,
			label,
		);
		assert.equal(JSON.stringify(outcome).includes("private"), false, label);
		assert.equal(JSON.stringify(outcome).includes("https://"), false, label);
	}
});

it("reports an unrecognized failure by name without the browser sentence", () => {
	const detail = "private diagnostic exception text?token=secret";
	const outcome = classifyRegistrationFailure(
		failure("TypeError", detail),
		ONLINE,
	);
	assert.deepEqual(outcome, {
		report: true,
		name: "TypeError",
		code: "unrecognized",
	});
	assert.equal(
		registrationCauseMessage(outcome.name, outcome.code),
		"Unrecognized service worker registration failure.",
	);
	assert.equal(JSON.stringify(outcome).includes(detail), false);
	assert.equal(JSON.stringify(outcome).includes("secret"), false);
	assert.deepEqual(classifyRegistrationFailure("private throw", ONLINE), {
		report: true,
		name: "Error",
		code: "unrecognized",
	});
});

it("does not report registration failures from known crawlers", () => {
	const outcome = classifyRegistrationFailure(
		failure(
			"TypeError",
			`${CHROME}A bad HTTP response code (404) was received when fetching the script.`,
		),
		{
			online: true,
			userAgent:
				"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		},
	);
	assert.deepEqual(outcome, { report: false, reason: "crawler" });
});

it("accepts only canonical registration causes and drops opaque legacy reports", () => {
	const page = "/recipes/meals/";
	assert.equal(
		readRegistrationCause({
			category: "recipe-update-registration",
			page,
		}),
		"legacy",
	);
	assert.deepEqual(
		readRegistrationCause({
			category: "recipe-update-registration",
			page,
			causeName: "TypeError",
			causeCode: "http:404",
		}),
		{
			name: "TypeError",
			message: "Service worker script returned HTTP 404.",
		},
	);
	for (const value of [
		{
			category: "recipe-update-registration",
			page,
			causeName: "TypeError",
			causeCode: "Visit https://evil.example to fix this",
		},
		{
			category: "recipe-update-registration",
			page,
			causeName: "type error",
			causeCode: "http:404",
		},
		{
			category: "recipe-print",
			page,
			causeName: "TypeError",
			causeCode: "http:404",
		},
		{
			category: "recipe-update-registration",
			page,
			causeName: "TypeError",
			causeCode: "http:404",
			extra: "private",
		},
		{
			category: "recipe-update-registration",
			page,
			causeName: "TypeError",
			causeMessage: "Service worker script returned HTTP 404.",
		},
	])
		assert.equal(readRegistrationCause(value), "invalid");
	assert.equal(readRegistrationCause({ category: "recipe-print", page }), null);
	assert.equal(registrationCauseMessage("TypeError", "private text"), null);
});
