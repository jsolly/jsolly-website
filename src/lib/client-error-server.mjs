import { readRegistrationCause } from "../components/recipes/recipe-registration-report.mjs";
import {
	ERROR_CATEGORIES,
	ERROR_REPORT_ORIGIN,
	FORWARDING_PROBE,
} from "./error-categories.mjs";

// Every category the receiver accepts, with its fixed level and text: the browser's
// error vocabulary, plus the production smoke's forwarding probe at info level.
const ACCEPTED_REPORTS = Object.freeze({
	...Object.fromEntries(
		Object.entries(ERROR_CATEGORIES).map(([category, message]) => [
			category,
			{ level: "error", message },
		]),
	),
	[FORWARDING_PROBE.category]: {
		level: "info",
		message: FORWARDING_PROBE.message,
	},
});

const MAX_BYTES = 512;
const JSON_TYPE = /^application\/json(?:;\s*charset=utf-8)?$/iu;
const BYTE_LENGTH = /^\d+$/u;
const HEADERS = {
	"Cache-Control": "no-store",
	"X-Robots-Tag": "noindex",
};

async function boundedJSON(request) {
	if (!request.body) throw new Error("Missing report");
	const reader = request.body.getReader();
	let bytes = 0;
	const chunks = [];
	try {
		// biome-ignore lint/suspicious/noUnnecessaryConditions: the request reader's done flag terminates this streaming loop.
		while (true) {
			// biome-ignore lint/performance/noAwaitInLoops: consume the request stream in order with a strict byte budget.
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > MAX_BYTES) {
				await reader.cancel();
				throw new Error("Report too large");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const body = new Uint8Array(bytes);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
}

/**
 * Only deployment-owned page routes and fixed categories may enter logs.
 * `record` forwards an accepted report; a failure answers 502 and is logged
 * here, so a broken forwarding path stays visible in the function's logs.
 */
export function createClientErrorHandler({
	paths,
	admit,
	record,
	logFailure = console.error,
}) {
	return async (request) => {
		const response = (status, extra = {}) =>
			new Response(null, { status, headers: { ...HEADERS, ...extra } });
		if (request.method !== "POST") return response(405, { Allow: "POST" });
		if (
			new URL(request.url).origin !== ERROR_REPORT_ORIGIN ||
			request.headers.get("origin") !== ERROR_REPORT_ORIGIN
		)
			return response(403);
		if (!JSON_TYPE.test(request.headers.get("content-type") ?? ""))
			return response(415);
		const length = request.headers.get("content-length");
		if (length && (!BYTE_LENGTH.test(length) || Number(length) > MAX_BYTES))
			return response(413);
		let value;
		try {
			value = await boundedJSON(request);
		} catch (error) {
			if (error instanceof Error && error.message === "Report too large") {
				return response(413);
			}
			return response(400);
		}
		if (
			!value ||
			typeof value !== "object" ||
			Array.isArray(value) ||
			!Object.hasOwn(value, "category") ||
			!Object.hasOwn(value, "page") ||
			typeof value.category !== "string" ||
			!Object.hasOwn(ACCEPTED_REPORTS, value.category) ||
			typeof value.page !== "string" ||
			!paths.has(value.page)
		)
			return response(400);
		// Legacy registration reports carry no browser cause. Acknowledge them
		// without a log so an older page cannot keep the error alarm flapping.
		const cause = readRegistrationCause(value);
		if (cause === "invalid") return response(400);
		if (cause === "legacy") return response(204);
		const { level, message } = ACCEPTED_REPORTS[value.category];
		const report = {
			level,
			category: value.category,
			page: value.page,
			message,
			...(cause ? { causeName: cause.name, causeMessage: cause.message } : {}),
		};
		const admission = await admit(report);
		if (admission === "limited") return response(429, { "Retry-After": "60" });
		if (admission === "duplicate") return response(204);
		if (admission !== "allow") return response(503, { "Retry-After": "60" });
		try {
			await record(report);
		} catch (error) {
			const { name, code, $metadata } = error instanceof Error ? error : {};
			logFailure(
				JSON.stringify({
					// A failed forward is an error whatever the report's own level.
					event: "client-error-forward-failed",
					category: report.category,
					page: report.page,
					message: report.message,
					...(report.causeName
						? {
								causeName: report.causeName,
								causeMessage: report.causeMessage,
							}
						: {}),
					// Name, code and HTTP status identify the failure without its message,
					// which can carry provider detail.
					error: name ?? "Unknown error",
					code: typeof code === "string" ? code : undefined,
					status: $metadata?.httpStatusCode,
				}),
			);
			return response(502);
		}
		return response(204);
	};
}
