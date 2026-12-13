// The site's middleware as a deployment with the given environment runs it,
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
	createMiddleware,
	type DeploymentEnv,
	deploymentSwitches,
	retiredPagePaths,
} from "../../src/lib/edge-middleware.ts";
import { config as vercelConfig } from "../../vercel.ts";

/** A production deployment that is not in maintenance. */
export const PRODUCTION: DeploymentEnv = {
	VERCEL_ENV: "production",
	MAINTENANCE_MODE: "false",
};

/** The middleware a deployment of a build with `markdownRoutes` runs under `env`. */
export function siteMiddleware(
	markdownRoutes: Iterable<readonly [string, string]>,
	env: DeploymentEnv,
): (request: Request) => Response {
	return createMiddleware({
		markdownRoutes: new Map(markdownRoutes),
		pages: AGENT_PAGES,
		retiredPaths: retiredPagePaths(retiredRecipes, retiredCategories),
		...deploymentSwitches(env, vercelConfig),
	});
}
