import { markdownRoutes } from "./src/generated/route-manifest.js";
import { parseMaintenanceMode, parseVercelEnv } from "./src/lib/build-env.js";
import { createMiddleware } from "./src/lib/edge-middleware.js";

// Vercel statically extracts these literals before bundling. Keep both patterns
// aligned with shouldNegotiate: extensionless misses still need Markdown 404s,
// while .md files in API/asset/data namespaces remain ordinary static files.
export const config = {
	matcher: [
		"/((?!api/|_astro/|favicons/|images/|scripts/|recipes/data/.*\\.[^./]+/*$|.*\\.[^./]+$).*)",
		"/((?!api/|_astro/|favicons/|images/|scripts/|recipes/data/).*\\.[mM][dD])",
	],
};

// The Vercel boundary: the route manifest `astro build` writes (gitignored,
// typed by the tracked .d.ts) and the deployment's switches, read by name so
// the Edge bundler exposes them. An unknown value fails every request loudly,
// as it fails the build.
export default createMiddleware({
	markdownRoutes: new Map(markdownRoutes),
	vercelEnv: parseVercelEnv(process.env.VERCEL_ENV),
	maintenance: parseMaintenanceMode(process.env.MAINTENANCE_MODE),
});
