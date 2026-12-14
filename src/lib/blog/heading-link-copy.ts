// Copying a post heading's address. A heading link still follows its
// fragment; a click also copies the heading's address on the post's canonical
// (jsolly.com) URL, whichever host serves the page, and the status region
// announces the copy. A browser without a clipboard copies nothing, and a
// refused permission stays quiet, since it is the reader's or the browser's
// choice rather than a failure. Every outside effect enters through
// `HeadingCopyPorts`; the post page binds the window's own.
import type { Logger, Timers } from "../ports.js";
import type { ReportError } from "../report-error-client.js";

// What the status region announces after a copy.
const COPIED = "Heading link copied.";
// How long the copy message stays before the status region empties.
const ANNOUNCE_MS = 3000;

interface HeadingCopyPorts {
	/** Writes the address, or null where the browser has no clipboard. */
	readonly writeText: ((text: string) => Promise<void>) | null;
	/** Runs `callback` before the next repaint, as `requestAnimationFrame` does. */
	readonly nextFrame: (callback: () => void) => void;
	/** Empties the status region once the message has stayed long enough. */
	readonly timers: Timers;
	/** Names the cause of an unexpected copy failure. */
	readonly log: Pick<Logger, "error">;
	/** Tells client-error monitoring a copy failed; never rejects. */
	readonly report: ReportError;
}

/** Where the post page is, as the page declares it and as the browser loaded it. */
export interface PageAddress {
	/** The canonical link's absolute `href` attribute, or null where the page has none. */
	readonly canonical: string | null;
	/** The page's own address. */
	readonly location: string;
}

/** Copies the address of the heading link whose `href` attribute is `href`. */
type CopyHeadingLink = (href: string, page: PageAddress) => Promise<void>;

/**
 * The address a heading link names on the post's canonical URL, or on the
 * page's own address where it declares none. A canonical URL that is not
 * absolute throws a `TypeError`.
 */
function headingAddress(href: string, { canonical, location }: PageAddress) {
	return new URL(href, canonical ?? location).href;
}

/**
 * The clipboard writer of a browser's `navigator`, or null where it has
 * none: the clipboard exists only in secure contexts.
 */
export function browserClipboard(navigator: {
	readonly clipboard?: Pick<Clipboard, "writeText">;
}): ((text: string) => Promise<void>) | null {
	const { clipboard } = navigator;
	return clipboard ? (text) => clipboard.writeText(text) : null;
}

/**
 * A copier that writes each status message through `show`. Each copy first
 * empties the region, then fills it on the next frame, so a screen reader
 * announces every copy (not only the first); the message clears three
 * seconds after the latest copy. Any failure but a refused permission, a
 * malformed canonical address included, is logged with its cause and
 * reported as `blog-copy`.
 */
export function createHeadingLinkCopier(
	show: (message: string) => void,
	{ writeText, nextFrame, timers, log, report }: HeadingCopyPorts,
): CopyHeadingLink {
	let cancelClear = (): void => undefined;
	function announce(): void {
		show("");
		nextFrame(() => {
			// A later copy restarts the message's time on screen.
			cancelClear();
			show(COPIED);
			cancelClear = timers.after(ANNOUNCE_MS, () => show(""));
		});
	}
	return async (href, page) => {
		if (writeText === null) return;
		try {
			await writeText(headingAddress(href, page));
		} catch (error) {
			if (error instanceof DOMException && error.name === "NotAllowedError")
				return;
			log.error("Copying blog heading link failed.", error);
			// The log line names the cause; the report carries only the
			// category, since only registration reports take a cause.
			await report("blog-copy");
			return;
		}
		announce();
	};
}
