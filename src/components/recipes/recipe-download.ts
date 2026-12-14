// JSON downloads for the recipe islands: one request per URL for the
// downloader that owns it, a time limit, and the failures each kind of
// download names for what kept a body from arriving.
import { browserTimers } from "../../lib/browser-ports.js";
import type { Timers } from "../../lib/ports.js";

/** The slice of a fetch `Response` a download reads. */
interface DownloadResponse {
	readonly ok: boolean;
	readonly status: number;
	json(): Promise<unknown>;
}

export interface DownloadPorts {
	readonly fetch: (url: string, init: RequestInit) => Promise<DownloadResponse>;
	readonly timers: Timers;
}

/** The error a download rejects with for each thing that can keep it from producing a JSON body. */
export interface DownloadFailures {
	/** The request failed, or its headers or body were still pending at the time limit. */
	unreachable(cause: unknown): Error;
	/** The server answered with a status that is not OK. */
	refused(status: number): Error;
	/** The body is not JSON. */
	malformed(cause: unknown): Error;
}

/** One download: where it lives and how its body is admitted. */
interface JsonRequest<Artifact> {
	readonly url: string;
	/** Headers sent besides `Accept: application/json`. */
	readonly headers?: Readonly<Record<string, string>>;
	/** The artifact `body` holds; throws unless it holds one. */
	admit(body: unknown): Artifact;
}

/**
 * Downloads and admits a request's artifact. Loads that name one URL share one
 * request, so a URL must name one artifact for the downloader that owns it.
 */
export type JsonDownloader<Artifact> = (
	request: JsonRequest<Artifact>,
) => Promise<Artifact>;

const TIMEOUT_MS = 15_000;

/**
 * A downloader that shares one request among concurrent and later loads of the
 * same URL. A failed request is forgotten, so the next load retries it. A
 * request still pending after fifteen seconds is aborted and fails as
 * unreachable. A download rejects with the error `failures` gives for its
 * problem, or with the error `admit` throws as it is.
 */
export function createJsonDownloader<Artifact>(
	ports: DownloadPorts,
	failures: DownloadFailures,
): JsonDownloader<Artifact> {
	const requests = new Map<string, Promise<Artifact>>();

	async function receive(
		url: string,
		headers: Readonly<Record<string, string>>,
		signal: AbortSignal,
	): Promise<unknown> {
		let response: DownloadResponse;
		try {
			response = await ports.fetch(url, {
				headers: { ...headers, Accept: "application/json" },
				signal,
			});
		} catch (cause) {
			throw failures.unreachable(cause);
		}
		if (!response.ok) throw failures.refused(response.status);
		try {
			return await response.json();
		} catch (cause) {
			throw signal.aborted
				? failures.unreachable(cause)
				: failures.malformed(cause);
		}
	}

	async function download({
		url,
		headers = {},
		admit,
	}: JsonRequest<Artifact>): Promise<Artifact> {
		const controller = new AbortController();
		const cancelTimeout = ports.timers.after(TIMEOUT_MS, () =>
			controller.abort(
				new DOMException("Recipe download timed out", "TimeoutError"),
			),
		);
		try {
			return admit(await receive(url, headers, controller.signal));
		} finally {
			cancelTimeout();
		}
	}

	return (request) => {
		const shared = requests.get(request.url);
		if (shared !== undefined) return shared;
		const pending = download(request);
		requests.set(request.url, pending);
		pending.catch(() => {
			if (requests.get(request.url) === pending) requests.delete(request.url);
		});
		return pending;
	};
}

/** Binds the download ports to a browser window. */
export function browserDownloadPorts(
	window: Window & typeof globalThis,
): DownloadPorts {
	return {
		fetch: (url, init) => window.fetch(url, init),
		timers: browserTimers(window),
	};
}
