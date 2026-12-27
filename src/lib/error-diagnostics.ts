// Bounded diagnostic fields for a client-error report. The browser sanitizes
// them before they leave the device; the receiver accepts only values that
// already match these bounds. Query strings, fragments, cookies and form
// contents never belong here.

import { isReleaseId, type ReleaseId } from "./release-id.js";

/** A classified failure the log can name: the error's name and a short message. */
export interface ErrorDiagnostics {
	readonly causeName?: string;
	readonly causeMessage?: string;
	readonly source?: string;
	readonly line?: number;
	readonly column?: number;
	readonly release?: ReleaseId;
}

const MAX_CAUSE_MESSAGE = 180;
const MAX_SOURCE_LENGTH = 256;
const MAX_USER_AGENT = 256;
const MAX_LOCATION = 1_000_000;

const CAUSE_NAME = /^[A-Z][A-Za-z0-9_]{0,40}$/u;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;
const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/giu;
const AUTOMATED_CLIENT =
	/(?:claude-agent|headlesschrome|playwright|puppeteer|phantomjs|selenium|webdriver|curl\/|python-requests|go-http-client|node-fetch|\bundici\b)/iu;

/** Whether `value` contains a C0 control or DEL. */
function hasControl(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 32 || code === 127) return true;
	}
	return false;
}

/** The error name when it is a short identifier this log will store. */
export function causeNameOf(value: unknown): string | undefined {
	return typeof value === "string" && CAUSE_NAME.test(value)
		? value
		: undefined;
}

/**
 * A short message safe to store: URLs keep origin and path only, emails are
 * replaced, whitespace is collapsed, and the result is truncated.
 */
export function sanitizeCauseMessage(value: unknown): string | undefined {
	if (typeof value !== "string") return;
	const stripped = value
		.replace(URL_IN_TEXT, (url) => {
			try {
				const parsed = new URL(url);
				return `${parsed.origin}${parsed.pathname}`;
			} catch {
				return "[url]";
			}
		})
		.replace(EMAIL, "[email]")
		.replace(/\s+/gu, " ")
		.trim();
	if (stripped === "" || hasControl(stripped)) return;
	return stripped.slice(0, MAX_CAUSE_MESSAGE);
}

/** A same-origin script or page path with no query or fragment. */
export function sourcePathOf(
	filename: unknown,
	origin: string,
): string | undefined {
	if (typeof filename !== "string" || filename === "") return;
	try {
		const url = new URL(filename, origin);
		if (url.origin !== origin) return;
		const path = url.pathname;
		if (
			path.length === 0 ||
			path.length > MAX_SOURCE_LENGTH ||
			!path.startsWith("/") ||
			path.includes("..")
		)
			return;
		return path;
	} catch {
		// A filename the URL parser rejects is not a source path.
		return undefined;
	}
}

/** A stored source path: a same-site pathname the receiver will keep. */
function isSourcePath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_SOURCE_LENGTH &&
		value.startsWith("/") &&
		!value.includes("?") &&
		!value.includes("#") &&
		!value.includes("..") &&
		!value.includes("\\") &&
		!hasControl(value)
	);
}

function isCauseMessage(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_CAUSE_MESSAGE &&
		!hasControl(value)
	);
}

function isLocation(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 0 &&
		value <= MAX_LOCATION
	);
}

export function releaseOf(value: unknown): ReleaseId | undefined {
	return isReleaseId(value) ? value : undefined;
}

/** Truncated User-Agent text, or undefined when the header is missing. */
export function storedUserAgent(value: string | null): string | undefined {
	if (value === null) return;
	const trimmed = value.replace(/\s+/gu, " ").trim();
	if (trimmed === "" || hasControl(trimmed)) return;
	return trimmed.slice(0, MAX_USER_AGENT);
}

/** Whether a stored User-Agent looks like an automated browser or tool. */
export function clientClassOf(
	userAgent: string | undefined,
): "automated" | "browser" | undefined {
	if (userAgent === undefined) return;
	return AUTOMATED_CLIENT.test(userAgent) ? "automated" : "browser";
}

const DIAGNOSTIC_KEYS = new Set([
	"causeName",
	"causeMessage",
	"source",
	"line",
	"column",
	"release",
]);

/**
 * Optional diagnostic fields on a non-registration report. Unknown keys, a
 * registration `causeCode`, or a field outside its bound make the body invalid.
 */
export function readErrorDiagnostics(
	body: object,
): ErrorDiagnostics | "invalid" {
	const fields = new Map(Object.entries(body));
	for (const key of fields.keys()) {
		if (key !== "category" && key !== "page" && !DIAGNOSTIC_KEYS.has(key))
			return "invalid";
	}
	const diagnostics: {
		causeName?: string;
		causeMessage?: string;
		source?: string;
		line?: number;
		column?: number;
		release?: ReleaseId;
	} = {};
	if (fields.has("causeName")) {
		const name = causeNameOf(fields.get("causeName"));
		if (name === undefined) return "invalid";
		diagnostics.causeName = name;
	}
	if (fields.has("causeMessage")) {
		const message = fields.get("causeMessage");
		if (!isCauseMessage(message)) return "invalid";
		diagnostics.causeMessage = message;
	}
	if (fields.has("source")) {
		const source = fields.get("source");
		if (!isSourcePath(source)) return "invalid";
		diagnostics.source = source;
	}
	if (fields.has("line")) {
		const line = fields.get("line");
		if (!isLocation(line)) return "invalid";
		diagnostics.line = line;
	}
	if (fields.has("column")) {
		const column = fields.get("column");
		if (!isLocation(column)) return "invalid";
		diagnostics.column = column;
	}
	if (fields.has("release")) {
		const release = releaseOf(fields.get("release"));
		if (release === undefined) return "invalid";
		diagnostics.release = release;
	}
	return diagnostics;
}
