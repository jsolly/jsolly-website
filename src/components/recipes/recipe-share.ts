// Sharing a recipe link: through the platform's share sheet where there is
// one, else by copying it, else by showing the link for the reader to copy. A
// reader who dismisses the share sheet has chosen not to share, so nothing
// falls back; a refused permission falls back without a report, since it is
// the reader's or the browser's choice rather than a failure.
import { reportFailure } from "./recipe-failures.js";

/** The link a share sheet receives, as `navigator.share` takes it. */
interface SharedLink {
	readonly title: string;
	readonly url: string;
}

/** How a share ended: the reader shared, dismissed the sheet, has the link copied, or must copy `url` by hand. */
export type ShareOutcome =
	| { readonly kind: "shared" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "copied" }
	| { readonly kind: "manual"; readonly url: string };

const isDOMException = (error: unknown, name: string): boolean =>
	error instanceof DOMException && error.name === name;

/**
 * Shares `link`: the share sheet, then the clipboard, then the link itself.
 * `navigator.share` and `navigator.clipboard` are absent where the browser
 * has none: both exist only in secure contexts, and not every browser has a
 * share sheet.
 */
export async function shareRecipeLink(link: SharedLink): Promise<ShareOutcome> {
	if (typeof navigator.share === "function") {
		try {
			await navigator.share(link);
			return { kind: "shared" };
		} catch (error) {
			if (isDOMException(error, "AbortError")) return { kind: "cancelled" };
			if (!isDOMException(error, "NotAllowedError"))
				reportFailure("recipe-share", "Sharing a recipe link failed.", error);
		}
	}
	// Typed as always present, but undefined outside a secure context.
	const clipboard: Clipboard | undefined = navigator.clipboard;
	if (clipboard) {
		try {
			await clipboard.writeText(link.url);
			return { kind: "copied" };
		} catch (error) {
			if (!isDOMException(error, "NotAllowedError"))
				reportFailure("recipe-copy", "Copying a recipe link failed.", error);
		}
	}
	return { kind: "manual", url: link.url };
}
