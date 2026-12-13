import { execFileSync } from "node:child_process";
import type { Env } from "./ports.js";

const FULL_SHA = /^[a-f0-9]{40}$/u;

/** Reads the commit the working tree has checked out. */
export type GitHead = () => string;

/**
 * The full commit SHA this build ships as its release (`/release.json`, the
 * update notice and the recipe data paths). The first source the build
 * environment sets wins: Vercel's, then GitHub Actions', then the checkout.
 * Whatever that source holds must be a full lowercase SHA; a variable that is
 * set but empty fails the build rather than falling through to the next one.
 */
export function releaseSha(
	env: Env<"VERCEL_GIT_COMMIT_SHA" | "GITHUB_SHA">,
	readGitHead: GitHead,
): string {
	const [source, sha] = firstReleaseSource(env, readGitHead);
	if (!FULL_SHA.test(sha)) {
		throw new Error(
			`Build requires a full git release SHA, but ${source} is ${JSON.stringify(sha)}.`,
		);
	}
	return sha;
}

function firstReleaseSource(
	env: Env<"VERCEL_GIT_COMMIT_SHA" | "GITHUB_SHA">,
	readGitHead: GitHead,
): readonly [source: string, sha: string] {
	if (env.VERCEL_GIT_COMMIT_SHA !== undefined) {
		return ["VERCEL_GIT_COMMIT_SHA", env.VERCEL_GIT_COMMIT_SHA];
	}
	if (env.GITHUB_SHA !== undefined) return ["GITHUB_SHA", env.GITHUB_SHA];
	return ["git HEAD", readGitHead()];
}

/** The production `GitHead`: `git rev-parse HEAD` in the build's directory. */
export const gitHead: GitHead = () =>
	execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
