import { next, rewrite } from "@vercel/edge";
import {
	isMarkdownSiblingPath,
	normalizePagePath,
	preferredType,
	shouldNegotiate,
} from "./accept-negotiate.js";

/** Header names to values, as a deployment fact or an answer layer spells them. */
export type HeaderFields = Readonly<Record<string, string>>;

/**
 * The site's agent-facing Markdown, which the core asks for and never imports:
 * the deployment binds the published content, tests bind their own.
 */
export interface AgentPages {
	/** A page key's inline Markdown body, or `undefined` when no inline page exists. */
	readonly page: (pageKey: string, origin: string) => string | undefined;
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
export interface AgentResponseOptions {
	/**
	 * Published page key to its generated static `.md` sibling. Only the
	 * route/file pairs enter the edge bundle, never the bodies.
	 */
	readonly markdownRoutes: ReadonlyMap<string, string>;
	/** The inline bodies, notices and search discovery the answers carry. */
	readonly pages: AgentPages;
	/** `MAINTENANCE_MODE`: every Markdown answer is the 503 maintenance notice. */
	readonly maintenance: boolean;
	/** Headers every answer carries besides its own, such as a retired page's `X-Robots-Tag`. */
	readonly headers: HeaderFields;
}

type MarkdownStatus = 200 | 404 | 503;

/**
 * One `Headers` from layers of fields, each layer overriding the ones before
 * it whatever the case of its names.
 */
export function layeredHeaders(...layers: readonly HeaderFields[]): Headers {
	const headers = new Headers();
	for (const layer of layers) {
		for (const [name, value] of Object.entries(layer)) headers.set(name, value);
	}
	return headers;
}

/**
 * The Markdown or 406 answer for a negotiated request, or null to fall
 * through to the HTML page or the static file. An unacceptable `Accept` is
 * refused before maintenance is considered: the 406 holds whether or not the
 * site is offline.
 */
export function agentResponse(
	request: Request,
	options: AgentResponseOptions,
): Response | null {
	const url = new URL(request.url);
	if (!shouldNegotiate(url.pathname, request.method)) return null;

	const chosen = isMarkdownSiblingPath(url.pathname)
		? "text/markdown"
		: preferredType(request.headers.get("accept"));
	switch (chosen) {
		case null:
			return notAcceptable(request, options.headers);
		case "text/html":
			return null;
		case "text/markdown":
			return options.maintenance
				? markdownBody(
						request,
						options.pages.maintenance(url.origin),
						503,
						options,
					)
				: markdownResponse(request, url, options);
		default:
			return unproduced(chosen);
	}
}

/** Compile-time proof that every produced media type has an answer above. */
function unproduced(type: never): never {
	throw new Error(`No answer for the produced type ${JSON.stringify(type)}.`);
}

function markdownResponse(
	request: Request,
	url: URL,
	options: AgentResponseOptions,
): Response {
	const pageKey = normalizePagePath(url.pathname);
	const sibling = options.markdownRoutes.get(pageKey);
	if (sibling !== undefined) {
		const destination = new URL(url);
		destination.pathname = sibling.split("/").map(encodeURIComponent).join("/");
		destination.search = "";
		const headers = markdownHeaders(options);
		return url.pathname === destination.pathname
			? next({ headers })
			: rewrite(destination, { headers });
	}
	const pageBody = options.pages.page(pageKey, url.origin);
	return pageBody === undefined
		? markdownBody(request, options.pages.notFound(url.origin), 404, options)
		: markdownBody(request, pageBody, 200, options);
}

function markdownBody(
	request: Request,
	body: string,
	status: MarkdownStatus,
	options: AgentResponseOptions,
): Response {
	return new Response(
		request.method === "HEAD" ? null : options.pages.withSearch(body),
		{ status, headers: markdownHeaders(options) },
	);
}

function markdownHeaders({ headers, pages }: AgentResponseOptions): Headers {
	return layeredHeaders(headers, {
		"content-type": "text/markdown; charset=utf-8",
		"cache-control": "public, max-age=0, must-revalidate",
		vary: "Accept",
		link: pages.searchLink,
	});
}

function notAcceptable(request: Request, extra: HeaderFields): Response {
	return new Response(
		request.method === "HEAD"
			? null
			: "Not Acceptable. This resource is available as text/html or text/markdown.",
		{
			status: 406,
			headers: layeredHeaders(extra, {
				"content-type": "text/plain; charset=utf-8",
				vary: "Accept",
			}),
		},
	);
}
