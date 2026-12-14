import {
	classifyRegistrationFailure,
	registrationCauseMessage,
} from "../components/recipes/recipe-registration-report.js";
import {
	ERROR_REPORT_ORIGIN,
	type ErrorCategory,
	isErrorCategory,
} from "./error-categories.js";

/**
 * Reports one failure by its category. It never rejects, so a caller can
 * discard the promise. Only `recipe-update-registration` takes a cause, the
 * value `register()` rejected with, which is classified on the device.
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
}

const ENDPOINT = "/api/client-error/";
const REPORTS_PER_PAGE = 3;
const MAX_PATH_LENGTH = 256;
const SEND_DEADLINE_MS = 5000;
const REGISTRATION = "recipe-update-registration";
const UPDATE_FAMILY = "recipe-update";
const REPORTING_FAILED =
	"Client error reporting failed; reports may not reach monitoring.";

// Every recipe-update phase shares the generic category's one attempt.
function attemptSlot(category: ErrorCategory) {
	return category.startsWith(`${UPDATE_FAMILY}-`) ? UPDATE_FAMILY : category;
}

// What this page has sent: one attempt slot per category (one for all
// recipe-update phases), and whether a failed send was logged.
const sent = new Set<string>();
let failureLogged = false;

/** The body to post for this failure, or null when this page sends nothing. */
function reportBody(
	category: ErrorCategory,
	cause: unknown,
): ReportBody | null {
	// Callers in untyped modules reach this at runtime; refuse their mistakes.
	if (!isErrorCategory(category)) {
		throw new TypeError(`Unknown client-error category: ${category}`);
	}
	if (category !== REGISTRATION && cause !== undefined) {
		throw new TypeError(`${category} reports carry no cause`);
	}
	const { origin, pathname } = location;
	if (origin !== ERROR_REPORT_ORIGIN || pathname.length > MAX_PATH_LENGTH) {
		return null;
	}
	const slot = attemptSlot(category);
	if (sent.has(slot) || sent.size >= REPORTS_PER_PAGE) return null;
	if (category !== REGISTRATION) {
		sent.add(slot);
		return { category, page: pathname };
	}
	// Classified here, after the failure; only a name and a code leave the device.
	const outcome = classifyRegistrationFailure(cause, {
		online: navigator.onLine,
		userAgent: navigator.userAgent,
	});
	// An offline, denied or crawler refusal is the browser's, not the site's.
	if (!("code" in outcome)) return null;
	if (registrationCauseMessage(outcome.name, outcome.code) === null) {
		throw new TypeError(
			`Registration cause ${outcome.code} has no canonical message`,
		);
	}
	sent.add(slot);
	return {
		category,
		page: pathname,
		causeName: outcome.name,
		causeCode: outcome.code,
	};
}

/**
 * The page's reporter: at most three attempts per page load, one for all
 * recipe-update phases, never retried. Only production pages send, and only
 * the category, the pathname and, for a registration failure, its classified
 * cause name and code. A failed send, or a call outside that contract, writes
 * one fixed line to the console per page and is otherwise contained.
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
