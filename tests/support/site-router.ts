// The site's router as a deployment with the given environment runs it,
// composed exactly as middleware.ts composes it, but with the route manifest
// and the environment passed in rather than read from the generated module and
// process.env: tests choose both and never depend on the ambient environment.
import retiredRecipes from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import { AGENT_PAGES } from "../../src/content/agent-pages.ts";
import retiredCategories from "../../src/lib/blog/retired-categories.json" with {
	type: "json",
};
import {
	createRouter,
	retiredPagePaths,
} from "../../src/lib/edge-middleware.ts";
import type { Routing } from "../../src/lib/edge-routing.ts";
import {
	type DeploymentEnv,
	deploymentSwitches,
} from "../../src/lib/vercel-middleware.ts";
import { config as vercelConfig } from "../../vercel.ts";

/** A production deployment that is not in maintenance. */
export const PRODUCTION: DeploymentEnv = {
	VERCEL_ENV: "production",
	MAINTENANCE_MODE: "false",
};

/** The router a deployment of a build with `markdownRoutes` runs under `env`. */
export function siteRouter(
	markdownRoutes: Iterable<readonly [string, string]>,
	env: DeploymentEnv,
): (request: Request) => Routing {
	return createRouter({
		markdownRoutes: new Map(markdownRoutes),
		pages: AGENT_PAGES,
		retiredPaths: retiredPagePaths(retiredRecipes, retiredCategories),
		...deploymentSwitches(env, vercelConfig),
	});
}

/** The headers the client receives from the router, whichever way the request goes. */
export function sentHeaders(routing: Routing): Headers {
	return routing.kind === "respond"
		? routing.response.headers
		: routing.headers;
}

/** The router's own response; a continuation or rewrite fails, naming what the router decided. */
export function ownResponse(routing: Routing): Response {
	if (routing.kind !== "respond") {
		throw new Error(
			`The router decided to ${routing.kind} instead of answering itself.`,
		);
	}
	return routing.response;
}
