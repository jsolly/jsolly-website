import { next, rewrite } from "@vercel/edge";
import { markdownRoutes } from "./src/generated/route-manifest.js";
import { siteRouter } from "./src/lib/site-router.js";

// Vercel statically extracts these literals before bundling. Keep both patterns
// aligned with shouldNegotiate: extensionless misses still need Markdown 404s,
// while .md files in API/asset/data namespaces remain ordinary static files.
export const config = {
	matcher: [
		"/((?!api/|_astro/|favicons/|images/|scripts/|recipes/data/.*\\.[^./]+/*$|.*\\.[^./]+$).*)",
		"/((?!api/|_astro/|favicons/|images/|scripts/|recipes/data/).*\\.[mM][dD])",
	],
};

// The Vercel boundary binds the deployment's own facts once: the route
// manifest `astro build` writes (gitignored, typed by the tracked .d.ts) and
// the two switches its environment sets, read by name (member expressions the
// Edge bundler can see). This runs at module load on purpose: an unknown
// VERCEL_ENV or MAINTENANCE_MODE, or a malformed route, throws here, so every
// request fails loudly, as the build does, instead of serving the wrong policy
// or live content during maintenance.
const route = siteRouter(new Map(markdownRoutes), {
	VERCEL_ENV: process.env.VERCEL_ENV,
	MAINTENANCE_MODE: process.env.MAINTENANCE_MODE,
});

/**
 * The router's decision as a Vercel Routing Middleware answer: `next()`
 * continues and `rewrite()` serves the destination, each sending the
 * decision's header fields; the router's own response is sent as it is.
 */
export default function middleware(request: Request): Response {
	const routing = route(request);
	switch (routing.kind) {
		case "continue":
			return next({ headers: routing.headers });
		case "rewrite":
			return rewrite(routing.destination, { headers: routing.headers });
		case "respond":
			return routing.response;
		default:
			throw new Error(
				`No answer for the routing decision ${JSON.stringify(routing satisfies never)}.`,
			);
	}
}
