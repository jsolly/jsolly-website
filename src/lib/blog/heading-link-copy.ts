// Copying a post heading's address. A heading link still follows its
// fragment; a click also copies the heading's address on the post's canonical
// (jsolly.com) URL, whichever host serves the page, and the status region
// announces the copy. A browser without a clipboard copies nothing, and a
// refused permission stays quiet, since it is the reader's or the browser's
// choice rather than a failure.
import { reportError } from "../report-error.js";

// What the status region announces after a copy.
const COPIED = "Heading link copied.";
// How long the copy message stays before the status region empties.
const ANNOUNCE_MS = 3000;

/**
 * The address a heading link names on the post's canonical URL, or on the
 * page's own address where it declares none. A canonical URL that is not
 * absolute throws a `TypeError`.
 */
function headingAddress(href: string): string {
	const canonical = document
		.querySelector("link[rel=canonical]")
		?.getAttribute("href");
	return new URL(href, canonical ?? location.href).href;
}

/**
 * Makes each `.heading-link` of the post copy its address, announcing each
 * copy in `status`. Each copy first empties the region, then fills it on the
 * next frame, so a screen reader announces every copy (not only the first);
 * the message clears three seconds after the latest copy. Any failure but a
 * refused permission, a malformed canonical address included, is logged with
 * its cause and reported as `blog-copy`.
 */
export function copyHeadingLinks(status: Element): void {
	let clearTimer: ReturnType<typeof setTimeout> | undefined;
	function announce(): void {
		status.textContent = "";
		requestAnimationFrame(() => {
			// A later copy restarts the message's time on screen.
			clearTimeout(clearTimer);
			status.textContent = COPIED;
			clearTimer = setTimeout(() => {
				status.textContent = "";
			}, ANNOUNCE_MS);
		});
	}
	async function copy(href: string): Promise<void> {
		// Typed as always present, but undefined outside a secure context.
		const clipboard: Clipboard | undefined = navigator.clipboard;
		if (!clipboard) return;
		try {
			await clipboard.writeText(headingAddress(href));
		} catch (error) {
			if (error instanceof DOMException && error.name === "NotAllowedError")
				return;
			console.error("Copying blog heading link failed.", error);
			// The log line names the cause; the report carries only the
			// category, since only registration reports take a cause.
			await reportError("blog-copy");
			return;
		}
		announce();
	}
	for (const link of document.querySelectorAll(".heading-link")) {
		link.addEventListener("click", () => {
			const href = link.getAttribute("href");
			if (href === null) throw new Error("A heading link has no href.");
			void copy(href);
		});
	}
}
