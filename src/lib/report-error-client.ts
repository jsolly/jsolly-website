import { classifyRegistrationFailure } from "../components/recipes/recipe-registration-report.js";
import { SITE_ORIGIN } from "../content/constants.js";
import type { ErrorCategory } from "./error-categories.js";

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
// A crawler reads the server-rendered page, so a script that fails for one is
// not a failure any reader met.
const CRAWLER =
	/(?:googlebot|adsbot-google|mediapartners-google|feedfetcher-google|storebot-google|google-inspectiontool|bingbot|duckduckbot|baiduspider|yandexbot|applebot|facebookexternalhit|meta-externalagent|meta-webindexer|twitterbot|linkedinbot|slackbot|discordbot|petalbot|ahrefsbot|semrushbot|bytespider|gptbot|oai-searchbot|chatgpt-user|claudebot|amazonbot|ia_archiver|chrome-lighthouse)/iu;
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
	if (CRAWLER.test(navigator.userAgent)) return null;
	const { origin, pathname } = location;
	if (origin !== SITE_ORIGIN || pathname.length > MAX_PATH_LENGTH) {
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
	});
	// An offline or denied refusal is the browser's, not the site's.
	if (outcome === null) return null;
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
 * recipe-update phases, never retried. Only production pages send, never for a
 * known crawler, and only the category, the pathname and, for a registration
 * failure, its classified cause name and code. A failed send writes one fixed
 * line to the console per page and is otherwise contained.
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
