// The checks a finished build must pass before it ships. The builtSiteChecks
// integration in astro.config.ts runs them in astro build's last
// astro:build:done hook, after the sitemap, the pinned pages, the Markdown
// siblings and the route manifest are written, so a failing check fails
// astro build itself, in CI and on Vercel, and nothing broken deploys. Each
// check reads the output directory and the source data only: no browser, no
// network.
import type { AstroIntegrationLogger } from "astro";
import { agentDiscoveryProblems } from "./agent-discovery.ts";
import { readBuiltSite } from "./built-site.ts";
import { draftProblems } from "./drafts.ts";
import { feedProblems } from "./feeds.ts";
import { internalLinkProblems } from "./internal-links.ts";
import { legacyLinkProblems } from "./legacy-links.ts";
import { readPosts } from "./posts.ts";
import { sitemapProblems } from "./sitemap.ts";
import { structuredDataProblems } from "./structured-data.ts";

/** Runs every check on the build in `dist`; throws when any check finds a problem. */
export async function checkBuiltSite(
	dist: string,
	logger: AstroIntegrationLogger,
): Promise<void> {
	const started = performance.now();
	const [site, posts] = await Promise.all([readBuiltSite(dist), readPosts()]);
	const checks: readonly [string, Promise<string[]> | string[]][] = [
		["Old blogthedata.com links and fragments land", legacyLinkProblems(site)],
		["Every internal link and #fragment resolves", internalLinkProblems(site)],
		["Feeds keep the ids readers know (J8)", feedProblems(site)],
		["Drafts ship nothing", draftProblems(site, posts)],
		["The sitemap lists every indexable page", sitemapProblems(site, posts)],
		["Agents can find and read every page", agentDiscoveryProblems(site)],
		[
			"Structured data matches the posts, recipes and breadcrumbs",
			structuredDataProblems(site, posts),
		],
	];
	const results = await Promise.all(
		checks.map(async ([name, run]) => [name, await run] as const),
	);
	const failed: string[] = [];
	for (const [name, problems] of results) {
		if (problems.length === 0) {
			logger.info(`✓ ${name}`);
			continue;
		}
		failed.push(name);
		logger.error(`✗ ${name}`);
		for (const problem of problems) logger.error(`  ${problem}`);
	}
	logger.info(
		`Build checks finished in ${Math.round(performance.now() - started)} ms.`,
	);
	if (failed.length > 0)
		throw new Error(`Build checks failed: ${failed.join("; ")}`);
}
