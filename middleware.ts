// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredRecipes from "./src/components/recipes/retired-recipes.json";
import { markdownRoutes } from "./src/generated/route-manifest.js";
// biome-ignore lint/correctness/useJsonImportAttributes: Vercel's middleware bundler rejects import attributes (tests/unit/edge-middleware.test.ts).
import retiredCategories from "./src/lib/blog/retired-categories.json";
import { parseMaintenanceMode, parseVercelEnv } from "./src/lib/build-env.js";
import { previewResponseHeaders } from "./src/lib/csp-policy.js";
import {
	createMiddleware,
	retiredPagePaths,
} from "./src/lib/edge-middleware.js";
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
// `astro build` writes (gitignored, typed by the tracked .d.ts), the retired
// pages, the vercel.ts header policy Preview widens, and the deployment's
// switches, read by name so the Edge bundler exposes them. This runs at module
// load on purpose: an unknown VERCEL_ENV or MAINTENANCE_MODE throws here, so
// every request fails loudly, as the build does, instead of serving the wrong
// policy or live content during maintenance.
export default createMiddleware({
	markdownRoutes: new Map(markdownRoutes),
	retiredPaths: retiredPagePaths(retiredRecipes, retiredCategories),
	pageHeaders: previewResponseHeaders(
		parseVercelEnv(process.env.VERCEL_ENV),
		vercelConfig,
	),
	maintenance: parseMaintenanceMode(process.env.MAINTENANCE_MODE),
});
