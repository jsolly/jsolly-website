// Home Screen apps on iPhone and iPad cannot open the print dialog, so a
// Print button there hands the page to Safari instead.
const IOS = /iPhone|iPad|iPod/u;

/** What the handoff reads of `navigator`; Safari alone defines `standalone`. */
export interface PrintingBrowser {
	readonly userAgent: string;
	readonly platform: string;
	readonly maxTouchPoints: number;
	readonly standalone?: boolean;
}

/**
 * Whether printing needs Safari: on an installed iOS or iPadOS app. iPadOS can
 * identify as a Mac, and a standalone display alone also matches Mac Dock
 * apps, where printing works.
 */
export function needsSafariPrint(
	browser: PrintingBrowser,
	standalone: boolean,
): boolean {
	const ios =
		IOS.test(browser.userAgent) ||
		(browser.platform === "MacIntel" && browser.maxTouchPoints > 1);
	return ios && (browser.standalone === true || standalone);
}

export interface SafariPrintLinks {
	/** The page to print from, as an ordinary copyable URL. */
	readonly url: string;
	/** The same page in Safari's own scheme, or "" for a page not served over HTTPS. */
	readonly safari: string;
}

/** Links to `href`, a same-origin recipe or collection page, for printing it from Safari. */
export function safariPrintLinks(
	href: string,
	origin: string,
): SafariPrintLinks {
	const url = new URL(href, origin);
	return {
		url: url.href,
		// Safari's application scheme escapes the Home Screen window. It is
		// not a guaranteed web standard, so the ordinary URL stays alongside.
		safari: url.protocol === "https:" ? `x-safari-${url.href}` : "",
	};
}
