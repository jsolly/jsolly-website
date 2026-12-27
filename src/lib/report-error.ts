import type { ReportError } from "./report-error-client.js";

const LOAD_FAILED =
	"Client error reporter could not load; monitoring is unavailable.";

// The real reporter loads on the first report, so a healthy visit never
// downloads it. A failed load is retried by the next report and logs one fixed
// line per page.
let reporter: Promise<ReportError> | undefined;
let loadFailureLogged = false;

/** The loaded reporter, or null after a failed load, which the next report retries. */
async function loadedReporter(): Promise<ReportError | null> {
	try {
		reporter ??= import("./report-error-client.js").then(
			({ sendErrorReport }) => sendErrorReport,
		);
		return await reporter;
	} catch {
		reporter = undefined;
		if (!loadFailureLogged) {
			loadFailureLogged = true;
			console.error(LOAD_FAILED);
		}
		return null;
	}
}

/** The page's one reporter, shared by every island so the per-page cap holds. */
export const reportError: ReportError = async (category, cause) => {
	const report = await loadedReporter();
	if (report !== null) return report(category, cause);
};

/**
 * Reports this page's uncaught errors, Astro hydration errors and unhandled
 * rejections through `reportError`. The reporter keeps a sanitized name,
 * short message and source location; query strings and form contents stay
 * on the device.
 */
export function installErrorReporting(): void {
	const runtime = (event: Event) => void reportError("client-runtime", event);
	window.addEventListener("error", runtime);
	window.addEventListener("astro:hydration-error", runtime);
	window.addEventListener("unhandledrejection", (event) => {
		void reportError("client-async", event.reason);
	});
}
