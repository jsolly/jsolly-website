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
	| "recipe-update-registration"
	| "recipe-update-download"
	| "recipe-update-version"
	| "recipe-update-check"
	| "recipe-update-activation"
	| "recipe-update-library"
>;

const REGISTRATION = "recipe-update-registration";

/**
 * Records a failure its caller recovers from: sends the category to the
 * site's client-error monitoring and logs `message` with the cause's error
 * name, when there is a cause, to the console. The cause's own message stays
 * out of the console, since it can quote the reader's stored data; only a
 * registration failure hands monitoring its cause, which the reporter
 * classifies on the device (src/lib/report-error-client.ts). The reporter
 * never rejects, and this never throws: the caller has already chosen how the
 * page carries on.
 */
export function reportFailure(
	category: RecipeFailureCategory,
	message: string,
	cause?: unknown,
): void {
	void reportError(category, category === REGISTRATION ? cause : undefined);
	if (cause === undefined) console.error(message);
	else
		console.error(
			message,
			cause instanceof Error ? cause.name : "Unknown error",
		);
}
