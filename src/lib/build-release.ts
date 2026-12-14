import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Env } from "./ports.js";
import { isReleaseId, type ReleaseId } from "./release-id.js";

type ReleaseVariable = "VERCEL_GIT_COMMIT_SHA" | "GITHUB_SHA";

/** Where a build's release SHA came from, as its error names it. */
type ReleaseSource = ReleaseVariable | "git HEAD";

/** Reads the commit a checkout has at HEAD. */
export type GitHead = () => string;

/**
 * The full commit SHA this build ships as its release (`/release.json`, the
 * update notice and the recipe data paths). The first source the build
 * environment sets wins: Vercel's, then GitHub Actions', then the checkout.
 * Whatever that source holds must be a full 40-hex-digit SHA; a variable that
 * is set but empty fails the build rather than falling through to the next.
 */
export function releaseSha(
	env: Env<ReleaseVariable>,
	readGitHead: GitHead,
): ReleaseId {
	const [source, sha] = firstReleaseSource(env, readGitHead);
	if (!isReleaseId(sha)) {
		throw new Error(
			`Build requires a full git release SHA, but ${source} is ${JSON.stringify(sha)}.`,
		);
	}
	return sha;
}

function firstReleaseSource(
	env: Env<ReleaseVariable>,
	readGitHead: GitHead,
): readonly [source: ReleaseSource, sha: string] {
	if (env.VERCEL_GIT_COMMIT_SHA !== undefined) {
		return ["VERCEL_GIT_COMMIT_SHA", env.VERCEL_GIT_COMMIT_SHA];
	}
	if (env.GITHUB_SHA !== undefined) return ["GITHUB_SHA", env.GITHUB_SHA];
	return ["git HEAD", readGitHead()];
}

/**
 * The production `GitHead`: `git rev-parse HEAD` in the repository rooted at
 * `checkout`. The explicit `--git-dir` outranks any `GIT_DIR` the process
 * inherited (Git exports one to its hooks), and outside a repository Git's
 * own error, its stderr included, fails the build.
 */
export function gitHead(checkout: string): GitHead {
	return () =>
		execFileSync(
			"git",
			["--git-dir", join(checkout, ".git"), "rev-parse", "HEAD"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
}
