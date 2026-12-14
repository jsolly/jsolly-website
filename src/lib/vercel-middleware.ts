// The one module that knows Vercel Routing Middleware, and the only one that
// imports @vercel/edge (tests/unit/edge-middleware.test.ts walks the
// middleware graph to hold that): it turns each of the router's decisions
// (src/lib/edge-routing.ts) into the platform's answer.
import { next, rewrite } from "@vercel/edge";
import type { Routing } from "./edge-routing.js";

/**
 * `route` as a Vercel Routing Middleware: `next()` continues and `rewrite()`
 * serves the destination, each sending the decision's header fields; the
 * router's own response is sent as it is.
 */
export function vercelMiddleware(
	route: (request: Request) => Routing,
): (request: Request) => Response {
	return (request) => {
		const routing = route(request);
		switch (routing.kind) {
			case "continue":
				return next({ headers: routing.headers });
			case "rewrite":
				return rewrite(routing.destination, { headers: routing.headers });
			case "respond":
				return routing.response;
			default:
				return undecided(routing);
		}
	};
}

/** Compile-time proof that every routing decision has an answer above. */
function undecided({ kind }: { readonly kind: never }): never {
	throw new Error(`No answer for the routing decision ${String(kind)}.`);
}
