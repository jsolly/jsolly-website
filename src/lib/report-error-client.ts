import { classifyRegistrationFailure } from "../components/recipes/recipe-registration-report.js";
import { SITE_ORIGIN } from "../content/constants.js";
import type { ErrorCategory } from "./error-categories.js";
import {
	causeNameOf,
	type ErrorDiagnostics,
	sanitizeCauseMessage,
	sourcePathOf,
} from "./error-diagnostics.js";
import { isReleaseId } from "./release-id.js";

/**
 * Reports one failure by its category. It never rejects, so a caller can
 * discard the promise. `cause` is the value that failed: `register()`'s
 * rejection, an Error, an ErrorEvent, or a recipe storage failure.
 */
export type ReportError = (
	category: ErrorCategory,
	cause?: unknown,
) => Promise<void>;

interface ReportBody {
	readonly category: ErrorCategory;
	readonly page: string;
	readonly causeName?: string;
	readonly causeCode?: string;
	readonly causeMessage?: string;
	readonly source?: string;
	readonly line?: number;
	readonly column?: number;
	readonly release?: string;
}

const ENDPOINT = "/api/client-error/";
const REPORTS_PER_PAGE = 3;
const MAX_PATH_LENGTH = 256;
const SEND_DEADLINE_MS = 5000;
const REGISTRATION = "recipe-update-registration";
const UPDATE_FAMILY = "recipe-update";
// A crawler reads the server-rendered page, so a script that fails for one is
// not a failure any reader met.
const CRAWLER =
	/(?:googlebot|adsbot-google|mediapartners-google|feedfetcher-google|storebot-google|google-inspectiontool|bingbot|duckduckbot|baiduspider|yandexbot|applebot|facebookexternalhit|meta-externalagent|meta-webindexer|twitterbot|linkedinbot|slackbot|discordbot|petalbot|ahrefsbot|semrushbot|bytespider|gptbot|oai-searchbot|chatgpt-user|claudebot|amazonbot|ia_archiver|chrome-lighthouse)/iu;
const REPORTING_FAILED =
	"Client error reporting failed; reports may not reach monitoring.";
const STACK_FRAME =
	/(?:https?:\/\/[^\s)]+|\/[^\s)]+):(?<line>\d+):(?<column>\d+)/u;
const STACK_TAIL = /:\d+:\d+$/u;

const stackGroup = (match: RegExpExecArray, name: string): string | undefined =>
	match.groups?.[name];

// Every recipe-update phase shares the generic category's one attempt.
function attemptSlot(category: ErrorCategory) {
	return category.startsWith(`${UPDATE_FAMILY}-`) ? UPDATE_FAMILY : category;
}

// What this page has sent: one attempt slot per category (one for all
// recipe-update phases), and whether a failed send was logged.
const sent = new Set<string>();
let failureLogged = false;

/** The release this document was built as, when the update notice names one. */
function pageRelease(): string | undefined {
	const value = document
		.querySelector("#site-update-notice")
		?.getAttribute("data-release");
	return isReleaseId(value) ? value : undefined;
}

function locationOf(
	filename: unknown,
	line: unknown,
	column: unknown,
): Pick<ErrorDiagnostics, "source" | "line" | "column"> {
	const source = sourcePathOf(filename, SITE_ORIGIN);
	return {
		...(source !== undefined ? { source } : {}),
		...(typeof line === "number" && Number.isInteger(line) && line >= 0
			? { line }
			: {}),
		...(typeof column === "number" && Number.isInteger(column) && column >= 0
			? { column }
			: {}),
	};
}

function locationFromStack(
	stack: string | undefined,
): Pick<ErrorDiagnostics, "source" | "line" | "column"> {
	if (stack === undefined) return {};
	for (const frame of stack.split("\n")) {
		const match = STACK_FRAME.exec(frame);
		if (match === null) continue;
		const filename = match[0]?.replace(STACK_TAIL, "");
		const line = Number(stackGroup(match, "line"));
		const column = Number(stackGroup(match, "column"));
		const location = locationOf(filename, line, column);
		if (location.source !== undefined) return location;
	}
	return {};
}

