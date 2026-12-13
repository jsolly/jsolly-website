// Sharing a recipe link: through the platform's share sheet where there is
// one, else by copying it, else by showing the link for the reader to copy. A
// reader who dismisses the share sheet has chosen not to share, so nothing
// falls back; a refused permission falls back without a report, since it is
// the reader's or the browser's choice rather than a failure.
import type { Logger } from "../../lib/ports.ts";
import { browserFailureReport, type ReportFailure } from "./recipe-failures.ts";

/** The link a share sheet receives, as `navigator.share` takes it. */
export interface SharedLink {
	readonly title: string;
	readonly url: string;
}

export interface SharePorts {
	/** Opens the platform share sheet, or null where the browser has none. */
	readonly share: ((link: SharedLink) => Promise<void>) | null;
	/** Writes text to the clipboard, or null where the browser has no clipboard. */
	readonly writeText: ((text: string) => Promise<void>) | null;
	readonly reportFailure: ReportFailure;
}

/** How a share ended: the reader shared, dismissed the sheet, has the link copied, or must copy `url` by hand. */
export type ShareOutcome =
	| { readonly kind: "shared" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "copied" }
	| { readonly kind: "manual"; readonly url: string };

const isDOMException = (error: unknown, name: string): boolean =>
	error instanceof DOMException && error.name === name;

/** Shares `link`: the share sheet, then the clipboard, then the link itself. */
export async function shareRecipeLink(
	link: SharedLink,
	{ share, writeText, reportFailure }: SharePorts,
): Promise<ShareOutcome> {
	if (share) {
		try {
			await share(link);
			return { kind: "shared" };
		} catch (error) {
			if (isDOMException(error, "AbortError")) return { kind: "cancelled" };
			if (!isDOMException(error, "NotAllowedError"))
				reportFailure("recipe-share", "Sharing a recipe link failed.", error);
		}
	}
	if (writeText) {
		try {
			await writeText(link.url);
			return { kind: "copied" };
		} catch (error) {
			if (!isDOMException(error, "NotAllowedError"))
				reportFailure("recipe-copy", "Copying a recipe link failed.", error);
		}
	}
	return { kind: "manual", url: link.url };
}

/**
 * Binds the share ports to a browser window. The share sheet and clipboard
 * exist only in secure contexts, and not every browser has a share sheet.
 */
export function browserSharePorts(window: {
	readonly navigator: Navigator;
	readonly console: Pick<Logger, "error">;
}): SharePorts {
	const { navigator } = window;
	return {
		share: "share" in navigator ? (link) => navigator.share(link) : null,
		writeText:
			"clipboard" in navigator
				? (text) => navigator.clipboard.writeText(text)
				: null,
		reportFailure: browserFailureReport(window.console),
	};
}
