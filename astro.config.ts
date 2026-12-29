import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { satteri } from "@astrojs/markdown-satteri";
import sitemap from "@astrojs/sitemap";
import svelte from "@astrojs/svelte";
import tailwindcss from "@tailwindcss/vite";
import type { AstroConfig, AstroIntegration } from "astro";
import { defineConfig } from "astro/config";
import { checkBuiltSite } from "./build/checks/index.js";
import { writeMarkdownSiblings } from "./build/markdown-siblings.js";
import { pinStylesheets } from "./build/vercel-static-assets.js";
import retiredRecipes from "./src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import { SITE_ORIGIN } from "./src/content/constants.js";
import { postLastmods } from "./src/lib/blog/post-loader.js";
import retiredCategories from "./src/lib/blog/retired-categories.json" with {
	type: "json",
};
import { readBuildEnv } from "./src/lib/build-env.js";
import { astroCsp } from "./src/lib/csp-policy.js";

const buildEnv = readBuildEnv();

// Astro builds these as dist/404.html and dist/500.html; they are not routes.
const ERROR_ROUTES = new Set(["/404/", "/500/"]);
const EDGE_SLASHES = /^\/+|\/+$/gu;
// Exclude noindex search, saved recipes and retirement notices.
// The integration already drops the 404 and 500 pages.
const SITEMAP_EXCLUDED = new Set([
	"/blog/search/",
	"/recipes/saved/",
	...retiredCategories.map(({ slug }) => `/blog/category/${slug}/`),
	...retiredRecipes.map(({ id }) => `/recipes/${id}/`),
]);
// Read once at config load, outside @astrojs/sitemap's serialize, whose
// try/catch would swallow a throw and leave the build green without a sitemap.
const POST_LASTMODS = await postLastmods(
	fileURLToPath(new URL("./", import.meta.url)),
);

// Each page the build emitted as `/path/` ("/" for the index), error pages
// excluded, sorted.
function builtRoutes(pathnames: readonly string[]): string[] {
	const routes = new Set(
		pathnames.map((pathname) => {
			const path = pathname.replace(EDGE_SLASHES, "");
			return path === "" ? "/" : `/${path}/`;
		}),
	);
	return [...routes]
		.filter((route) => !ERROR_ROUTES.has(route))
		.toSorted((a, b) => a.localeCompare(b, "en"));
}

/**
 * Writes each published blog and recipe page's static Markdown sibling, then
 * the gitignored src/generated/route-manifest.js: `routes`, one per page the
 * build emitted. middleware.ts imports it, and Vercel bundles the middleware
 * after `npm run build`, so it ships this build's list. Registered after the
 * other output integrations, so the siblings convert the pages they finished.
 */
function routeManifest(maintenance: boolean): AstroIntegration {
	let output: URL | undefined;
	return {
		name: "route-manifest",
		hooks: {
			"astro:config:done": ({ config }) => {
				output = new URL("src/generated/route-manifest.js", config.root);
			},
			"astro:build:done": async ({ dir, pages }) => {
				if (!output) throw new Error("route-manifest: config:done never ran");
				const routes = builtRoutes(pages.map(({ pathname }) => pathname));
				if (!maintenance)
					await writeMarkdownSiblings(fileURLToPath(dir), routes);
				await mkdir(new URL(".", output), { recursive: true });
				await writeFile(
					output,
					`// Written by astro build (routeManifest in astro.config.ts). Do not edit.\nexport const routes = ${JSON.stringify(routes, null, "\t")};\n`,
				);
			},
		},
	};
}

/**
 * Fails astro build when the finished output breaks a promise the site has
 * made: old links, internal links, feed ids, drafts or the sitemap
 * (build/checks/). Registered last, so it reads every file the other
 * integrations write. A maintenance build has no links or feeds to check.
 */
function builtSiteChecks(maintenance: boolean): AstroIntegration {
	return {
		name: "built-site-checks",
		hooks: {
			"astro:build:done": async ({ dir, logger }) => {
				if (maintenance) {
					logger.info("Maintenance build: build checks skipped.");
					return;
				}
				await checkBuiltSite(fileURLToPath(dir), logger);
			},
		},
	};
}

