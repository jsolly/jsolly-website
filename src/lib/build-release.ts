import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { isReleaseId, type ReleaseId } from "./release-id.js";

/** Where a build's release SHA came from, as its error names it. */
type ReleaseSource = "VERCEL_GIT_COMMIT_SHA" | "GITHUB_SHA" | "git HEAD";

/**
 * The full commit SHA this build ships as its release (`/release.json`, the
 * update notice and the recipe data paths). The first source the build
 * environment sets wins: Vercel's, then GitHub Actions', then the checkout the
 * build runs in. Whatever that source holds must be a full 40-hex-digit SHA; a
 * variable that is set but empty fails the build rather than falling through
 * to the next.
 */
export function releaseSha(): ReleaseId {
	const [source, sha] = firstReleaseSource();
	if (!isReleaseId(sha)) {
		throw new Error(
			`Build requires a full git release SHA, but ${source} is ${JSON.stringify(sha)}.`,
		);
	}
	return sha;
}

function firstReleaseSource(): readonly [source: ReleaseSource, sha: string] {
	const { VERCEL_GIT_COMMIT_SHA, GITHUB_SHA } = process.env;
	if (VERCEL_GIT_COMMIT_SHA !== undefined) {
		return ["VERCEL_GIT_COMMIT_SHA", VERCEL_GIT_COMMIT_SHA];
	}
	if (GITHUB_SHA !== undefined) return ["GITHUB_SHA", GITHUB_SHA];
	return ["git HEAD", gitHead()];
}

/**
 * `git rev-parse HEAD` in the repository rooted at the working directory. The
 * explicit `--git-dir` outranks any `GIT_DIR` the process inherited (Git
 * exports one to its hooks), and outside a repository Git's own error, its
 * stderr included, fails the build.
 */
function gitHead(): string {
	return execFileSync(
		"git",
		["--git-dir", join(process.cwd(), ".git"), "rev-parse", "HEAD"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}
