import type { BrowserContext, Page } from "playwright";

// The Playwright wiring every browser test shares.

// Blog posts can embed third-party frames; browser tests answer every
// off-origin request with these stand-ins so tests never touch the network.
const OFF_ORIGIN_IMAGE =
	'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" />';
const OFF_ORIGIN_DOCUMENT = "<!doctype html><title>stand-in</title>";
const BLOCKED_WORKER = "Service Worker registration blocked by Playwright";

/**
 * Collects the page's console errors and uncaught page errors as they
 * happen, into the returned list; `warnings` adds console warnings, for a
 * scenario that must be warning-free, but never Playwright's own notice that
 * it blocked a service worker registration.
 */
export function collectErrors(
	page: Page,
	{ warnings = false }: { readonly warnings?: boolean } = {},
): string[] {
	const errors: string[] = [];
	page.on("console", (message) => {
		const text = message.text();
		if (text.includes(BLOCKED_WORKER)) return;
		if (
			message.type() === "error" ||
			(warnings && message.type() === "warning")
		) {
			errors.push(text);
		}
	});
	page.on("pageerror", (error) => errors.push(String(error)));
	return errors;
}

/** Waits until every Astro island on the page has finished hydrating. */
export async function waitForHydration(page: Page): Promise<void> {
	await page.waitForFunction(
		() => !document.querySelector("astro-island[ssr]"),
	);
}

/**
 * Fulfills every request a Playwright `context` makes outside `origin` with a
 * stand-in (an empty HTML document for frames, an image otherwise), so a test
 * never waits on (or fails with) a remote host.
 */
export async function stubOffOrigin(
	context: BrowserContext,
	origin: string,
): Promise<void> {
	await context.route(
		(url) => url.origin !== origin,
		(route) =>
			route.fulfill(
				route.request().resourceType() === "document"
					? { contentType: "text/html", body: OFF_ORIGIN_DOCUMENT }
					: { contentType: "image/svg+xml", body: OFF_ORIGIN_IMAGE },
			),
	);
}
