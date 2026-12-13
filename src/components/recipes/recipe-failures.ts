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

/**
 * Sends the category to the site's client-error monitoring and logs `message`
 * with the cause's error name to `diagnostics`. The cause's own message stays
 * out of both, since it can quote the reader's stored data.
 */
export function browserFailureReport(diagnostics: Diagnostics): ReportFailure {
	return (category, message, cause) => {
		void reportError(category);
		diagnostics.error(
			message,
			cause instanceof Error ? cause.name : "Unknown error",
		);
	};
}
