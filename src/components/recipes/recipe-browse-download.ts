// Release-bound browse downloads (the summary library and the search index):
// one request per URL for the downloader that owns them, a time limit, and one
// typed failure for everything that can go wrong. Readers see these failures as
// copy chosen where they are shown; this module names them only by code.

import type { Timers } from "../../lib/ports.ts";
import type { ReleaseId } from "../../lib/release-id.ts";
import { fieldsOf } from "./guards.ts";

/**
 * Why a download failed. A release failure means the page must update and
 * reload; the others can be retried.
 */
export type BrowseDownloadFailure =
	/** The download belongs to another release than the page. */
	| "RECIPE_RELEASE_MISMATCH"
	/** The page's release has no download any more (404). */
	| "RECIPE_RELEASE_RETIRED"
	/** The summary body is not JSON, or misses a field browsing reads. */
	| "RECIPE_LIBRARY_INCOMPLETE"
	/** The search body is not JSON, or misses an index a servings choice reads. */
	| "RECIPE_SEARCH_INCOMPLETE"
	/** No usable response: a network error, a time-out or another status. */
	| "RECIPE_DOWNLOAD_UNAVAILABLE";

export class BrowseDownloadError extends Error {
	override readonly name = "BrowseDownloadError";
	readonly code: BrowseDownloadFailure;

	constructor(code: BrowseDownloadFailure, options?: ErrorOptions) {
		super(`Recipe browse download failed: ${code}`, options);
		this.code = code;
	}
}

/** Throws RECIPE_RELEASE_MISMATCH unless the download names the page's release. */
export function requireRelease(value: unknown, release: ReleaseId): void {
	const { release: downloaded } = fieldsOf(value);
	if (downloaded !== release)
		throw new BrowseDownloadError("RECIPE_RELEASE_MISMATCH");
}

/** The slice of a fetch `Response` a download reads. */
interface BrowseResponse {
	readonly ok: boolean;
	readonly status: number;
	json(): Promise<unknown>;
}

export interface BrowseDownloadPorts {
	readonly fetch: (url: string, init: RequestInit) => Promise<BrowseResponse>;
	readonly timers: Timers;
}

/** One kind of release-bound download: where it lives and how it is admitted. */
export interface ReleaseDownload<Artifact> {
	path(release: ReleaseId): string;
	/** Throws a BrowseDownloadError unless `value` is this release's artifact. */
	parse(value: unknown, release: ReleaseId): Artifact;
	/** The failure a body that is not JSON raises. */
	readonly incomplete: Extract<
		BrowseDownloadFailure,
		"RECIPE_LIBRARY_INCOMPLETE" | "RECIPE_SEARCH_INCOMPLETE"
	>;
}

/**
 * Loads a release's artifact from its path, or from that path pinned to a
 * deployment (`?dpl=dpl_…`); any other URL rejects without a request.
 */
export type BrowseDownloader<Artifact> = (
	release: ReleaseId,
	url?: string,
) => Promise<Artifact>;

const DEPLOYMENT_PIN = /^\?dpl=dpl_[A-Za-z0-9]+$/u;
const TIMEOUT_MS = 15_000;

/**
 * A downloader that shares one request among concurrent and later loads of the
 * same URL. A failed request is forgotten, so the next load retries it. A
 * request (headers and body) still pending after fifteen seconds is aborted
 * and fails as RECIPE_DOWNLOAD_UNAVAILABLE.
 */
export function createBrowseDownloader<Artifact>(
	ports: BrowseDownloadPorts,
	download: ReleaseDownload<Artifact>,
): BrowseDownloader<Artifact> {
	const requests = new Map<string, Promise<Artifact>>();

	async function request(url: string, release: ReleaseId): Promise<Artifact> {
		const controller = new AbortController();
		const cancelTimeout = ports.timers.after(TIMEOUT_MS, () =>
			controller.abort(
				new DOMException("Recipe browse download timed out", "TimeoutError"),
			),
		);
		try {
			const body = await receive(url, controller.signal);
			return download.parse(body, release);
		} finally {
			cancelTimeout();
		}
	}

	async function receive(url: string, signal: AbortSignal): Promise<unknown> {
		let response: BrowseResponse;
		try {
			response = await ports.fetch(url, {
				headers: { Accept: "application/json" },
				signal,
			});
		} catch (cause) {
			throw new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE", { cause });
		}
		if (response.status === 404)
			throw new BrowseDownloadError("RECIPE_RELEASE_RETIRED");
		if (!response.ok)
			throw new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE");
		try {
			return await response.json();
		} catch (cause) {
			throw new BrowseDownloadError(
				signal.aborted ? "RECIPE_DOWNLOAD_UNAVAILABLE" : download.incomplete,
				{ cause },
			);
		}
	}

	return (release, url = download.path(release)) => {
		const path = download.path(release);
		if (
			url !== path &&
			!(url.startsWith(path) && DEPLOYMENT_PIN.test(url.slice(path.length)))
		)
			return Promise.reject(
				new Error(`Not a download URL for release ${release}: ${url}`),
			);
		const shared = requests.get(url);
		if (shared !== undefined) return shared;
		const pending = request(url, release);
		requests.set(url, pending);
		pending.catch(() => {
			if (requests.get(url) === pending) requests.delete(url);
		});
		return pending;
	};
}

/** Binds the download ports to a browser window. */
export function browserDownloadPorts(
	window: Window & typeof globalThis,
): BrowseDownloadPorts {
	return {
		fetch: (url, init) => window.fetch(url, init),
		timers: {
			after(delayMs, callback) {
				const timer = window.setTimeout(callback, delayMs);
				return () => window.clearTimeout(timer);
			},
		},
	};
}
