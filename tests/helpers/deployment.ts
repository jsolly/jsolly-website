import { readFile } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { extname, join, normalize } from "node:path";
import {
	getTransformedRoutes,
	type Header,
	isHandler,
	pathToRegexp,
	type Redirect,
} from "@vercel/routing-utils";
import siteMiddleware, {
	config as middlewareConfig,
} from "../../middleware.ts";
import { BROWSE_FRAGMENTS_DIR } from "../../src/components/recipes/recipe-browse-fragments.ts";
import { createBrowseHandler } from "../../src/components/recipes/recipe-browse-handler.ts";
import { config as rootConfig } from "../../vercel.ts";
import { DIST, ROOT } from "./built-site.ts";

// A Vercel deployment of a built site, served on a free loopback port: the
// project's compiled routes, then its Routing Middleware, then its functions
// and the static files, in Vercel's order. A browser treats 127.0.0.1 as a
// secure context, so real service workers install and control its pages.

/** A Vercel function: one web Request in, one Response out. */
type VercelFunction = (request: Request) => Promise<Response>;

/** Routing Middleware as Vercel runs it: a default export and its `config.matcher`. */
interface VercelMiddleware {
	readonly handler: (request: Request) => Response;
	/** The paths it runs on. */
	readonly matcher: readonly string[];
}

interface VercelSiteOptions {
	/** The directory Vercel serves as static files (a build's dist/). */
	readonly root: string;
	/** The project's redirect and header routes, compiled by compileRoutes below. */
	readonly routes: readonly CompiledRoute[];
	readonly middleware: VercelMiddleware;
	/** Each function by the exact path it answers. */
	readonly functions: Readonly<Record<string, VercelFunction>>;
}

/** One request the site answered, in arrival order. */
interface ServedRequest {
	readonly method: string;
	readonly url: string;
}

export interface VercelSite {
	readonly origin: string;
	/** Every request served so far. */
	readonly requests: readonly ServedRequest[];
	/** Stops serving; rejects with every fault the site under test raised. */
	close(): Promise<void>;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
	".css": "text/css",
	".html": "text/html; charset=utf-8",
	".ico": "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".js": "text/javascript",
	".json": "application/json",
	".md": "text/markdown; charset=utf-8",
	".png": "image/png",
	".svg": "image/svg+xml",
	".txt": "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".webp": "image/webp",
	".woff2": "font/woff2",
	".xml": "application/xml",
};

// The two middleware answers this site carries out; any other x-middleware-*
// field (request header overrides, for one) is a contract it does not model.
const REWRITE = "x-middleware-rewrite";
const NEXT = "x-middleware-next";

const isMissing = (error: unknown): boolean =>
	error instanceof Error &&
	"code" in error &&
	(error.code === "ENOENT" || error.code === "EISDIR");

/** The static file a URL path names: a directory path serves its index.html. */
async function staticFile(root: string, request: Request): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("method not allowed", {
			status: 405,
			headers: { Allow: "GET, HEAD", "Content-Type": "text/plain" },
		});
	}
	const decoded = decodedPath(new URL(request.url).pathname);
	if (decoded === null) {
		return new Response("bad request", {
			status: 400,
			headers: { "Content-Type": "text/plain" },
		});
	}
	// normalize() resolves "..", so the joined path never leaves root.
	const relative = normalize(decoded);
	const file = join(
		root,
		relative.endsWith("/") ? `${relative}index.html` : relative,
	);
	try {
		const body = await readFile(file);
		return new Response(request.method === "HEAD" ? null : body, {
			headers: {
				"Content-Type":
					CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
				// Vercel's default for a static file no header route caches.
				"Cache-Control": "public, max-age=0, must-revalidate",
			},
		});
	} catch (error) {
		if (!isMissing(error)) throw error;
		return notFound(root, request);
	}
}

/**
 * Vercel's answer for a path no file matches: the build's root 404.html with a
 * 404 status, except under /api, which has no page.
 * https://vercel.com/docs/routing/custom-404-pages
 */
async function notFound(root: string, request: Request): Promise<Response> {
	if (new URL(request.url).pathname.startsWith("/api/")) {
		return new Response("not found", {
			status: 404,
			headers: { "Content-Type": "text/plain" },
		});
	}
	const page = await readFile(join(root, "404.html"));
	return new Response(request.method === "HEAD" ? null : page, {
		status: 404,
		headers: { "Content-Type": "text/html; charset=utf-8" },
	});
}

/** `pathname` percent-decoded, or null when its escapes are malformed. */
function decodedPath(pathname: string): string | null {
	try {
		return decodeURIComponent(pathname);
	} catch (error) {
		if (error instanceof URIError) return null;
		throw error;
	}
}

