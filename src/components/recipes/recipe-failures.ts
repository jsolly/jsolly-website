// Failures the recipe islands recover from: the reader keeps a working page,
// monitoring learns the failure's category, and the console names its cause.
import type { ErrorCategory } from "../../lib/error-categories.ts";
import type { Logger } from "../../lib/ports.ts";
import { reportError } from "../../lib/report-error.ts";

/** The client-error categories (src/lib/error-categories.ts) these failures report. */
export type RecipeFailureCategory = Extract<
	ErrorCategory,
	| "recipe-storage-read"
	| "recipe-storage-write"
	| "recipe-offline"
	| "recipe-print"
	| "recipe-share"
	| "recipe-copy"
	| "recipe-browse"
	| "recipe-update-library"
>;

/**
 * Records a failure its caller recovers from. It must not throw: the caller
 * has already chosen how the page carries on.
 */
export type ReportFailure = (
	category: RecipeFailureCategory,
	message: string,
	cause: unknown,
) => void;

const errorName = (cause: unknown): string =>
	cause instanceof Error ? cause.name : "Unknown error";

/**
 * Sends the category to the site's client-error monitoring and logs `message`
 * with the cause's error name to `log`. The cause's own message stays
 * out of both, since it can quote the reader's stored data. Monitoring runs in
 * the background; should it reject, `log` logs that too, so a report
 * never leaves a rejection unhandled.
 */
export function browserFailureReport(
	log: Pick<Logger, "error">,
): ReportFailure {
	return (category, message, cause) => {
		reportError(category).catch((error: unknown) =>
			log.error(
				"Client error monitoring could not record a failure.",
				errorName(error),
			),
		);
		log.error(message, errorName(cause));
	};
}
