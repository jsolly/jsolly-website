// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredRecipes from "./src/components/recipes/retired-recipes.json";
import { AGENT_PAGES } from "./src/content/agent-pages.js";
import { markdownRoutes } from "./src/generated/route-manifest.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredCategories from "./src/lib/blog/retired-categories.json";
import { createRouter, retiredPagePaths } from "./src/lib/edge-middleware.js";
import {
	deploymentSwitches,
	vercelMiddleware,
} from "./src/lib/vercel-middleware.js";
import { config as vercelConfig } from "./vercel.js";

// Vercel statically extracts these literals before bundling. Keep both patterns
// aligned with shouldNegotiate: extensionless misses still need Markdown 404s,
// while .md files in API/asset/data namespaces remain ordinary static files.
export const config = {
	matcher: [
		"/((?!api/|_astro/|favicons/|images/|scripts/|recipes/data/.*\\.[^./]+/*$|.*\\.[^./]+$).*)",
		"/((?!api/|_astro/|favicons/|images/|scripts/|recipes/data/).*\\.[mM][dD])",
	],
};

// The Vercel boundary binds every deployment fact once: the route manifest
// `astro build` writes (gitignored, typed by the tracked .d.ts), the published
// agent Markdown, the retired pages, and the switches the deployment's
// environment sets, read by name (member expressions the Edge bundler can see)
// and parsed by deploymentSwitches. This runs at module load on purpose: an
// unknown VERCEL_ENV or MAINTENANCE_MODE, or a malformed route or retired
// page, throws here, so every request fails loudly, as the build does, instead
// of serving the wrong policy or live content during maintenance.
export default vercelMiddleware(
	createRouter({
		markdownRoutes: new Map(markdownRoutes),
		pages: AGENT_PAGES,
		retiredPaths: retiredPagePaths(retiredRecipes, retiredCategories),
		...deploymentSwitches(
			{
				VERCEL_ENV: process.env.VERCEL_ENV,
				MAINTENANCE_MODE: process.env.MAINTENANCE_MODE,
			},
			vercelConfig,
		),
	}),
);
