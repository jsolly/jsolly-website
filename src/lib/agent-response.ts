import { next, rewrite } from "@vercel/edge";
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

/** What the deployment and the router decide about every negotiated answer. */
interface AgentRouterOptions {
	/** Every published page as `/path/`. One `markdownForPath` has no body for has a generated static `.md` sibling. */
	readonly routes: ReadonlySet<string>;
	/** `MAINTENANCE_MODE`: every Markdown answer is the 503 maintenance notice. */
	readonly maintenance: boolean;
	/** Fields every answer carries besides its own, such as a retired page's `X-Robots-Tag`. */
	readonly headers: Readonly<Record<string, string>>;
}

type MarkdownStatus = 200 | 404 | 503;

const NOT_ACCEPTABLE =
	"Not Acceptable. This resource is available as text/html or text/markdown.";

/**
 * The negotiated answers: a request's Markdown or 406 answer, or `null` to
 * fall through to the HTML page or the static file. Every Markdown body ends
 * with the site's Search section, and every Markdown answer links the search.
 * An unacceptable `Accept` is refused before maintenance is considered, so the
 * 406 holds offline too.
 */
export function agentRouter({
	routes,
	maintenance,
	headers,
}: AgentRouterOptions): (request: Request) => Response | null {
	const markdownHeaders = {
		"content-type": "text/markdown; charset=utf-8",
		"cache-control": "public, max-age=0, must-revalidate",
		vary: "Accept",
		link: SITE_SEARCH_LINK,
		...headers,
	};
	const refusalHeaders = {
		"content-type": "text/plain; charset=utf-8",
		vary: "Accept",
		...headers,
	};

	const markdown = (
		request: Request,
		body: string,
		status: MarkdownStatus,
	): Response =>
		new Response(request.method === "HEAD" ? null : withSiteSearch(body), {
			status,
			headers: markdownHeaders,
		});

	// A page this module has a body for is answered here; any other published
	// page is served from its generated sibling, in place when the request names
	// it already; any other key gets the Markdown 404.
	const markdownAnswer = (request: Request, url: URL): Response => {
		const pageKey = normalizePagePath(url.pathname);
		const pageBody = markdownForPath(pageKey, url.origin);
		if (pageBody !== null) return markdown(request, pageBody, 200);
		if (!routes.has(`${pageKey}/`)) {
			return markdown(request, notFoundMarkdown(url.origin), 404);
		}
		const destination = new URL(url);
		destination.pathname = `${pageKey}.md`
			.split("/")
			.map(encodeURIComponent)
			.join("/");
		destination.search = "";
		return url.pathname === destination.pathname
			? next({ headers: markdownHeaders })
			: rewrite(destination, { headers: markdownHeaders });
	};

	return function agentRoute(request) {
		const url = new URL(request.url);
		if (!shouldNegotiate(url.pathname, request.method)) return null;

		const chosen = isMarkdownSiblingPath(url.pathname)
			? "text/markdown"
			: preferredType(request.headers.get("accept"));
		if (chosen === null) {
			return new Response(request.method === "HEAD" ? null : NOT_ACCEPTABLE, {
				status: 406,
				headers: refusalHeaders,
			});
		}
		if (chosen === "text/html") return null;
		return maintenance
			? markdown(request, maintenanceMarkdown(url.origin), 503)
			: markdownAnswer(request, url);
	};
}
