// Failures the recipe islands recover from: the reader keeps a working page,
// monitoring learns the failure's category, and the console names its cause.
import type { Diagnostics } from "../../lib/ports.ts";
import { reportError } from "../../lib/report-error.mjs";

/** The client-error categories (src/lib/error-categories.mjs) these failures report. */
export type RecipeFailureCategory =
	| "recipe-storage-read"
	| "recipe-storage-write"
	| "recipe-print";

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
 * with the cause's error name to `diagnostics`. The cause's own message stays
 * out of both, since it can quote the reader's stored data. Monitoring runs in
 * the background; should it reject, `diagnostics` logs that too, so a report
 * never leaves a rejection unhandled.
 */
export function browserFailureReport(diagnostics: Diagnostics): ReportFailure {
	return (category, message, cause) => {
		reportError(category).catch((error: unknown) =>
			diagnostics.error(
				"Client error monitoring could not record a failure.",
				errorName(error),
			),
		);
		diagnostics.error(message, errorName(cause));
	};
}
