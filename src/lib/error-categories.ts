// A fixed vocabulary shared by the browser and receiver. Query strings,
// cookies, form contents and visitor identifiers never enter this boundary.
// A report may also carry a sanitized cause name, a short cause message, a
// same-origin source path and the page release. recipe-update-registration
// carries a classified cause name and a canonical cause message from
// recipe-registration-report.ts instead of the browser's own sentence.
export const ERROR_CATEGORIES = Object.freeze({
	"client-runtime": "A client script failed.",
	"client-async": "A client operation failed asynchronously.",
	"recipe-storage-read": "Recipe browser storage could not be read.",
	"recipe-storage-write": "Recipe browser storage could not be written.",
	"recipe-offline": "Recipe offline storage failed.",
	"recipe-print": "Recipe printing failed.",
	"recipe-share": "Recipe sharing failed.",
	"recipe-copy": "Copying a recipe link failed.",
	// Sent by recipe documents built before #235 (2026-11-07). An installed app
	// not opened since serves that cached shell first, and saved recipes from
	// those releases keep their own documents, so keep it while they exist.
	"recipe-update": "A recipe app update failed.",
	"recipe-update-registration": "Recipe offline registration failed.",
	"recipe-update-download": "A recipe app download failed.",
	"recipe-update-version": "A recipe worker version could not be verified.",
	"recipe-update-check": "A recipe app update check failed.",
	"recipe-update-activation": "A recipe app update could not be applied.",
	"recipe-update-library": "The recipe library update could not be checked.",
	"recipe-browse": "Recipe browsing failed.",
	"blog-copy": "Copying a blog heading link failed.",
	"blog-search": "Blog search failed.",
});

/** A failure the browser may report: one key of `ERROR_CATEGORIES`. */
export type ErrorCategory = keyof typeof ERROR_CATEGORIES;

export function isErrorCategory(value: string): value is ErrorCategory {
	return Object.hasOwn(ERROR_CATEGORIES, value);
}

// Sent only by the production sanity check to prove reports still reach CloudWatch.
// The receiver records it at info level, so the error metric pattern and
// alarm never count it, and the browser reporter cannot send it.
export const FORWARDING_PROBE = Object.freeze({
	category: "forwarding-probe",
	message: "Production sanity check verified client-error forwarding.",
});
