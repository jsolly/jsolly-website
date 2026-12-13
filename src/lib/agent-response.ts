import {
	isMarkdownSiblingPath,
	normalizePagePath,
	preferredType,
	shouldNegotiate,
} from "./accept-negotiate.js";
import {
	disjointHeaders,
	type HeaderFields,
	type Routing,
} from "./edge-routing.js";

/**
 * The site's agent-facing Markdown, which the core asks for and never imports:
 * the deployment binds the published content, tests bind their own.
 */
export interface AgentPages {
	/** A page key's inline Markdown body, or `null` when the key has no inline page. */
	readonly page: (pageKey: string, origin: string) => string | null;
	/** The body of every Markdown 404. */
	readonly notFound: (origin: string) => string;
	/** The body of every Markdown answer while the site is offline. */
	readonly maintenance: (origin: string) => string;
	/** Ends a body with the Search section every emitted Markdown body carries. */
	readonly withSearch: (body: string) => string;
	/** The `Link: rel="search"` value every negotiated answer carries. */
	readonly searchLink: string;
}

/** What the deployment and the caller decide about every negotiated answer. */
export interface AgentRoutingOptions {
	/**
	 * Published page key to its generated static `.md` sibling. Only the
	 * route/file pairs enter the edge bundle, never the bodies.
	 */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** The inline bodies, notices and search discovery the answers carry. */
	readonly pages: AgentPages;
	/** `MAINTENANCE_MODE`: every Markdown answer is the 503 maintenance notice. */
	readonly maintenance: boolean;
	/**
	 * Headers every answer carries besides its own, such as a retired page's
	 * `X-Robots-Tag`; naming a header the answer sets itself throws.
	 */
	readonly headers: HeaderFields;
}

type MarkdownStatus = 200 | 404 | 503;

/**
 * Where a negotiated request goes: its Markdown or 406 answer, or null to
 * fall through to the HTML page or the static file. An unacceptable `Accept`
 * is refused before maintenance is considered: the 406 holds whether or not
 * the site is offline.
 */
export function agentRouting(
	request: Request,
	options: AgentRoutingOptions,
): Routing | null {
	const url = new URL(request.url);
	if (!shouldNegotiate(url.pathname, request.method)) return null;

	const chosen = isMarkdownSiblingPath(url.pathname)
		? "text/markdown"
		: preferredType(request.headers.get("accept"));
	switch (chosen) {
		case null:
			return {
				kind: "respond",
				response: notAcceptable(request, options.headers),
			};
		case "text/html":
			return null;
		case "text/markdown":
			return options.maintenance
				? {
						kind: "respond",
						response: markdownBody(
							request,
							options.pages.maintenance(url.origin),
							503,
							options,
						),
					}
				: markdownRouting(request, url, options);
		default:
			return unproduced(chosen);
	}
}

/** Compile-time proof that every produced media type has an answer above. */
function unproduced(type: never): never {
	throw new Error(`No answer for the produced type ${JSON.stringify(type)}.`);
}

/**
 * A page with a generated sibling is served from that static file, in place
 * when the request names it already; an inline page is answered here; any
 * other key gets the Markdown 404.
 */
function markdownRouting(
	request: Request,
	url: URL,
	options: AgentRoutingOptions,
): Routing {
	const pageKey = normalizePagePath(url.pathname);
	const sibling = options.markdownRoutes.get(pageKey);
	if (sibling !== undefined) {
		const destination = new URL(url);
		destination.pathname = sibling.split("/").map(encodeURIComponent).join("/");
		destination.search = "";
		const headers = markdownHeaders(options);
		return url.pathname === destination.pathname
			? { kind: "continue", headers }
			: { kind: "rewrite", destination, headers };
	}
	const pageBody = options.pages.page(pageKey, url.origin);
	return {
		kind: "respond",
		response:
			pageBody === null
				? markdownBody(
						request,
						options.pages.notFound(url.origin),
						404,
						options,
					)
				: markdownBody(request, pageBody, 200, options),
	};
}

function markdownBody(
	request: Request,
	body: string,
	status: MarkdownStatus,
	options: AgentRoutingOptions,
): Response {
	return new Response(
		request.method === "HEAD" ? null : options.pages.withSearch(body),
		{ status, headers: markdownHeaders(options) },
	);
}

function markdownHeaders({ headers, pages }: AgentRoutingOptions): Headers {
	return disjointHeaders(
		{
			"content-type": "text/markdown; charset=utf-8",
			"cache-control": "public, max-age=0, must-revalidate",
			vary: "Accept",
			link: pages.searchLink,
		},
		headers,
	);
}

function notAcceptable(request: Request, extra: HeaderFields): Response {
	return new Response(
		request.method === "HEAD"
			? null
			: "Not Acceptable. This resource is available as text/html or text/markdown.",
		{
			status: 406,
			headers: disjointHeaders(
				{ "content-type": "text/plain; charset=utf-8", vary: "Accept" },
				extra,
			),
		},
	);
}
