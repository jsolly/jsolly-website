import type { VercelConfig } from "@vercel/config/v1";
import { next, rewrite } from "@vercel/edge";
import { normalizePagePath, shouldNegotiate } from "./accept-negotiate.js";
import {
	type AgentPages,
	agentResponse,
	type HeaderFields,
	layeredHeaders,
} from "./agent-response.js";
import { parseMaintenanceMode, parseVercelEnv } from "./build-env.js";
import { previewResponseHeaders } from "./csp-policy.js";
import type { Env } from "./ports.js";
import { recipeBrowseDestination } from "./recipe-browse-route.mjs";

/** The deployment facts middleware.ts binds once, at the Vercel boundary. */
export interface MiddlewareOptions {
	/** Published page key to its generated static `.md` sibling (the build's route manifest). */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** The inline portfolio bodies, notices and search discovery Markdown answers carry. */
	readonly pages: AgentPages;
	/** Page keys, as `normalizePagePath` writes them, that remain only as `noindex` retirement notices. */
	readonly retiredPaths: ReadonlySet<string>;
	/** Headers every HTML page and browse rewrite carries: the toolbar-widened CSP on Preview, none elsewhere. */
	readonly pageHeaders: HeaderFields;
	/** `MAINTENANCE_MODE`: Markdown answers become the 503 maintenance notice. */
	readonly maintenance: boolean;
}

/** The two environment variables a deployment's middleware reads, both named so neither can be forgotten. */
export type DeploymentEnv = Required<Env<"VERCEL_ENV" | "MAINTENANCE_MODE">>;

/**
 * The options a deployment's environment decides: `VERCEL_ENV` picks the page
 * headers (the Preview-widened `vercel.ts` policy, or none) and
 * `MAINTENANCE_MODE` the maintenance switch. An unknown value of either throws.
 */
export function deploymentSwitches(
	env: DeploymentEnv,
	vercelConfig: VercelConfig,
): Pick<MiddlewareOptions, "pageHeaders" | "maintenance"> {
	return {
		pageHeaders: previewResponseHeaders(
			parseVercelEnv(env.VERCEL_ENV),
			vercelConfig,
		),
		maintenance: parseMaintenanceMode(env.MAINTENANCE_MODE),
	};
}

const RETIRED: HeaderFields = { "x-robots-tag": "noindex" };
const UNCACHED: HeaderFields = { "cache-control": "no-store" };
// An absolute path to a generated sibling: at least one character before `.md`.
const MARKDOWN_SIBLING = /^\/.+\.md$/u;

/**
 * The site's routing middleware: the same URL serves HTML or Markdown by
 * `Accept`, with `Vary: Accept` keeping CDN variants apart; explicit recipe
 * browse submissions rewrite to the browse function; every answer for a
 * retired page is `noindex`. A pure Request to Response function over
 * Vercel's `next` and `rewrite` response conventions. A route that maps to
 * anything but an absolute `.md` path throws here, before any request.
 */
export function createMiddleware({
	markdownRoutes,
	pages,
	retiredPaths,
	pageHeaders,
	maintenance,
}: MiddlewareOptions): (request: Request) => Response {
	for (const [pageKey, sibling] of markdownRoutes) {
		if (!MARKDOWN_SIBLING.test(sibling)) {
			throw new Error(
				`The Markdown route for ${JSON.stringify(pageKey)} must be an absolute .md path, but is ${JSON.stringify(sibling)}.`,
			);
		}
	}
	const negotiated: HeaderFields = { vary: "Accept", link: pages.searchLink };

	return function middleware(request) {
		const { pathname } = new URL(request.url);
		const indexing: HeaderFields = retiredPaths.has(normalizePagePath(pathname))
			? RETIRED
			: {};

		const agentAnswer = agentResponse(request, {
			markdownRoutes,
			pages,
			maintenance,
			headers: indexing,
		});
		if (agentAnswer !== null) return agentAnswer;

		const browse = recipeBrowseDestination(request);
		if (browse !== null) {
			return rewrite(browse, {
				headers: layeredHeaders(UNCACHED, negotiated, pageHeaders, indexing),
			});
		}

		const variants: HeaderFields = shouldNegotiate(pathname, request.method)
			? negotiated
			: {};
		return next({ headers: layeredHeaders(pageHeaders, indexing, variants) });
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