// Keep Vercel's existing static builder, API functions and routing middleware.
// Astro owns pinning HTML resources and generated inter-chunk imports.
function vercelStaticAssets(
	deploymentId: string | undefined,
): AstroIntegration {
	type AssetUrlRenderer = NonNullable<
		NonNullable<AstroConfig["vite"]["experimental"]>["renderBuiltUrl"]
	>;
	const renderBuiltUrl: AssetUrlRenderer = (filename, { type }) => {
		if (!deploymentId || type !== "asset" || !filename.startsWith("_astro/")) {
			return;
		}
		const pin = `?${new URLSearchParams({ dpl: deploymentId })}`;
		// Astro has already pinned the scripts in Vite's preload tables.
		return filename.endsWith(pin) ? undefined : `/${filename}${pin}`;
	};
	return {
		name: "vercel-static-assets",
		hooks: {
			"astro:config:setup": ({ updateConfig }) => {
				if (!deploymentId) return;
				updateConfig({
					vite: {
						// A chunk's pinned imports differ in every deployment, so its
						// name must too: the recipe worker keeps files by path, and one
						// kept from an earlier release would load a second Svelte.
						plugins: [
							{
								name: "deployment-chunk-names",
								augmentChunkHash: () => deploymentId,
							},
						],
						experimental: {
							// Cover the stylesheets in Vite preload tables and CSS
							// font/image references too.
							renderBuiltUrl,
						},
					},
				});
			},
			"astro:config:done": ({ config, setAdapter }) => {
				if (!deploymentId) return;
				if (config.output !== "static") {
					throw new Error("The website asset adapter requires static output.");
				}
				setAdapter({
					name: "vercel-static-assets",
					entrypointResolution: "auto",
					adapterFeatures: { buildOutput: "static" },
					supportedAstroFeatures: { staticOutput: "stable" },
					client: {
						assetQueryParams: new URLSearchParams({ dpl: deploymentId }),
					},
				});
			},
			"astro:build:done": async ({ dir }) => {
				if (!deploymentId) return;
				// Astro's static renderer omits the adapter's asset query on CSS
				// links. Patch only their hrefs, preserving scripts and island DOM.
				const files = await Array.fromAsync(
					glob("**/*.html", { cwd: fileURLToPath(dir) }),
				);
				await Promise.all(
					files.map(async (file) => {
						const output = new URL(file, dir);
						const html = await readFile(output, "utf8");
						const pinned = pinStylesheets(html, deploymentId);
						if (pinned !== html) await writeFile(output, pinned);
					}),
				);
			},
		},
	};
}

const SITE =
	process.env.NODE_ENV === "development"
		? "http://localhost:4321"
		: SITE_ORIGIN;

// https://astro.build/config
export default defineConfig({
	site: SITE,
	trailingSlash: "always",
	prerenderConflictBehavior: "error",

	integrations: [
		svelte(),
		sitemap({
			customPages: [`${SITE}/John-Solly-Resume.pdf`],
			filter: (page) => {
				const path = new URL(page).pathname;
				return !SITEMAP_EXCLUDED.has(path);
			},
			// A post's lastmod is its frontmatter `updated`; no other page has one.
			serialize: (item) => {
				const lastmod = POST_LASTMODS.get(new URL(item.url).pathname);
				return lastmod ? { ...item, lastmod } : item;
			},
		}),
		vercelStaticAssets(buildEnv.assetPin),
		routeManifest(buildEnv.maintenance),
		builtSiteChecks(buildEnv.maintenance),
	],

	// Prism highlights with classes; Shiki would emit inline style attributes under CSP.
	markdown: {
		processor: satteri({
			features: { smartPunctuation: false, gfm: false },
		}),
		syntaxHighlight: "prism",
	},

	// Astro 7's default "jsx" mode drops line-break whitespace next to elements,
	// gluing prose to inline links and code spans; `true` compresses losslessly.
	compressHTML: true,

	// Astro hashes its generated island bootstrap in each built page.
	security: {
		// Preview builds also allow the Vercel Toolbar (src/lib/csp-policy.ts).
		csp: astroCsp(buildEnv.vercelEnv),
	},

	vite: {
		plugins: [tailwindcss()],
	},
});
