// The site's request router, as a deployment runs it: Request to a Vercel
// Routing Middleware answer over the build's route manifest and the
// deployment's environment, which the entry module (middleware.ts) alone reads
// from the generated module and `process.env`.
import { next, rewrite } from "@vercel/edge";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes.
import retiredRecipes from "../components/recipes/retired-recipes.json";
import { SITE_SEARCH_LINK } from "../content/constants.js";
import { normalizePagePath, shouldNegotiate } from "./accept-negotiate.js";
import { agentRouter } from "./agent-response.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes.
import retiredCategories from "./blog/retired-categories.json";
import { parseMaintenanceMode, parseVercelEnv } from "./build-env.js";
import { previewResponseHeaders } from "./csp-policy.js";
import { recipeBrowseDestination } from "./recipe-browse-route.js";

/** The two environment variables a deployment's router reads, both named so neither can be forgotten. */
interface DeploymentEnv {
	readonly VERCEL_ENV: string | undefined;
	readonly MAINTENANCE_MODE: string | undefined;
}

const RETIRED = { "x-robots-tag": "noindex" };
const UNCACHED = { "cache-control": "no-store" };
const NEGOTIATED = { vary: "Accept", link: SITE_SEARCH_LINK };

/** Page keys that remain only as `noindex` retirement notices. */
const RETIRED_PATHS: ReadonlySet<string> = new Set([
	...retiredRecipes.map(({ id }) => `/recipes/${id}`),
	...retiredCategories.map(({ slug }) => `/blog/category/${slug}`),
]);

/**
 * The router a deployment of a build with `markdownRoutes` (published page
 * key to its generated static `.md` sibling) runs under `env`:
 * - the same URL serves HTML or Markdown by `Accept`, with `Vary: Accept`;
 * - an explicit recipe browse submission rewrites to the browse function, uncached;
 * - every answer for a retired page is `noindex`;
 * - on Vercel Preview deployments, pages, files and browse rewrites carry the
 *   Preview-widened `vercel.ts` policy;
 * - under `MAINTENANCE_MODE`, Markdown answers become the 503 maintenance notice.
 *
 * An unknown `VERCEL_ENV` or `MAINTENANCE_MODE` throws here, before the first
 * request.
 */
export function siteRouter(
	markdownRoutes: ReadonlyMap<string, string>,
	env: DeploymentEnv,
): (request: Request) => Response {
	const pageHeaders = previewResponseHeaders(parseVercelEnv(env.VERCEL_ENV));
	const maintenance = parseMaintenanceMode(env.MAINTENANCE_MODE);

	// Each kind of answer, with `indexing` added to its headers.
	const answersFor = (indexing: Readonly<Record<string, string>>) => ({
		agent: agentRouter({ markdownRoutes, maintenance, headers: indexing }),
		browse: { ...pageHeaders, ...NEGOTIATED, ...UNCACHED, ...indexing },
		page: { ...pageHeaders, ...NEGOTIATED, ...indexing },
		file: { ...pageHeaders, ...indexing },
	});
	const live = answersFor({});
	const retired = answersFor(RETIRED);

	return function route(request) {
		const { pathname } = new URL(request.url);
		// `normalizePagePath` never throws: a path with a malformed escape keeps
		// its raw spelling, so it is retired only if that exact spelling is
		// listed, and otherwise is an unknown page (the Markdown 404, or the
		// static host's own answer).
		const { agent, browse, page, file } = RETIRED_PATHS.has(
			normalizePagePath(pathname),
		)
			? retired
			: live;

		const agentAnswer = agent(request);
		if (agentAnswer !== null) return agentAnswer;

		const destination = recipeBrowseDestination(request);
		if (destination !== null) return rewrite(destination, { headers: browse });
		return next({
			headers: shouldNegotiate(pathname, request.method) ? page : file,
		});
	};
}
