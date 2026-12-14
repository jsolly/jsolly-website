// Running git from a test, in the checkout or fixture repository it names.
import { spawnSync } from "node:child_process";

/** `git args` run in `cwd` (with `env` when given): its trimmed standard output; throws with git's error when it fails. */
export function git(
	args: readonly string[],
	{ cwd, env }: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv },
): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		...(env === undefined ? {} : { env }),
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
	return result.stdout.trim();
}
