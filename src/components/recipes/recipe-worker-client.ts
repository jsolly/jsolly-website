// What a recipe page needs to talk to its worker: the release the page was
// built from, one request with one answer and a deadline, and the release a
// worker serves.
import { fieldsOf } from "../../lib/guards.js";
import { isReleaseId, type ReleaseId } from "../../lib/release-id.js";
import type { WorkerMessage } from "./recipe-worker-messages.js";

const HANDSHAKE_MS = 5_000;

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

/** Sends `message` to `worker` and resolves to its one reply, unread; rejects with `timedOut` when none comes within `ms`. */
export async function askWorker(
	worker: ServiceWorker,
	message: WorkerMessage,
	ms: number,
	timedOut: string,
): Promise<unknown> {
	const { port1, port2 } = new MessageChannel();
	const reply = new Promise<unknown>((resolve) => {
		port1.onmessage = (event: MessageEvent<unknown>) => resolve(event.data);
	});
	try {
		worker.postMessage(message, [port2]);
		return await within(ms, reply, timedOut);
	} finally {
		port1.close();
		port2.close();
	}
}

/** The release `worker` serves; rejects when it names none within five seconds. */
export async function askRelease(worker: ServiceWorker): Promise<ReleaseId> {
	const { release } = fieldsOf(
		await askWorker(
			worker,
			{ type: "RECIPE_VERSION" },
			HANDSHAKE_MS,
			"Recipe version handshake timed out",
		),
	);
	if (!isReleaseId(release)) throw new Error("Invalid recipe worker identity");
	return release;
}
