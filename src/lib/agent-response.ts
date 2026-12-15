import {
	maintenanceMarkdown,
	markdownForPath,
	notFoundMarkdown,
	withSiteSearch,
} from "../content/agent-pages.js";
import { SITE_SEARCH_LINK } from "../content/constants.js";
import {
	isMarkdownSiblingPath,
	normalizePagePath,
	preferredType,
	shouldNegotiate,
} from "./accept-negotiate.js";
import {
	type HeaderFields,
	joinHeaderFields,
	type Routing,
} from "./edge-routing.js";

/** What the deployment and the router decide about every negotiated answer. */
interface AgentRouterOptions {
	/** Published page key to its generated static `.md` sibling: route/file pairs, never bodies. */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** `MAINTENANCE_MODE`: every Markdown answer is the 503 maintenance notice. */
	readonly maintenance: boolean;
	/** Fields every answer carries besides its own, such as a retired page's `X-Robots-Tag`. */
	readonly headers: HeaderFields;
}

type MarkdownStatus = 200 | 404 | 503;

const NOT_ACCEPTABLE =
	"Not Acceptable. This resource is available as text/html or text/markdown.";

/**
 * The negotiated answers: a request's Markdown or 406 answer, or `null` to
 * fall through to the HTML page or the static file. Every Markdown body ends
 * with the site's Search section, and every Markdown answer links the search. An unacceptable `Accept`
 * is refused before maintenance is considered, so the 406 holds offline too.
 * Every answer's header fields are joined once, here, so `headers` naming a
 * field an answer sets itself throws a RoutingConfigError before any request.
 */
export function agentRouter({
	markdownRoutes,
	maintenance,
	headers,
}: AgentRouterOptions): (request: Request) => Routing | null {
	const markdownHeaders = joinHeaderFields(
		{
			"content-type": "text/markdown; charset=utf-8",
			"cache-control": "public, max-age=0, must-revalidate",
			vary: "Accept",
			link: SITE_SEARCH_LINK,
		},
		headers,
	);
	const refusalHeaders = joinHeaderFields(
		{ "content-type": "text/plain; charset=utf-8", vary: "Accept" },
		headers,
	);

	const markdown = (
		request: Request,
		body: string,
		status: MarkdownStatus,
	): Extract<Routing, { kind: "respond" }> => ({
		kind: "respond",
		response: new Response(
			request.method === "HEAD" ? null : withSiteSearch(body),
			{ status, headers: markdownHeaders },
		),
	});

	// A page with a generated sibling is served from that static file, in
	// place when the request names it already; a page this module has a body
	// for is answered here; any other key gets the Markdown 404.
	const markdownRouting = (request: Request, url: URL): Routing => {
		const pageKey = normalizePagePath(url.pathname);
		const sibling = markdownRoutes.get(pageKey);
		if (sibling !== undefined) {
			const destination = new URL(url);
			destination.pathname = sibling
				.split("/")
				.map(encodeURIComponent)
				.join("/");
			destination.search = "";
			return url.pathname === destination.pathname
				? { kind: "continue", headers: markdownHeaders }
				: { kind: "rewrite", destination, headers: markdownHeaders };
		}
		const pageBody = markdownForPath(pageKey, url.origin);
		return pageBody === null
			? markdown(request, notFoundMarkdown(url.origin), 404)
			: markdown(request, pageBody, 200);
	};

	return function agentRoute(request) {
		const url = new URL(request.url);
		if (!shouldNegotiate(url.pathname, request.method)) return null;

		const chosen = isMarkdownSiblingPath(url.pathname)
			? "text/markdown"
			: preferredType(request.headers.get("accept"));
		switch (chosen) {
			case null:
				return {
					kind: "respond",
					response: new Response(
						request.method === "HEAD" ? null : NOT_ACCEPTABLE,
						{ status: 406, headers: refusalHeaders },
					),
				};
			case "text/html":
				return null;
			case "text/markdown":
				return maintenance
					? markdown(request, maintenanceMarkdown(url.origin), 503)
					: markdownRouting(request, url);
			default:
				return unproduced(chosen);
		}
	};
}

/** Compile-time proof that every produced media type has an answer above. */
function unproduced(type: never): never {
	throw new Error(`No answer for the produced type ${String(type)}.`);
}
