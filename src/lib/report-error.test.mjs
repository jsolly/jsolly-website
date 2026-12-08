import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { ERROR_CATEGORIES, FORWARDING_PROBE } from "./error-categories.mjs";
import { installErrorReporting } from "./report-error.mjs";
import { createErrorReporter } from "./report-error-client.mjs";

it("sends only category and pathname, omitting cookies, referrer, query and fragment", async () => {
	const calls = [];
	const report = createErrorReporter({
		location: () =>
			new URL("https://www.jsolly.com/recipes/meals/?searched=private#private"),
		fetcher: (...args) => {
			calls.push(args);
			return Promise.resolve(new Response(null, { status: 204 }));
		},
	});
	await report("recipe-print");
	assert.equal(calls.length, 1);
	const [url, options] = calls[0];
	assert.equal(url, "/api/client-error/");
	assert.deepEqual(JSON.parse(options.body), {
		category: "recipe-print",
		page: "/recipes/meals/",
	});
	assert.equal(options.credentials, "omit");
	assert.equal(options.referrerPolicy, "no-referrer");
	assert.equal(options.redirect, "error");
	assert.equal(options.cache, "no-store");
	assert.equal(options.method, "POST");
	assert.ok(options.signal instanceof AbortSignal);
});

it("deduplicates categories and caps attempts at three per page load without durable state", async () => {
	const calls = [];
	const report = createErrorReporter({
		location: () => new URL("https://www.jsolly.com/"),
		fetcher: (_url, options) => {
			calls.push(JSON.parse(options.body));
			return Promise.resolve(new Response(null, { status: 204 }));
		},
	});
	await report("recipe-print");
	await report("recipe-print");
	await report("recipe-share");
	await report("recipe-copy");
	await report("client-runtime");
	assert.deepEqual(
		calls.map((call) => call.category),
		["recipe-print", "recipe-share", "recipe-copy"],
	);
});

it("contains failed reporting and emits one sanitized local error per reporter", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		await Promise.all(
			[
				() => Promise.reject(new Error("private network detail")),
				() =>
					Promise.resolve(
						new Response("private endpoint detail", { status: 503 }),
					),
			].map(async (fetcher) => {
				const report = createErrorReporter({
					location: () => new URL("https://www.jsolly.com/"),
					fetcher,
				});
				await assert.doesNotReject(report("recipe-print"));
				await assert.doesNotReject(report("recipe-share"));
			}),
		);
		const browser = createErrorReporter({
			location: () => {
				throw new Error("private browser detail");
			},
		});
		await assert.doesNotReject(browser("recipe-print"));
		await assert.doesNotReject(browser("recipe-share"));
		assert.equal(errors.mock.calls.length, 3);
		for (const call of errors.mock.calls) {
			assert.deepEqual(call, [
				"Client error reporting failed; reports may not reach monitoring.",
			]);
		}
	} finally {
		errors.mockRestore();
	}
});

it("shares one recipe-update attempt across phases while preserving the three-report limit", async () => {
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
			const calls = [];
			const report = createErrorReporter({
				location: () => new URL("https://www.jsolly.com/recipes/"),
				fetcher: (_url, options) => {
					calls.push(JSON.parse(options.body));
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

it("does not send unknown categories or requests from local and Preview builds", async () => {
	const calls = [];
	const fetcher = (...args) => {
		calls.push(args);
		return Promise.resolve(new Response(null, { status: 204 }));
	};
	await createErrorReporter({
		location: () => new URL("http://localhost:4321/"),
		fetcher,
	})("recipe-print");
	await createErrorReporter({
		location: () => new URL("https://preview.example/"),
		fetcher,
	})("recipe-print");
	await createErrorReporter({
		location: () => new URL("https://www.jsolly.com/"),
		fetcher,
	})("private exception message");
	assert.deepEqual(calls, []);
});

it("sends a classified registration cause and drops an unacceptable one", async () => {
	const calls = [];
	const report = createErrorReporter({
		location: () => new URL("https://www.jsolly.com/recipes/meals/"),
		fetcher: (_url, options) => {
			calls.push(JSON.parse(options.body));
			return Promise.resolve(new Response(null, { status: 204 }));
		},
	});
	const http = new Error(
		"Failed to register a ServiceWorker for scope ('https://www.jsolly.com/recipes/') with script ('https://www.jsolly.com/recipes/service-worker.js'): A bad HTTP response code (404) was received when fetching the script.",
	);
	http.name = "TypeError";
	const denied = new Error(
		"Failed to register a ServiceWorker: The user denied permission to use Service Worker.",
	);
	denied.name = "SecurityError";
	await report("recipe-update-registration", denied);
	await report("recipe-update-registration", http);
	await report("recipe-print", http);
	assert.deepEqual(calls, [
		{
			category: "recipe-update-registration",
			page: "/recipes/meals/",
			causeName: "TypeError",
			causeCode: "http:404",
		},
	]);
	assert.equal(JSON.stringify(calls).includes("https://"), false);
});

it("a page load never emits the production smoke's forwarding probe", async () => {
	const calls = [];
	await createErrorReporter({
		location: () => new URL("https://www.jsolly.com/"),
		fetcher: (...args) => {
			calls.push(args);
			return Promise.resolve(new Response(null, { status: 204 }));
		},
	})(FORWARDING_PROBE.category);
	assert.deepEqual(calls, []);
	assert.equal(
		Object.hasOwn(ERROR_CATEGORIES, FORWARDING_PROBE.category),
		false,
	);
});

it("uncaught and handled hydration failures report only fixed categories", () => {
	const target = new EventTarget();
	const reports = [];
	const stop = installErrorReporting(target, (category) => {
		reports.push(category);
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
			detail: { error: "private hydration failure", componentUrl: "private" },
		}),
	);
	stop();
	target.dispatchEvent(new Event("error"));
	target.dispatchEvent(new Event("astro:hydration-error"));
	assert.deepEqual(reports, [
		"client-runtime",
		"client-async",
		"client-runtime",
	]);
});
