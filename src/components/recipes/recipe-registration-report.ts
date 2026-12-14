// Classifies navigator.serviceWorker.register() rejections. The page loads this
// module only after register() rejects, so the recipe startup budget does not
// include it. Reported causes are a DOMException name plus a code. The log
// message is expanded on the server from that code; a browser sentence never
// leaves the device.

/** Why a registration failure belongs to the visitor's browser, not the site. */
type IgnoredReason =
	| "crawler"
	| "insecure"
	| "permission"
	| "inactive-document"
	| "quota"
	| "network"
	| "offline"
	| "aborted"
	| "unsupported";

/**
 * What the page reports about a rejected registration: nothing for a browser
 * refusal, or the error's name and a cause code with a canonical message.
 */
type RegistrationOutcome =
	| { readonly report: false; readonly reason: IgnoredReason }
	| { readonly report: true; readonly name: string; readonly code: string };

/** A classified registration failure as the server logs it: its name and canonical sentence. */
export interface RegistrationCause {
	readonly name: string;
	readonly message: string;
}

/** The browser a registration failed in. */
interface RegistrationEnvironment {
	readonly online: boolean;
	readonly userAgent: string;
}

const CAUSE_NAME = /^[A-Z][A-Za-z0-9_]{0,40}$/u;
const HTTP_RESPONSE =
	/bad HTTP response code \((?<status>[1-5]\d{2})\) was received when fetching the script/u;
const QUOTED_MIME =
	/unsupported MIME type \('(?<type>[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+)'\)/u;