// Vercel's getRegExpFromMatchers joins each pattern's pathToRegexp source
// into one RegExp without flags: path-to-regexp's defaults, made case-sensitive.
const MATCHER_OPTIONS = { strict: false, sensitive: true, delimiter: "/#?" };

/** Whether a path invokes middleware: it matches any of `patterns`. */
function compileMatcher(
	patterns: readonly string[],
): (pathname: string) => boolean {
	if (patterns.length === 0) {
		throw new Error("A middleware matcher needs at least one pattern.");
	}
	const compiled = patterns.map((pattern) =>
		pathToRegexp("vercel-site", pattern, undefined, MATCHER_OPTIONS),
	);
	return (pathname) => compiled.some((pattern) => pattern.test(pathname));
}

/** `answer` with `layers` of header fields set over its own, later layers winning. */
function layered(answer: Response, ...layers: readonly Headers[]): Response {
	const headers = new Headers(answer.headers);
	for (const layer of layers) {
		for (const [name, value] of layer) headers.set(name, value);
	}
	return new Response(answer.body, { status: answer.status, headers });
}

/**
 * The site as a fetch handler, so the HTTP server below is only transport:
 * the first matching redirect answers; otherwise middleware may answer,
 * rewrite or continue, and the (possibly rewritten) path reaches its function
 * or static file. Header routes apply over that answer and middleware's
 * fields over both.
 */
function vercelSite({
	root,
	routes,
	middleware,
	functions,
}: VercelSiteOptions): (request: Request) => Promise<Response> {
	const matcher = compileMatcher(middleware.matcher);
	const dispatch = (request: Request): Promise<Response> => {
		const answer = functions[new URL(request.url).pathname];
		return answer === undefined ? staticFile(root, request) : answer(request);
	};
	return async (request) => {
		const url = new URL(request.url);
		const routed = routePath(routes, url.pathname);
		const configured = new Headers(routed.headers);
		if (routed.redirect !== null) {
			return layered(
				new Response(null, {
					status: routed.redirect.status,
					// Vercel passes the query string through a redirect.
					headers: { Location: `${routed.redirect.location}${url.search}` },
				}),
				configured,
			);
		}
		if (!matcher(url.pathname)) {
			return layered(await dispatch(request), configured);
		}
		const decision = middleware.handler(request);
		const fields = new Headers();
		for (const [name, value] of decision.headers) {
			if (!name.startsWith("x-middleware-")) fields.set(name, value);
			else if (name !== REWRITE && name !== NEXT) {
				throw new Error(`Unsupported middleware field ${name}.`);
			}
		}
		const rewrite = decision.headers.get(REWRITE);
		if (rewrite !== null) {
			const destination = new URL(rewrite, url);
			if (destination.origin !== url.origin) {
				throw new Error(`Middleware rewrote ${url} off-origin.`);
			}
			const rewritten = new Request(destination, {
				method: request.method,
				headers: request.headers,
			});
			return layered(await dispatch(rewritten), configured, fields);
		}
		if (decision.headers.has(NEXT)) {
			return layered(await dispatch(request), configured, fields);
		}
		return layered(decision, configured, fields);
	};
}

async function webRequest(
	origin: string,
	incoming: IncomingMessage,
): Promise<Request> {
	const headers = new Headers();
	for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
		const name = incoming.rawHeaders[index];
		const value = incoming.rawHeaders[index + 1];
		if (name !== undefined && value !== undefined) headers.append(name, value);
	}
	const method = incoming.method ?? "GET";
	const chunks: Buffer[] = [];
	if (method !== "GET" && method !== "HEAD") {
		for await (const chunk of incoming) {
			if (!Buffer.isBuffer(chunk)) throw new Error("Unexpected body chunk.");
			chunks.push(chunk);
		}
	}
	return new Request(new URL(incoming.url ?? "/", origin), {
		method,
		headers,
		...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
	});
}

async function send(answer: Response, outgoing: ServerResponse): Promise<void> {
	outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
	outgoing.end(Buffer.from(await answer.arrayBuffer()));
}

/** Serves `options` on a free 127.0.0.1 port until `close`. */
async function serveVercelSite(
	options: VercelSiteOptions,
): Promise<VercelSite> {
	const handle = vercelSite(options);
	const requests: ServedRequest[] = [];
	const faults: unknown[] = [];
	let origin = "";
	const server = createServer((incoming, outgoing) => {
		webRequest(origin, incoming)
			.then((request) => {
				requests.push({ method: request.method, url: request.url });
				return handle(request);
			})
			.then((answer) => send(answer, outgoing))
			.catch((error: unknown) => {
				// A fault in the site under test answers a bare 500 (or cuts the
				// response short once its head has gone out) and fails close().
				faults.push(error);
				if (outgoing.headersSent) {
					outgoing.destroy();
					return;
				}
				outgoing.writeHead(500, { "Content-Type": "text/plain" });
				outgoing.end("The site under test failed.");
			});
	});
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", rejectListen);
			resolveListen();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("The site's server has no TCP address.");
	}
	origin = `http://127.0.0.1:${address.port}`;
	return {
		origin,
		requests,
		close: async () => {
			await new Promise<void>((resolveClose) => {
				server.closeAllConnections();
				server.close(() => resolveClose());
			});
			if (faults.length > 0) {
				throw new AggregateError(faults, "The site under test raised faults.");
			}
		},
	};
}

