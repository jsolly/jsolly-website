import { gitHead, releaseSha } from "../lib/build-release.js";

export function GET(): Response {
	return Response.json({
		sha: releaseSha(process.env, gitHead(process.cwd())),
	});
}
