// The checks a finished build must pass before it ships. `npm run build` runs
// this last, after astro build and the recipe worker, so a failing check
// fails the build here, in CI and on Vercel, and nothing broken deploys. Each
// check reads dist/ and the source data only: no browser, no network.
//
//   node --import ./build/ts-sources.ts build-checks/run.ts
import { readBuildEnv } from "../src/lib/build-env.ts";
import { readBuiltSite } from "./built-site.ts";
import { draftProblems } from "./drafts.ts";
import { feedProblems } from "./feeds.ts";
import { internalLinkProblems } from "./internal-links.ts";
import { legacyLinkProblems } from "./legacy-links.ts";
import { readPosts } from "./posts.ts";
import { sitemapProblems } from "./sitemap.ts";

const USAGE =
	"usage: node --import ./build/ts-sources.ts build-checks/run.ts (it takes no arguments; it reads dist/)";

if (process.argv.length > 2) throw new Error(USAGE);
if (readBuildEnv().maintenance) {
	// The notice replaces every page, so there are no links or feeds to check.
	console.info("Maintenance build: build checks skipped.");
} else {
	const started = performance.now();
	const [site, posts] = await Promise.all([readBuiltSite(), readPosts()]);
	const checks: readonly [string, Promise<string[]> | string[]][] = [
		["Old blogthedata.com links and fragments land", legacyLinkProblems(site)],
		["Every internal link and #fragment resolves", internalLinkProblems(site)],
		["Feeds keep the ids readers know (J8)", feedProblems(site)],
		["Drafts ship nothing", draftProblems(site, posts)],
		["The sitemap lists every indexable page", sitemapProblems(site, posts)],
	];
	const results = await Promise.all(
		checks.map(async ([name, run]) => [name, await run] as const),
	);
	let failed = false;
	for (const [name, problems] of results) {
		if (problems.length === 0) {
			console.info(`✓ ${name}`);
			continue;
		}
		failed = true;
		console.error(`✗ ${name}`);
		for (const problem of problems) console.error(`  ${problem}`);
	}
	console.info(
		`Build checks finished in ${Math.round(performance.now() - started)} ms.`,
	);
	if (failed) process.exitCode = 1;
}