// Vercel's own router library compiling a project's redirects and headers, so
// tests route a path exactly as Vercel does before its filesystem phase.

/** One compiled route of the pre-filesystem phase. */
export interface CompiledRoute {
	readonly regex: RegExp;
	/** A redirect's status; undefined for a header or pass-through route. */
	readonly status: number | undefined;
	readonly headers: Readonly<Record<string, string>>;
	/** Whether matching continues past this route, as header routes do. */
	readonly continue: boolean;
}

/** What Vercel answers for one path before its filesystem phase. */
interface Routed {
	/** The redirect that ended the walk, if one did. */
	readonly redirect: {
		readonly status: number;
		/** Its Location, with the route's captures substituted. */
		readonly location: string;
	} | null;
	/** The headers of every header route that matched before the walk ended. */
	readonly headers: Readonly<Record<string, string>>;
}

export function compileRoutes(config: {
	readonly redirects: readonly Redirect[];
	readonly headers: readonly Header[];
	readonly trailingSlash?: boolean;
}): readonly CompiledRoute[] {
	const { routes, error } = getTransformedRoutes({
		redirects: [...config.redirects],
		headers: [...config.headers],
		...(config.trailingSlash === undefined
			? {}
			: { trailingSlash: config.trailingSlash }),
	});
	if (error !== null || routes === null) {
		throw new Error(`routing-utils rejected config: ${error?.message}`, {
			cause: error,
		});
	}
	return routes.map((route) => {
		if (isHandler(route)) {
			throw new Error(`unexpected handle route ${route.handle}`);
		}
		return {
			// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Tests compile reviewed route configuration, never request input.
			regex: new RegExp(route.src, "u"),
			status: route.status,
			headers: route.headers ?? {},
			continue: route.continue === true,
		};
	});
}

/**
 * The jsolly.com project's own config (the repository root's vercel.ts),
 * compiled. routePath ignores `has`, so the apex-host redirect (it only
 * answers jsolly.com) stays out.
 */
function rootVercelRoutes(): readonly CompiledRoute[] {
	return compileRoutes({
		redirects: (rootConfig.redirects ?? []).filter((redirect) => !redirect.has),
		headers: rootConfig.headers ?? [],
		...(rootConfig.trailingSlash === undefined
			? {}
			: { trailingSlash: rootConfig.trailingSlash }),
	});
}

// A capture reference in a route's Location: `$1` by index or `$name` by name.
const CAPTURE_REFERENCE = /\$(?<key>\d+|[A-Za-z_]\w*)/gu;

/** `template` with each capture reference replaced by that capture of `match`. */
function substituted(template: string, match: RegExpExecArray): string {
	return template.replace(CAPTURE_REFERENCE, (_, key: string) => {
		const index = Number(key);
		const capture = Number.isNaN(index) ? match.groups?.[key] : match[index];
		return capture ?? "";
	});
}

/**
 * Walks compiled routes in order, as Vercel does before its filesystem phase:
 * a matching `continue` route adds its headers and the walk goes on; any
 * other matching route ends the walk, answering when it is a redirect.
 */
export function routePath(
	routes: readonly CompiledRoute[],
	pathname: string,
): Routed {
	const headers: Record<string, string> = {};
	for (const route of routes) {
		const match = route.regex.exec(pathname);
		if (match === null) continue;
		if (route.continue) {
			Object.assign(headers, route.headers);
			continue;
		}
		if (route.status === undefined) return { redirect: null, headers };
		const { Location: location } = route.headers;
		if (location === undefined) {
			throw new Error(`redirect route ${route.regex} has no Location`);
		}
		return {
			redirect: {
				status: route.status,
				location: substituted(location, match),
			},
			headers,
		};
	}
	return { redirect: null, headers };
}

/**
 * `root` (a built dist/) deployed as jsolly.com deploys: vercel.ts's routes,
 * middleware.ts behind its matcher, the native recipe browse function, then
 * the static files.
 */
export function serveSite(root = DIST): Promise<VercelSite> {
	return serveVercelSite({
		root,
		routes: rootVercelRoutes(),
		middleware: { handler: siteMiddleware, matcher: middlewareConfig.matcher },
		functions: {
			"/api/recipe-browse/": createBrowseHandler({
				dist: root,
				fragments: join(ROOT, BROWSE_FRAGMENTS_DIR),
				maintenance: false,
			}),
		},
	});
}