function fromError(error: Error): ErrorDiagnostics {
	const name = causeNameOf(error.name) ?? "Error";
	const message = sanitizeCauseMessage(error.message);
	return {
		causeName: name,
		...(message !== undefined ? { causeMessage: message } : {}),
		...locationFromStack(error.stack),
	};
}

function fromErrorEvent(event: ErrorEvent): ErrorDiagnostics {
	const nested = event.error instanceof Error ? fromError(event.error) : {};
	const message = sanitizeCauseMessage(event.message) ?? nested.causeMessage;
	const location = locationOf(event.filename, event.lineno, event.colno);
	return {
		causeName: nested.causeName ?? "Error",
		...(message !== undefined ? { causeMessage: message } : {}),
		...(location.source !== undefined ? location : nested),
	};
}

/** Sanitized diagnostics for `cause`, or an empty object when none can be read. */
function diagnosticsOf(cause: unknown): ErrorDiagnostics {
	if (cause instanceof ErrorEvent) return fromErrorEvent(cause);
	if (cause instanceof Error) return fromError(cause);
	if (
		typeof PromiseRejectionEvent !== "undefined" &&
		cause instanceof PromiseRejectionEvent
	)
		return diagnosticsOf(cause.reason);
	if (cause instanceof CustomEvent) {
		const detail = cause.detail;
		if (detail instanceof Error) return fromError(detail);
		if (
			typeof detail === "object" &&
			detail !== null &&
			"error" in detail &&
			detail.error instanceof Error
		)
			return fromError(detail.error);
	}
	if (typeof cause === "string") {
		const message = sanitizeCauseMessage(cause);
		return message === undefined
			? {}
			: { causeName: "Error", causeMessage: message };
	}
	return {};
}

/** The body to post for this failure, or null when this page sends nothing. */
function reportBody(
	category: ErrorCategory,
	cause: unknown,
): ReportBody | null {
	if (CRAWLER.test(navigator.userAgent)) return null;
	const { origin, pathname } = location;
	if (origin !== SITE_ORIGIN || pathname.length > MAX_PATH_LENGTH) {
		return null;
	}
	const slot = attemptSlot(category);
	if (sent.has(slot) || sent.size >= REPORTS_PER_PAGE) return null;
	const release = pageRelease();
	if (category !== REGISTRATION) {
		sent.add(slot);
		return {
			category,
			page: pathname,
			...diagnosticsOf(cause),
			...(release !== undefined ? { release } : {}),
		};
	}
	// Classified here, after the failure; only a name and a code leave the device.
	const outcome = classifyRegistrationFailure(cause, {
		online: navigator.onLine,
	});
	// An offline or denied refusal is the browser's, not the site's.
	if (outcome === null) return null;
	sent.add(slot);
	return {
		category,
		page: pathname,
		causeName: outcome.name,
		causeCode: outcome.code,
		...(release !== undefined ? { release } : {}),
	};
}

/**
 * The page's reporter: at most three attempts per page load, one for all
 * recipe-update phases, never retried. Only production pages send, never for a
 * known crawler. A report names the category and pathname, the page release
 * when the document has one, and a sanitized cause when the failure carried
 * one. A registration failure still sends only its classified name and code.
 * A failed send writes one fixed line to the console per page and is otherwise
 * contained.
 */
export const sendErrorReport: ReportError = async (category, cause) => {
	try {
		const body = reportBody(category, cause);
		if (body === null) return;
		const response = await fetch(ENDPOINT, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			credentials: "omit",
			referrerPolicy: "no-referrer",
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.timeout(SEND_DEADLINE_MS),
		});
		if (!response.ok) {
			throw new Error(`Client error endpoint answered ${response.status}`);
		}
	} catch {
		// The details stay on the device: the line is fixed and logged once.
		if (!failureLogged) {
			failureLogged = true;
			console.error(REPORTING_FAILED);
		}
	}
};
