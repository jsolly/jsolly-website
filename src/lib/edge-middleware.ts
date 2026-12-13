import { next, rewrite } from "@vercel/edge";
import { config as vercelConfig } from "../../vercel.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredRecipes from "../components/recipes/retired-recipes.json";
import { SITE_SEARCH_LINK } from "../content/constants.js";
import {
	appendVaryAccept,
	normalizePagePath,
	shouldNegotiate,
} from "./accept-negotiate.js";
import { agentResponse } from "./agent-response.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredCategories from "./blog/retired-categories.json";
import type { VercelEnv } from "./build-env.js";
import { previewResponseHeaders } from "./csp-policy.js";
import { recipeBrowseDestination } from "./recipe-browse-route.mjs";

/** The deployment facts middleware.ts binds once, at the Vercel boundary. */
export interface MiddlewareOptions {
	/** Published page key to its generated static `.md` sibling (the build's route manifest). */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** Vercel's deployment target: Preview widens the header CSP for the Vercel Toolbar. */
	readonly vercelEnv: VercelEnv | undefined;
	/** `MAINTENANCE_MODE`: Markdown answers become the 503 maintenance notice. */
	readonly maintenance: boolean;
}

/**
 * The site's routing middleware: the same URL serves HTML or Markdown by
 * `Accept`, with `Vary: Accept` keeping CDN variants apart; explicit recipe
 * browse submissions rewrite to the browse function; retired pages are
 * `noindex`. A pure Request to Response function over Vercel's `next` and
 * `rewrite` response conventions.
 */
export function createMiddleware({
	markdownRoutes,
	vercelEnv,
	maintenance,
}: MiddlewareOptions): (request: Request) => Response {
	const previewHeaders = previewResponseHeaders(vercelEnv, vercelConfig);
	const retiredPaths: ReadonlySet<string> = new Set([
		...retiredRecipes.map(({ id }) => `/recipes/${id}`),
		...retiredCategories.map(({ slug }) => `/blog/category/${slug}`),
	]);

	return function middleware(request) {
		const url = new URL(request.url);
		const retired = retiredPaths.has(normalizePagePath(url.pathname));

		const negotiated = agentResponse(request, { markdownRoutes, maintenance });
		if (negotiated) {
			if (retired) negotiated.headers.set("X-Robots-Tag", "noindex");
			return negotiated;
		}

		const browse = recipeBrowseDestination(request);
		if (browse) {
			return rewrite(browse, {
				headers: {
					"Cache-Control": "no-store",
					Vary: "Accept",
					Link: SITE_SEARCH_LINK,
					...previewHeaders,
				},
			});
		}

		const response = next({ headers: previewHeaders });
		if (retired) response.headers.set("X-Robots-Tag", "noindex");
		if (shouldNegotiate(url.pathname, request.method)) {
			appendVaryAccept(response.headers);
			response.headers.append("Link", SITE_SEARCH_LINK);
		}
		return response;
	};
}
