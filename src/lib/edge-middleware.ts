import { next, rewrite } from "@vercel/edge";
import { SITE_SEARCH_LINK } from "../content/constants.js";
import { normalizePagePath, shouldNegotiate } from "./accept-negotiate.js";
import { agentResponse, type HeaderFields } from "./agent-response.js";
import { recipeBrowseDestination } from "./recipe-browse-route.mjs";

/** The deployment facts middleware.ts binds once, at the Vercel boundary. */
export interface MiddlewareOptions {
	/** Published page key to its generated static `.md` sibling (the build's route manifest). */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** Page keys, as `normalizePagePath` writes them, that remain only as `noindex` retirement notices. */
	readonly retiredPaths: ReadonlySet<string>;
	/** Headers every HTML page and browse rewrite carries: the toolbar-widened CSP on Preview, none elsewhere. */
	readonly pageHeaders: HeaderFields;
	/** `MAINTENANCE_MODE`: Markdown answers become the 503 maintenance notice. */
	readonly maintenance: boolean;
}

const RETIRED: HeaderFields = { "X-Robots-Tag": "noindex" };
const NEGOTIATED: HeaderFields = { Vary: "Accept", Link: SITE_SEARCH_LINK };

/**
 * The site's routing middleware: the same URL serves HTML or Markdown by
 * `Accept`, with `Vary: Accept` keeping CDN variants apart; explicit recipe
 * browse submissions rewrite to the browse function; every answer for a
 * retired page is `noindex`. A pure Request to Response function over
 * Vercel's `next` and `rewrite` response conventions.
 */
export function createMiddleware({
	markdownRoutes,
	retiredPaths,
	pageHeaders,
	maintenance,
}: MiddlewareOptions): (request: Request) => Response {
	return function middleware(request) {
		const { pathname } = new URL(request.url);
		const indexing: HeaderFields = retiredPaths.has(normalizePagePath(pathname))
			? RETIRED
			: {};

		const negotiated = agentResponse(request, {
			markdownRoutes,
			maintenance,
			headers: indexing,
		});
		if (negotiated) return negotiated;

		const browse = recipeBrowseDestination(request);
		if (browse) {
			return rewrite(browse, {
				headers: {
					"Cache-Control": "no-store",
					...NEGOTIATED,
					...pageHeaders,
					...indexing,
				},
			});
		}

		const variants: HeaderFields = shouldNegotiate(pathname, request.method)
			? NEGOTIATED
			: {};
		return next({ headers: { ...pageHeaders, ...indexing, ...variants } });
	};
}

/** The page keys of retired recipes and blog categories, whose pages stay up as notices. */
export function retiredPagePaths(
	recipes: readonly { readonly id: string }[],
	categories: readonly { readonly slug: string }[],
): ReadonlySet<string> {
	return new Set([
		...recipes.map(({ id }) => `/recipes/${id}`),
		...categories.map(({ slug }) => `/blog/category/${slug}`),
	]);
}
