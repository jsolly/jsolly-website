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
	/** Fields every HTML page and browse rewrite carries, such as a deployment's own policy. */
	readonly pageHeaders: HeaderFields;
	/** Markdown answers become the 503 maintenance notice. */
	readonly maintenance: boolean;
}

const NONE: HeaderFields = {};
const RETIRED: HeaderFields = { "x-robots-tag": "noindex" };
const UNCACHED: HeaderFields = { "cache-control": "no-store" };
const UNSAFE_IN_SEGMENT = /[?#\\]/u;

/**
 * The site's request router, a pure Request to Routing function:
 * - the same URL serves HTML or Markdown by `Accept`, with `Vary: Accept`;
 * - an explicit recipe browse submission rewrites to the browse function, uncached;
 * - every answer for a retired page is `noindex`.
 *
 * Every option is checked and every answer's header fields joined here, once:
 * a page key or retired path not in `normalizePagePath` form, a sibling other
 * than the key's own `.md` path, or a header field that is malformed or set
 * twice throws a RoutingConfigError before any request.
 */
export function createRouter({
	markdownRoutes,
	pages,
	retiredPaths,
	pageHeaders,
	maintenance,
}: RouterOptions): (request: Request) => Routing {
	for (const [pageKey, sibling] of markdownRoutes) {
		requirePageKey(pageKey, "Markdown route");
		const expected = markdownSiblingPath(pageKey);
		if (sibling !== expected) {
			throw new RoutingConfigError(
				`The Markdown route ${JSON.stringify(pageKey)} must map to ${JSON.stringify(expected)}, but maps to ${JSON.stringify(sibling)}.`,
			);
		}
	}
	for (const pageKey of retiredPaths) requirePageKey(pageKey, "retired page");

	const negotiated: HeaderFields = { vary: "Accept", link: pages.searchLink };
	const answers = (indexing: HeaderFields) => ({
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
	const live = answers(NONE);
	const retired = answers(RETIRED);

	return function route(request) {
		const { pathname } = new URL(request.url);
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
function requirePageKey(key: string, role: string): void {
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
		throw new RoutingConfigError(
			`The ${role} ${JSON.stringify(key)} is not a page key: "/" or decoded "/"-separated names, without a trailing slash, ".md", "." or ".." segments, "?", "#" or "\\".`,
		);
	}
}
