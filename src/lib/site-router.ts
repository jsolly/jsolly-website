// The site's request router, as a deployment runs it: a pure function from
// Request to Routing (edge-routing.ts) over the build's route manifest and the
// deployment's environment, which the entry module (middleware.ts) alone reads
// from the generated module and `process.env`.
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes.
import retiredRecipes from "../components/recipes/retired-recipes.json";
import { SITE_SEARCH_LINK } from "../content/constants.js";
import {
	markdownSiblingPath,
	normalizePagePath,
	shouldNegotiate,
} from "./accept-negotiate.js";
import { agentRouter } from "./agent-response.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes.
import retiredCategories from "./blog/retired-categories.json";
import { parseMaintenanceMode, parseVercelEnv } from "./build-env.js";
import { previewResponseHeaders } from "./csp-policy.js";
import {
	type HeaderFields,
	joinHeaderFields,
	type Routing,
	RoutingConfigError,
	type RoutingConfigProblem,
} from "./edge-routing.js";
import { recipeBrowseDestination } from "./recipe-browse-route.js";

/** The two environment variables a deployment's router reads, both named so neither can be forgotten. */
interface DeploymentEnv {
	readonly VERCEL_ENV: string | undefined;
	readonly MAINTENANCE_MODE: string | undefined;
}

// Every constant set is joined like any other, so each is checked and frozen.
const INDEXABLE = joinHeaderFields();
const RETIRED = joinHeaderFields({ "x-robots-tag": "noindex" });
const UNCACHED = joinHeaderFields({ "cache-control": "no-store" });
const NEGOTIATED = joinHeaderFields({ vary: "Accept", link: SITE_SEARCH_LINK });
const UNSAFE_IN_SEGMENT = /[?#\\]/u;

/** Page keys that remain only as `noindex` retirement notices. */
const RETIRED_PATHS: ReadonlySet<string> = new Set([
	...retiredRecipes.map(({ id }) => `/recipes/${id}`),
	...retiredCategories.map(({ slug }) => `/blog/category/${slug}`),
]);

type PageKeyRole = Extract<
	RoutingConfigProblem,
	{ reason: "page-key" }
>["role"];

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
 * All checks run here, before the first request: an unknown `VERCEL_ENV` or
 * `MAINTENANCE_MODE` throws, and so does a RoutingConfigError for a Markdown
 * route key or retired path not written as `normalizePagePath` writes it, a
 * route whose sibling is not the key's own `.md` path, or a header field that
 * is malformed or set twice in one answer.
 */
export function siteRouter(
	markdownRoutes: ReadonlyMap<string, string>,
	env: DeploymentEnv,
): (request: Request) => Routing {
	const pageHeaders = previewResponseHeaders(parseVercelEnv(env.VERCEL_ENV));
	const maintenance = parseMaintenanceMode(env.MAINTENANCE_MODE);
	for (const [key, sibling] of markdownRoutes) {
		requirePageKey(key, "Markdown route");
		const expected = markdownSiblingPath(key);
		if (sibling !== expected) {
			throw new RoutingConfigError({
				reason: "markdown-sibling",
				key,
				sibling,
				expected,
			});
		}
	}
	for (const key of RETIRED_PATHS) requirePageKey(key, "retired page");

	// Each kind of answer, with `indexing` added to its headers. `agentRouter`
	// joins its own answers' headers when it is built, so building it for live
	// and for retired pages checks those twice, both times before any request.
	const answersFor = (indexing: HeaderFields) => ({
		agent: agentRouter({ markdownRoutes, maintenance, headers: indexing }),
		browse: joinHeaderFields(pageHeaders, NEGOTIATED, UNCACHED, indexing),
		page: joinHeaderFields(pageHeaders, NEGOTIATED, indexing),
		file: joinHeaderFields(pageHeaders, indexing),
	});
	const live = answersFor(INDEXABLE);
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
		if (destination !== null) {
			return { kind: "rewrite", destination, headers: browse };
		}
		return {
			kind: "continue",
			headers: shouldNegotiate(pathname, request.method) ? page : file,
		};
	};
}

/**
 * Throws unless `key` is a page key as `normalizePagePath` writes it: `/`, or
 * decoded `/`-separated names with no trailing slash or `.md`, none of them
 * empty, `.` or `..`, and none holding `?`, `#` or `\`, which a URL would read
 * as something other than a page.
 */
function requirePageKey(key: string, role: PageKeyRole): void {
	const [root, ...segments] = key.split("/");
	const isPageKey =
		key === "/" ||
		(root === "" &&
			segments.every(
				(segment) =>
					segment !== "" &&
					segment !== "." &&
					segment !== ".." &&
					!UNSAFE_IN_SEGMENT.test(segment),
			) &&
			normalizePagePath(key) === key);
	if (!isPageKey) {
		throw new RoutingConfigError({ reason: "page-key", role, key });
	}
}