const HTTP_CODE = /^http:(?<status>[1-5][0-9]{2})$/u;
const MIME_CODE = /^mime:(?<type>[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+)$/u;
const CRAWLER =
	/(?:googlebot|adsbot-google|mediapartners-google|feedfetcher-google|storebot-google|google-inspectiontool|bingbot|duckduckbot|baiduspider|yandexbot|applebot|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|petalbot|ahrefsbot|semrushbot|bytespider|gptbot|claudebot|amazonbot|ia_archiver|chrome-lighthouse)/iu;
const REDIRECT = /behind a redirect/iu;
const NO_MIME = /does not have a MIME type/iu;
const BAD_MIME = /unsupported MIME type|JavaScript MIME type/iu;
const EVALUATION =
	/evaluation failed|failed to parse|unexpected token|cannot use import statement|unexpected identifier/iu;
const TLS = /SSL certificate|ERR_CERT_|certificate error/iu;
// The recipe client's own scope check throws "Unexpected recipe scope".
const SCOPE =
	/^Unexpected recipe scope$|not under the max scope|scope URL should start with|origin of the provided scriptURL|origin of the provided scope/iu;
const INSECURE = /operation is insecure|URL protocol|not a secure context/iu;
const PERMISSION =
	/user denied permission|denied permission to use Service Worker/iu;
const INACTIVE = /document is in an invalid state/iu;
const QUOTA_MESSAGE = /quota|insufficient space|storage is restricted/iu;
const NETWORK_MESSAGE =
	/unknown error occurred when fetching the script|NetworkError when attempting to fetch resource|failed to fetch|load failed|internet connection appears to be offline|network connection was lost|NS_ERROR_OFFLINE|NS_ERROR_NET_|net::ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED|net::ERR_CONNECTION_|net::ERR_NETWORK_|net::ERR_ABORTED|a network error occurred/iu;
const UNSUPPORTED_MESSAGE = /operation is not supported/iu;
const MISSING_API =
	/cannot read properties of (?:null|undefined)|is not a function|serviceWorker is null|undefined is not an object/iu;
const ABORT_NAME = /ABORT/iu;
const INVALID_STATE_NAME = /INVALID_STATE/iu;
const SECURITY_NAME = /SECURITY|NOT_ALLOWED/iu;
const QUOTA_NAME = /QUOTA/iu;

const CAUSE_MESSAGES = {
	redirect: "Service worker script was redirected.",
	"no-mime": "Service worker script has no MIME type.",
	evaluation: "Service worker script evaluation failed.",
	tls: "Service worker script fetch failed the TLS check.",
	scope: "Service worker scope was not /recipes/.",
	mime: "Service worker script has an unsupported MIME type.",
	unrecognized: "Unrecognized service worker registration failure.",
} as const;

const isFixedCauseCode = (code: string): code is keyof typeof CAUSE_MESSAGES =>
	Object.hasOwn(CAUSE_MESSAGES, code);

const ignore = (reason: IgnoredReason): RegistrationOutcome => ({
	report: false,
	reason,
});
const reported = (name: string, code: string): RegistrationOutcome => ({
	report: true,
	name,
	code,
});

/** The named group `name` of `match`, or null without a match. */
const captured = (match: RegExpExecArray | null, name: string): string | null =>
	match?.groups?.[name] ?? null;

function causeName(error: unknown): string {
	const name = error instanceof Error ? error.name : "";
	return CAUSE_NAME.test(name) ? name : "Error";
}

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : "";

// Script and scope defects stay reports when WebKit uses SecurityError for a
// bad MIME type, and when the device is offline during a real HTTP failure.
function scriptDefect(
	name: string,
	message: string,
): RegistrationOutcome | null {
	const status = captured(HTTP_RESPONSE.exec(message), "status");
	if (status !== null) return reported(name, `http:${status}`);
	if (REDIRECT.test(message)) return reported(name, "redirect");
	if (NO_MIME.test(message)) return reported(name, "no-mime");
	if (BAD_MIME.test(message)) {
		const mime = captured(QUOTED_MIME.exec(message), "type");
		return reported(name, mime === null ? "mime" : `mime:${mime}`);
	}
	if (name === "SyntaxError" || EVALUATION.test(message))
		return reported(name, "evaluation");
	if (TLS.test(message)) return reported(name, "tls");
	if (SCOPE.test(message)) return reported(name, "scope");
	return null;
}

function environmental(
	name: string,
	message: string,
	online: boolean,
): IgnoredReason | null {
	if (INSECURE.test(message)) return "insecure";
	if (PERMISSION.test(message)) return "permission";
	if (INACTIVE.test(message)) return "inactive-document";
	if (QUOTA_MESSAGE.test(message)) return "quota";
	if (NETWORK_MESSAGE.test(message)) return "network";
	if (name === "AbortError" || ABORT_NAME.test(name)) return "aborted";
	if (name === "InvalidStateError" || INVALID_STATE_NAME.test(name))
		return "inactive-document";
	if (name === "NotSupportedError" || UNSUPPORTED_MESSAGE.test(message))
		return "unsupported";
	if (
		name === "NotAllowedError" ||
		name === "SecurityError" ||
		SECURITY_NAME.test(name)
	)
		return "permission";
	if (name === "QuotaExceededError" || QUOTA_NAME.test(name)) return "quota";
	if (name === "NetworkError") return "network";
	if (name === "TypeError" && (message.trim() === "" || !online))
		return online ? "network" : "offline";
	if (MISSING_API.test(message)) return "unsupported";
	return null;
}

/**
 * The canonical log sentence for a registration cause, or null when the code
 * is not one this repository owns.
 */
export function registrationCauseMessage(
	name: unknown,
	code: unknown,
): string | null {
	if (
		typeof name !== "string" ||
		typeof code !== "string" ||
		!CAUSE_NAME.test(name)
	)
		return null;
	if (isFixedCauseCode(code)) return CAUSE_MESSAGES[code];
	const status = captured(HTTP_CODE.exec(code), "status");
	if (status !== null) return `Service worker script returned HTTP ${status}.`;
	const mime = captured(MIME_CODE.exec(code), "type");
	if (mime !== null)
		return `Service worker script has an unsupported MIME type (${mime}).`;
	return null;
}

/** What to report about `error`, the value register() rejected with in `environment`. */
export function classifyRegistrationFailure(
	error: unknown,
	environment: RegistrationEnvironment,
): RegistrationOutcome {
	if (CRAWLER.test(environment.userAgent)) return ignore("crawler");
	const name = causeName(error);
	const message = messageOf(error);
	const defect = scriptDefect(name, message);
	if (defect !== null) return defect;
	const reason = environmental(name, message, environment.online);
	return reason === null ? reported(name, "unrecognized") : ignore(reason);
}

/**
 * Reads the registration cause of a client-error `body`. A registration report
 * carries both `causeName` and `causeCode`, naming a canonical message, or
 * neither; every other category carries only `category` and `page`. Returns
 * the cause; `legacy` for an older client's registration report without one,
 * which is acknowledged and not logged; `invalid` for a body to refuse; and
 * `null` for any other accepted report.
 */
export function readRegistrationCause(
	body: object,
): RegistrationCause | "legacy" | "invalid" | null {
	const fields = new Map(Object.entries(body));
	if (fields.get("category") !== "recipe-update-registration")
		return fields.size === 2 ? null : "invalid";
	if (fields.size === 2) return "legacy";
	const name = fields.get("causeName");
	const message = registrationCauseMessage(name, fields.get("causeCode"));
	// A canonical message implies a string name; the check narrows it.
	if (fields.size !== 4 || message === null || typeof name !== "string")
		return "invalid";
	return { name, message };
}
