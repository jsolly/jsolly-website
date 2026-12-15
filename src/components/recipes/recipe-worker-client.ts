// What a recipe page needs to talk to its worker: the release the page was
// built from, and a deadline on a worker's answer.
import { isReleaseId, type ReleaseId } from "../../lib/release-id.js";

/**
 * The release the page was built from, which the site update notice carries
 * in `data-release`. Throws on a page without one (development and Preview
 * builds render no notice), where no worker's release can match it.
 */
export function pageRelease(): ReleaseId {
	const release = document
		.querySelector("#site-update-notice")
		?.getAttribute("data-release");
	if (!isReleaseId(release))
		throw new Error(
			`The recipe app needs the page's release in #site-update-notice, got ${JSON.stringify(release)}`,
		);
	return release;
}

/** `promise`, unless `ms` pass first: then a rejection with `timedOut`. */
export function within<Value>(
	ms: number,
	promise: Promise<Value>,
	timedOut: string,
): Promise<Value> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(timedOut)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}
