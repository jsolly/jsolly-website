// Browser helpers for the integration suites: a local Vercel deployment of a
// built dist/ and the Playwright wiring every browser test shares.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { next, rewrite } from "@vercel/edge";
import type { BrowserContext, Page } from "playwright";
import { fileDeployment } from "../src/components/recipes/recipe-browse-deployment.server.ts";
import { BROWSE_FRAGMENTS_DIR } from "../src/components/recipes/recipe-browse-fragments.ts";
import { createBrowseHandler } from "../src/components/recipes/recipe-browse-handler.ts";
import { ERROR_REPORT_ORIGIN } from "../src/lib/error-categories.ts";
import { recipeBrowseDestination } from "../src/lib/recipe-browse-route.ts";
import { DIST, ROOT } from "./support/built-site.ts";
import { serveVercelSite, type VercelSite } from "./support/vercel-site.ts";

const EVERY_PATH = /^/u;
// Blog posts can embed third-party frames; browser tests answer every
// off-origin request with these stand-ins so tests never touch the network.
const OFF_ORIGIN_IMAGE =
	'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" />';
const OFF_ORIGIN_DOCUMENT = "<!doctype html><title>stand-in</title>";
const BLOCKED_WORKER = "Service Worker registration blocked by Playwright";
const CLIENT_ERROR_ENDPOINT = "/api/client-error/";

/**
 * The one middleware.ts decision these suites need from a static host: a
 * native recipe browse submission rewrites to the browse function.
 */
function browseRewrite(request: Request): Response {
	const destination = recipeBrowseDestination(request);
	return destination === null ? next() : rewrite(destination);
}

/**
 * Serves `root` on a free local port the way a static host does, through the
 * shared Vercel site (tests/support/vercel-site.ts) with only the native
 * browse rewrite and function: a path ending in / answers with its
 * index.html, anything missing with a plain 404. `headers` go on every
 * response, as vercel.ts's do. The browse function reads `root` and the
 * card fragments the build wrote beside the repository's dist/, outside
 * maintenance.
 */
export function serveStatic(
	root = DIST,
	headers: Readonly<Record<string, string>> = {},
): Promise<VercelSite> {
	return serveVercelSite({
		root,
		routes: [{ regex: EVERY_PATH, status: undefined, headers, continue: true }],
		middleware: { handler: browseRewrite },
		functions: {
			"/api/recipe-browse/": createBrowseHandler({
				deployment: fileDeployment({
					dist: root,
					fragments: join(ROOT, BROWSE_FRAGMENTS_DIR),
				}),
				maintenance: false,
				newSeed: () => randomBytes(8).toString("hex"),
				log: console,
			}),
		},
	});
}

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

/**
 * Serves `site` to `context` at the production origin, the only one whose
 * pages send client error reports, so a test sees what production would hear.
 * Each POST to the client error endpoint is answered 204 and its JSON body
 * kept, in order, in the returned list; Vercel's own scripts (Speed Insights,
 * which loads only there) get an empty script; every other path is answered
 * from `site`. Every other host gets stubOffOrigin's stand-ins.
 */
export async function servedAsProduction(
	context: BrowserContext,
	site: VercelSite,
): Promise<readonly unknown[]> {
	const reports: unknown[] = [];
	await stubOffOrigin(context, ERROR_REPORT_ORIGIN);
	await context.route(
		(url) => url.origin === ERROR_REPORT_ORIGIN,
		async (route) => {
			const request = route.request();
			const { pathname, search } = new URL(request.url());
			if (pathname === CLIENT_ERROR_ENDPOINT && request.method() === "POST") {
				reports.push(request.postDataJSON());
				return route.fulfill({ status: 204 });
			}
			if (pathname.startsWith("/_vercel/")) {
				return route.fulfill({ contentType: "text/javascript", body: "" });
			}
			const response = await route.fetch({
				url: `${site.origin}${pathname}${search}`,
			});
			return route.fulfill({ response });
		},
	);
	return reports;
}
