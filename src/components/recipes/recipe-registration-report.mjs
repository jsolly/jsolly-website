// Classifies navigator.serviceWorker.register() rejections. The page loads this
// module only after register() rejects, so the recipe startup budget does not
// include it. Reported causes are a DOMException name plus a code. The log
// message is expanded on the server from that code; a browser sentence never
// leaves the device.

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
const SCOPE =
	/not under the max scope|scope URL should start with|origin of the provided scriptURL|origin of the provided scope/iu;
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

const CAUSE_MESSAGES = Object.freeze({
	redirect: "Service worker script was redirected.",
	"no-mime": "Service worker script has no MIME type.",
	evaluation: "Service worker script evaluation failed.",
	tls: "Service worker script fetch failed the TLS check.",
	scope: "Service worker scope was not /recipes/.",
	mime: "Service worker script has an unsupported MIME type.",
	unrecognized: "Unrecognized service worker registration failure.",
});

const ignore = (reason) => ({ report: false, reason });
const reported = (name, code) => ({ report: true, name, code });

function causeName(error) {
	const name = error instanceof Error ? error.name : "";
	return CAUSE_NAME.test(name) ? name : "Error";
}

function messageOf(error) {
	return error instanceof Error ? String(error.message ?? "") : "";
}

// Script and scope defects stay reports when WebKit uses SecurityError for a
// bad MIME type, and when the device is offline during a real HTTP failure.
function scriptDefect(name, message) {
	const status = HTTP_RESPONSE.exec(message);
	if (status) return reported(name, `http:${status.groups.status}`);
	if (REDIRECT.test(message)) return reported(name, "redirect");
	if (NO_MIME.test(message)) return reported(name, "no-mime");
	if (BAD_MIME.test(message)) {
		const mime = QUOTED_MIME.exec(message);
		return reported(name, mime ? `mime:${mime.groups.type}` : "mime");
	}
	if (name === "SyntaxError" || EVALUATION.test(message))
		return reported(name, "evaluation");
	if (TLS.test(message)) return reported(name, "tls");
	if (message === "Unexpected recipe scope" || SCOPE.test(message))
		return reported(name, "scope");
	return null;
}

function environmental(name, message, online) {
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
	if (
		(name === "TypeError" || name === "NetworkError") &&
		(message.trim() === "" || online === false)
	)
		return online === false ? "offline" : "network";
	if (MISSING_API.test(message)) return "unsupported";
	return null;
}

/**
 * The canonical log sentence for a registration cause, or null when the code
 * is not one this repository owns.
 * @param {unknown} name
 * @param {unknown} code
 */
export function registrationCauseMessage(name, code) {
	if (
		typeof name !== "string" ||
		typeof code !== "string" ||
		!CAUSE_NAME.test(name)
	)
		return null;
	if (Object.hasOwn(CAUSE_MESSAGES, code)) return CAUSE_MESSAGES[code];
	const http = HTTP_CODE.exec(code);
	if (http) return `Service worker script returned HTTP ${http.groups.status}.`;
	const mime = MIME_CODE.exec(code);
	if (mime)
		return `Service worker script has an unsupported MIME type (${mime.groups.type}).`;
	return null;
}

/**
 * @param {unknown} error
 * @param {{ online?: boolean, userAgent?: string }} [environment]
 */
export function classifyRegistrationFailure(error, environment = {}) {
	if (CRAWLER.test(environment.userAgent ?? "")) return ignore("crawler");
	const name = causeName(error);
	const message = messageOf(error);
	const defect = scriptDefect(name, message);
	if (defect) return defect;
	const reason = environmental(name, message, environment.online);
	if (reason) return ignore(reason);
	return reported(name, "unrecognized");
}

/**
 * `legacy` acknowledges an older client that sent no cause and writes nothing.
 * `invalid` rejects the body. `null` is every other accepted two-field report.
 * A cause object is a classified registration failure, with its log sentence.
 * @param {{ category?: unknown }} value
 */
export function readRegistrationCause(value) {
	const registration = value.category === "recipe-update-registration";
	const keys = Object.keys(value);
	if (!registration) return keys.length === 2 ? null : "invalid";
	if (keys.length === 2) return "legacy";
	if (
		keys.length !== 4 ||
		!Object.hasOwn(value, "causeName") ||
		!Object.hasOwn(value, "causeCode")
	)
		return "invalid";
	const message = registrationCauseMessage(value.causeName, value.causeCode);
	if (!message) return "invalid";
	return { name: value.causeName, message };
}
