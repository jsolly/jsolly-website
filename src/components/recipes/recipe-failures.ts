// Failures the recipe islands recover from: the reader keeps a working page,
// monitoring learns the failure's category, and the console names its cause.
import type { ErrorCategory } from "../../lib/error-categories.js";
import { reportError } from "../../lib/report-error.js";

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

const errorName = (cause: unknown): string =>
	cause instanceof Error ? cause.name : "Unknown error";

/**
 * Records a failure its caller recovers from: sends the category to the
 * site's client-error monitoring and logs `message` with the cause's error
 * name to the console. The cause's own message stays out of both, since it
 * can quote the reader's stored data. Monitoring runs in the background;
 * should it reject, that is logged too, so a report never leaves a rejection
 * unhandled. It never throws: the caller has already chosen how the page
 * carries on.
 */
export function reportFailure(
	category: RecipeFailureCategory,
	message: string,
	cause: unknown,
): void {
	reportError(category).catch((error: unknown) =>
		console.error(
			"Client error monitoring could not record a failure.",
			errorName(error),
		),
	);
	console.error(message, errorName(cause));
}
