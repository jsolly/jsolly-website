// The Vercel side of the site's routing: what a deployment's environment
// decides, and how each routing decision becomes a Routing Middleware answer.
// The router itself (src/lib/edge-middleware.ts) knows neither.
import type { VercelConfig } from "@vercel/config/v1";
import { next, rewrite } from "@vercel/edge";
import { parseMaintenanceMode, parseVercelEnv } from "./build-env.js";
import { previewResponseHeaders } from "./csp-policy.js";
import type { RouterOptions } from "./edge-middleware.js";
import type { Routing } from "./edge-routing.js";
import type { Env } from "./ports.js";

/** The two environment variables a deployment's middleware reads, both named so neither can be forgotten. */
export type DeploymentEnv = Required<Env<"VERCEL_ENV" | "MAINTENANCE_MODE">>;

/**
 * The router options a deployment's environment decides: `VERCEL_ENV` picks
 * the page headers (the Preview-widened `vercel.ts` policy, or none) and
 * `MAINTENANCE_MODE` the maintenance switch. An unknown value of either throws.
 */
export function deploymentSwitches(
	env: DeploymentEnv,
	vercelConfig: VercelConfig,
): Pick<RouterOptions, "pageHeaders" | "maintenance"> {
	return {
		pageHeaders: previewResponseHeaders(
			parseVercelEnv(env.VERCEL_ENV),
			vercelConfig,
		),
		maintenance: parseMaintenanceMode(env.MAINTENANCE_MODE),
	};
}

/**
 * `route` as a Vercel Routing Middleware: `next()` continues to the requested
 * page or file and `rewrite()` serves the destination, each with the
 * decision's headers; the router's own response is sent as it is.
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
function undecided(routing: never): never {
	throw new Error(
		`No answer for the routing decision ${JSON.stringify(routing)}.`,
	);
}
