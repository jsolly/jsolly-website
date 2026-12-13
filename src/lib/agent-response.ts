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

/** Header names to values, as `Headers` and Vercel's `next`/`rewrite` accept them. */
export type HeaderFields = Readonly<Record<string, string>>;

/** What the deployment and the caller decide about every negotiated answer. */
export interface AgentResponseOptions {
	/**
	 * Published page key to its generated static `.md` sibling. Only the
	 * route/file pairs enter the edge bundle, never the bodies.
	 */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** `MAINTENANCE_MODE`: every Markdown answer is the 503 maintenance notice. */
	readonly maintenance: boolean;
	/** Headers every answer carries besides its own, such as a retired page's `X-Robots-Tag`. */
	readonly headers: HeaderFields;
}

/** Markdown / 406 response, or null to fall through to HTML or the static file. */
export function agentResponse(
	request: Request,
	{ markdownRoutes, maintenance, headers }: AgentResponseOptions,
): Response | null {
	const url = new URL(request.url);
	if (!shouldNegotiate(url.pathname, request.method)) return null;

	if (!isMarkdownSiblingPath(url.pathname)) {
		const chosen = preferredType(request.headers.get("accept"));
		if (chosen === null) return notAcceptable(request, headers);
		if (chosen === "text/html") return null;
	}
	if (maintenance) {
		return markdownBody(request, maintenanceMarkdown(url.origin), 503, headers);
	}
	return markdownResponse(request, url, markdownRoutes, headers);
}

function markdownResponse(
	request: Request,
	url: URL,
	markdownRoutes: ReadonlyMap<string, string>,
	extra: HeaderFields,
): Response {
	const origin = url.origin;
	const pageKey = normalizePagePath(url.pathname);
	const sibling = markdownRoutes.get(pageKey);
	if (sibling) {
		const destination = new URL(url);
		destination.pathname = sibling.split("/").map(encodeURIComponent).join("/");
		destination.search = "";
		const headers = markdownHeaders(extra);
		return url.pathname === destination.pathname
			? next({ headers })
			: rewrite(destination, { headers });
	}
	const pageBody = markdownForPath(pageKey, origin);
	const status = pageBody ? 200 : 404;
	const body = pageBody ?? notFoundMarkdown(origin);
	return markdownBody(request, body, status, extra);
}

function markdownBody(
	request: Request,
	body: string,
	status: number,
	extra: HeaderFields,
): Response {
	const headers = markdownHeaders(extra);
	if (request.method.toUpperCase() === "HEAD") {
		return new Response(null, { status, headers });
	}
	return new Response(withSiteSearch(body), { status, headers });
}

function markdownHeaders(extra: HeaderFields): Headers {
	return new Headers({
		...extra,
		"content-type": "text/markdown; charset=utf-8",
		"cache-control": "public, max-age=0, must-revalidate",
		vary: "Accept",
		link: SITE_SEARCH_LINK,
	});
}

function notAcceptable(request: Request, extra: HeaderFields): Response {
	const headers = new Headers({
		...extra,
		"content-type": "text/plain; charset=utf-8",
		vary: "Accept",
	});
	return new Response(
		request.method.toUpperCase() === "HEAD"
			? null
			: "Not Acceptable. This resource is available as text/html or text/markdown.",
		{
			status: 406,
			headers,
		},
	);
}
