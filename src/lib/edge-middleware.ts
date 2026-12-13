import {
	markdownSiblingPath,
	normalizePagePath,
	shouldNegotiate,
} from "./accept-negotiate.js";
import { type AgentPages, agentRouter } from "./agent-response.js";
import {
	type HeaderFields,
	joinHeaderFields,
	type Routing,
	RoutingConfigError,
	type RoutingConfigProblem,
} from "./edge-routing.js";
import { recipeBrowseDestination } from "./recipe-browse-route.mjs";

/** The deployment facts the site's router decides with, bound once by the entry module. */
export interface RouterOptions {
	/** Published page key to its generated static `.md` sibling (the build's route manifest). */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** The portfolio page bodies, notices and search discovery Markdown answers carry. */
	readonly pages: AgentPages;
	/** Page keys that remain only as `noindex` retirement notices. */
	readonly retiredPaths: ReadonlySet<string>;
	/** Header fields every page, file and browse rewrite carries, such as a deployment's own policy. */
	readonly pageHeaders: HeaderFields;
	/** Markdown answers become the 503 maintenance notice. */
	readonly maintenance: boolean;
}

// Every constant set is joined like any other, so each is checked and frozen.
const INDEXABLE = joinHeaderFields();
const RETIRED = joinHeaderFields({ "x-robots-tag": "noindex" });
const UNCACHED = joinHeaderFields({ "cache-control": "no-store" });
const UNSAFE_IN_SEGMENT = /[?#\\]/u;

type PageKeyRole = Extract<
	RoutingConfigProblem,
	{ reason: "page-key" }
>["role"];

/**
 * The site's request router, a pure function from Request to Routing:
 * - the same URL serves HTML or Markdown by `Accept`, with `Vary: Accept`;
 * - an explicit recipe browse submission rewrites to the browse function, uncached;
 * - every answer for a retired page is `noindex`.
 *
 * All checks run here, before the first request, and throw a
 * RoutingConfigError: a Markdown route key or retired path not written as
 * `normalizePagePath` writes it, a route whose sibling is not the key's own
 * `.md` path, or a header field that is malformed or set twice in one answer.
 */
export function createRouter({
	markdownRoutes,
	pages,
	retiredPaths,
	pageHeaders,
	maintenance,
}: RouterOptions): (request: Request) => Routing {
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
	for (const key of retiredPaths) requirePageKey(key, "retired page");

	const negotiated = joinHeaderFields({
		vary: "Accept",
		link: pages.searchLink,
	});
	// Each kind of answer, with `indexing` added to its headers. `agentRouter`
	// joins its own answers' headers when it is built, so building it for live
	// and for retired pages checks those twice, both times before any request.
	const answersFor = (indexing: HeaderFields) => ({
		agent: agentRouter({
			markdownRoutes,
			pages,
			maintenance,
			headers: indexing,
		}),
		browse: joinHeaderFields(pageHeaders, negotiated, UNCACHED, indexing),
		page: joinHeaderFields(pageHeaders, negotiated, indexing),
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
		const { agent, browse, page, file } = retiredPaths.has(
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
