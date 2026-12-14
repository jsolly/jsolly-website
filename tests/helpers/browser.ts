import type { BrowserContext, Page } from "playwright";

// The Playwright wiring every browser test shares.

// Blog posts can embed third-party frames; browser tests answer every
// off-origin request with these stand-ins so tests never touch the network.
const OFF_ORIGIN_IMAGE =
	'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" />';
const OFF_ORIGIN_DOCUMENT = "<!doctype html><title>stand-in</title>";
const BLOCKED_WORKER = "Service Worker registration blocked by Playwright";

export interface CollectErrorsOptions {
	/** Also collect console warnings, for a scenario that must be warning-free. */
	readonly warnings?: boolean;
	/** Skip Playwright's notice that it blocked a service worker registration. */
	readonly ignoreBlockedSw?: boolean;
}

/**
 * Collects the page's console errors and uncaught page errors as they
 * happen, into the returned list.
 */
export function collectErrors(
	page: Page,
	{ warnings = false, ignoreBlockedSw = false }: CollectErrorsOptions = {},
): string[] {
	const errors: string[] = [];
	page.on("console", (message) => {
		const text = message.text();
		if (ignoreBlockedSw && text.includes(BLOCKED_WORKER)) return;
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
 * never waits on (or fails with) a remote host. Resolves to the Set of hosts
 * requested so far, which grows as the context makes requests.
 */
export async function stubOffOrigin(
	context: BrowserContext,
	origin: string,
): Promise<ReadonlySet<string>> {
	const hosts = new Set<string>();
	await context.route(
		(url) => url.origin !== origin,
		(route) => {
			const request = route.request();
			hosts.add(new URL(request.url()).host);
			return route.fulfill(
				request.resourceType() === "document"
					? { contentType: "text/html", body: OFF_ORIGIN_DOCUMENT }
					: { contentType: "image/svg+xml", body: OFF_ORIGIN_IMAGE },
			);
		},
	);
	return hosts;
}
