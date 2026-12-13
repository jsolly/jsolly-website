import {
	markdownSiblingPath,
	normalizePagePath,
	shouldNegotiate,
} from "./accept-negotiate.js";
import { type AgentPages, agentRouting } from "./agent-response.js";
import {
	disjointHeaders,
	type HeaderFields,
	type Routing,
	RoutingConfigError,
} from "./edge-routing.js";
import { recipeBrowseDestination } from "./recipe-browse-route.mjs";

/** The deployment facts the site's router decides with, bound once by the entry module. */
export interface RouterOptions {
	/** Published page key to its generated static `.md` sibling (the build's route manifest). */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** The inline portfolio bodies, notices and search discovery Markdown answers carry. */
	readonly pages: AgentPages;
	/** Page keys that remain only as `noindex` retirement notices. */
	readonly retiredPaths: ReadonlySet<string>;
	/** Headers every HTML page and browse rewrite carries, such as a deployment's own policy. */
	readonly pageHeaders: HeaderFields;
	/** Markdown answers become the 503 maintenance notice. */
	readonly maintenance: boolean;
}

const NONE: HeaderFields = {};
const RETIRED: HeaderFields = { "x-robots-tag": "noindex" };
const UNCACHED: HeaderFields = { "cache-control": "no-store" };
const UNSAFE_IN_SEGMENT = /[?#\\]/u;

/**
 * The site's request router: the same URL serves HTML or Markdown by
 * `Accept`, with `Vary: Accept` keeping CDN variants apart; explicit recipe
 * browse submissions rewrite to the browse function, uncached; every answer
 * for a retired page is `noindex`. A pure Request to Routing function.
 *
 * Options are checked here, before any request: a page key or retired path
 * that `normalizePagePath` would write differently (and so never match), a
 * sibling other than the key's own `.md` path, or page headers that name a
 * header the router sets itself throws a RoutingConfigError.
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
	// Every answer below draws its headers from these sets, so proving them
	// disjoint once means no request can meet a header named twice.
	disjointHeaders(pageHeaders, negotiated, UNCACHED, RETIRED);

	return function route(request) {
		const { pathname } = new URL(request.url);
		const indexing = retiredPaths.has(normalizePagePath(pathname))
			? RETIRED
			: NONE;

		const agentAnswer = agentRouting(request, {
			markdownRoutes,
			pages,
			maintenance,
			headers: indexing,
		});
		if (agentAnswer !== null) return agentAnswer;

		const browse = recipeBrowseDestination(request);
		if (browse !== null) {
			return {
				kind: "rewrite",
				destination: browse,
				headers: disjointHeaders(pageHeaders, negotiated, UNCACHED, indexing),
			};
		}

		const variants = shouldNegotiate(pathname, request.method)
			? negotiated
			: NONE;
		return {
			kind: "continue",
			headers: disjointHeaders(pageHeaders, variants, indexing),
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
