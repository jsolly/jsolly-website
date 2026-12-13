import { readRegistrationCause } from "../components/recipes/recipe-registration-report.mjs";
import {
	ERROR_CATEGORIES,
	ERROR_REPORT_ORIGIN,
	type ErrorCategory,
	FORWARDING_PROBE,
	isErrorCategory,
} from "./error-categories.js";
import type { Logger } from "./ports.js";

/** A classified recipe registration failure: its DOMException name and canonical sentence. */
interface RegistrationCause {
	readonly name: string;
	readonly message: string;
}

/**
 * A validated report: a fixed category with its fixed text and a published
 * page. Browser failures are errors; the production smoke's forwarding probe
 * is the one info report.
 */
export type ClientErrorReport =
	| {
			readonly level: "error";
			readonly category: ErrorCategory;
			readonly page: string;
			readonly message: string;
			readonly cause?: RegistrationCause;
	  }
	| {
			readonly level: "info";
			readonly category: typeof FORWARDING_PROBE.category;
			readonly page: string;
			readonly message: string;
	  };

/** What `admit` decides for a validated report. */
export type Admission = "allow" | "limited" | "duplicate" | "unavailable";

const MAX_BYTES = 512;
const JSON_TYPE = /^application\/json(?:;\s*charset=utf-8)?$/iu;
const BYTE_LENGTH = /^\d+$/u;
const HEADERS = Object.freeze({
	"Cache-Control": "no-store",
	"X-Robots-Tag": "noindex",
});
const RETRY_LATER = Object.freeze({ "Retry-After": "60" });

function respond(
	status: number,
	extra: Readonly<Record<string, string>> = {},
): Response {
	return new Response(null, { status, headers: { ...HEADERS, ...extra } });
}

/** The body's bytes, or null once they pass `MAX_BYTES`. */
async function readBounded(
	body: ReadableStream<Uint8Array>,
): Promise<Uint8Array | null> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (
			let chunk = await reader.read();
			!chunk.done;
			// biome-ignore lint/performance/noAwaitInLoops: consume the request stream in order with a strict byte budget.
			chunk = await reader.read()
		) {
			total += chunk.value.byteLength;
			if (total > MAX_BYTES) {
				await reader.cancel();
				return null;
			}
			chunks.push(chunk.value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** Strict UTF-8 JSON, or `undefined` for bytes that are not. */
function parseJSON(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return undefined;
	}
}

// The parsed body with its category and page, when it is an object that
// carries both as text.
function reportFields(body: unknown) {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return null;
	}
	if (!("category" in body && "page" in body)) return null;
	const { category, page } = body;
	return typeof category === "string" && typeof page === "string"
		? { body, category, page }
		: null;
}

function acceptedReport(
	category: string,
	page: string,
	cause: RegistrationCause | null,
): ClientErrorReport | null {
	if (category === FORWARDING_PROBE.category) {
		return { level: "info", category, page, message: FORWARDING_PROBE.message };
	}
	if (!isErrorCategory(category)) return null;
	const message = ERROR_CATEGORIES[category];
	return cause === null
		? { level: "error", category, page, message }
		: { level: "error", category, page, message, cause };
}

// The fields of a failed forward that identify it without its message, which
// can carry provider detail: name, string code and HTTP status.
function failureFields(error: unknown): Readonly<Record<string, unknown>> {
	if (!(error instanceof Error)) return { error: "Unknown error" };
	const code = "code" in error ? error.code : undefined;
	const metadata = "$metadata" in error ? error.$metadata : undefined;
	const status =
		typeof metadata === "object" &&
		metadata !== null &&
		"httpStatusCode" in metadata
			? metadata.httpStatusCode
			: undefined;
	return {
		error: error.name,
		...(typeof code === "string" ? { code } : {}),
		...(typeof status === "number" ? { status } : {}),
	};
}

/**
 * The receiver. Only deployment-owned page routes in `paths` and fixed
 * categories may enter logs; `admit` meters a validated report and `record`
 * writes it. A failed write answers 502 and one `log.error` line, so a broken
 * forwarding path stays visible in the function's logs.
 */
export function createClientErrorHandler({
	paths,
	admit,
	record,
	log,
}: {
	readonly paths: ReadonlySet<string>;
	readonly admit: (report: ClientErrorReport) => Promise<Admission>;
	readonly record: (report: ClientErrorReport) => Promise<void>;
	readonly log: Logger;
}): (request: Request) => Promise<Response> {
	return async (request) => {
		if (request.method !== "POST") return respond(405, { Allow: "POST" });
		if (
			new URL(request.url).origin !== ERROR_REPORT_ORIGIN ||
			request.headers.get("origin") !== ERROR_REPORT_ORIGIN
		) {
			return respond(403);
		}
		if (!JSON_TYPE.test(request.headers.get("content-type") ?? "")) {
			return respond(415);
		}
		const length = request.headers.get("content-length");
		if (
			length !== null &&
			(!BYTE_LENGTH.test(length) || Number(length) > MAX_BYTES)
		) {
			return respond(413);
		}
		if (request.body === null) return respond(400);
		let bytes: Uint8Array | null;
		try {
			bytes = await readBounded(request.body);
		} catch {
			// The client broke its own upload; there is no report to read.
			return respond(400);
		}
		if (bytes === null) return respond(413);
		const fields = reportFields(parseJSON(bytes));
		if (fields === null || !paths.has(fields.page)) return respond(400);
		// Older registration reports carry no browser cause. Acknowledge them
		// without a log so an older page cannot keep the error alarm flapping.
		const cause = readRegistrationCause(fields.body);
		if (cause === "invalid") return respond(400);
		if (cause === "legacy") return respond(204);
		const report = acceptedReport(fields.category, fields.page, cause);
		if (report === null) return respond(400);

		const admission = await admit(report);
		if (admission === "limited") return respond(429, RETRY_LATER);
		if (admission === "duplicate") return respond(204);
		if (admission === "unavailable") return respond(503, RETRY_LATER);
		try {
			await record(report);
		} catch (error) {
			log.error(
				JSON.stringify({
					// A failed forward is an error whatever the report's own level.
					event: "client-error-forward-failed",
					category: report.category,
					page: report.page,
					message: report.message,
					...(report.level === "error" && report.cause
						? {
								causeName: report.cause.name,
								causeMessage: report.cause.message,
							}
						: {}),
					...failureFields(error),
				}),
			);
			return respond(502);
		}
		return respond(204);
	};
}
