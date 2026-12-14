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

/** Where the post page is: its canonical URL, when it declares one, and its own address. */
export interface PageAddress {
	readonly canonical: string | null;
	readonly location: string;
}

/** Copies the address of the heading link whose `href` attribute is `href`. */
type CopyHeadingLink = (href: string, page: PageAddress) => Promise<void>;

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
 * seconds after the latest copy.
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
	return async (href, { canonical, location }) => {
		if (writeText === null) return;
		const address = new URL(href, canonical ?? location).href;
		try {
			await writeText(address);
		} catch (error) {
			if (error instanceof DOMException && error.name === "NotAllowedError")
				return;
			log.error("Copying blog heading link failed.", error);
			await report("blog-copy");
			return;
		}
		announce();
	};
}
