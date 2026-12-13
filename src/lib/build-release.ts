import { execFileSync } from "node:child_process";
import { isReleaseId, type ReleaseId } from "./release-id.js";

export function buildReleaseSha(): ReleaseId {
	const sha =
		process.env.VERCEL_GIT_COMMIT_SHA ||
		process.env.GITHUB_SHA ||
		execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	if (!isReleaseId(sha))
		throw new Error("Build requires a full git release SHA");
	return sha;
}
