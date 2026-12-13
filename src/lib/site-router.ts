// The site's router as a deployment runs it: the published agent Markdown, the
// retired pages and the `vercel.ts` policy bound to the pure router, with the
// build's route manifest and the deployment's environment passed in by the
// entry module (middleware.ts), which alone reads the generated module and
// `process.env`.
import { config as vercelConfig } from "../../vercel.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredRecipes from "../components/recipes/retired-recipes.json";
import { AGENT_PAGES } from "../content/agent-pages.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredCategories from "./blog/retired-categories.json";
import { parseMaintenanceMode, parseVercelEnv } from "./build-env.js";
import { previewResponseHeaders } from "./csp-policy.js";
import { createRouter } from "./edge-middleware.js";
import type { Routing } from "./edge-routing.js";
import type { Env } from "./ports.js";

/** The two environment variables a deployment's router reads, both named so neither can be forgotten. */
export type DeploymentEnv = Required<Env<"VERCEL_ENV" | "MAINTENANCE_MODE">>;

/**
 * The router a deployment of a build with `markdownRoutes` runs under `env`:
 * `VERCEL_ENV` picks the page headers (the Preview-widened `vercel.ts`
 * policy, or none) and `MAINTENANCE_MODE` the maintenance switch. An unknown
 * value of either, or a malformed route, throws.
 */
export function siteRouter(
	markdownRoutes: ReadonlyMap<string, string>,
	env: DeploymentEnv,
): (request: Request) => Routing {
	return createRouter({
		markdownRoutes,
		pages: AGENT_PAGES,
		retiredPaths: new Set([
			...retiredRecipes.map(({ id }) => `/recipes/${id}`),
			...retiredCategories.map(({ slug }) => `/blog/category/${slug}`),
		]),
		pageHeaders: previewResponseHeaders(
			parseVercelEnv(env.VERCEL_ENV),
			vercelConfig,
		),
		maintenance: parseMaintenanceMode(env.MAINTENANCE_MODE),
	});
}
