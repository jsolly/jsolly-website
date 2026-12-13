import type { ErrorCategory } from "./error-categories.js";
import type { Logger } from "./ports.js";
import type { ReportError } from "./report-error-client.js";

const LOAD_FAILED =
	"Client error reporter could not load; monitoring is unavailable.";

/**
 * A reporter that loads the real one with `load` on its first report, so a
 * healthy visit never downloads it. A failed load is retried by the next
 * report and writes one fixed line to `log.error` per lazy reporter.
 */
export function createLazyReporter({
	load,
	log,
}: {
	readonly load: () => Promise<ReportError>;
	readonly log: Logger;
}): ReportError {
	let reporter: Promise<ReportError> | undefined;
	let failureLogged = false;
	// The loaded reporter, or null after a failed load, which the next report retries.
	async function loaded(): Promise<ReportError | null> {
		try {
			reporter ??= load();
			return await reporter;
		} catch {
			reporter = undefined;
			if (!failureLogged) {
				failureLogged = true;
				log.error(LOAD_FAILED);
			}
			return null;
		}
	}
	return async (category, cause) => {
		const report = await loaded();
		if (report !== null) return report(category, cause);
	};
}

/** The events through which a page reports failures nothing else caught. */
type UncaughtFailures = Pick<
	EventTarget,
	"addEventListener" | "removeEventListener"
>;

/**
 * Reports uncaught errors, Astro hydration errors and unhandled rejections on
 * `target` by category alone; the event's details never reach `report`.
 * Returns the function that stops listening.
 */
export function reportUncaughtFailures(
	target: UncaughtFailures,
	report: (category: ErrorCategory) => Promise<void>,
): () => void {
	const runtime = () => void report("client-runtime");
	const asynchronous = () => void report("client-async");
	target.addEventListener("error", runtime);
	target.addEventListener("astro:hydration-error", runtime);
	target.addEventListener("unhandledrejection", asynchronous);
	return () => {
		target.removeEventListener("error", runtime);
		target.removeEventListener("astro:hydration-error", runtime);
		target.removeEventListener("unhandledrejection", asynchronous);
	};
}

/** The page's one reporter, shared by every island so the per-page cap holds. */
export const reportError: ReportError = createLazyReporter({
	load: async () => {
		const { createErrorReporter } = await import("./report-error-client.js");
		return createErrorReporter({
			location: () => globalThis.location,
			navigator: globalThis.navigator,
			fetch: (input, init) => globalThis.fetch(input, init),
			deadline: (ms) => AbortSignal.timeout(ms),
			log: console,
		});
	},
	log: console,
});

/** Reports this page's uncaught failures through `reportError`. */
export function installErrorReporting(): () => void {
	return reportUncaughtFailures(globalThis, reportError);
}
