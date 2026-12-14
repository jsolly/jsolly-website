// Release-bound browse downloads (the summary library and the search index)
// and the one typed failure for everything that can go wrong with them. Readers
// see these failures as copy chosen where they are shown; this module names
// them only by code.

import { fieldsOf } from "../../lib/guards.ts";
import type { ReleaseId } from "../../lib/release-id.ts";
import { createJsonDownloader, type DownloadPorts } from "./recipe-download.ts";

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

/**
 * A downloader that shares one request among concurrent and later loads of the
 * same URL, forgets a failed one so the next load retries it, and fails a
 * request still pending after fifteen seconds as RECIPE_DOWNLOAD_UNAVAILABLE.
 */
export function createBrowseDownloader<Artifact>(
	ports: DownloadPorts,
	download: ReleaseDownload<Artifact>,
): BrowseDownloader<Artifact> {
	const fetchJson = createJsonDownloader<Artifact>(ports, {
		unreachable: (cause) =>
			new BrowseDownloadError("RECIPE_DOWNLOAD_UNAVAILABLE", { cause }),
		refused: (status) =>
			new BrowseDownloadError(
				status === 404
					? "RECIPE_RELEASE_RETIRED"
					: "RECIPE_DOWNLOAD_UNAVAILABLE",
			),
		malformed: (cause) =>
			new BrowseDownloadError(download.incomplete, { cause }),
	});
	return (release, url = download.path(release)) => {
		const path = download.path(release);
		if (
			url !== path &&
			!(url.startsWith(path) && DEPLOYMENT_PIN.test(url.slice(path.length)))
		)
			return Promise.reject(
				new Error(`Not a download URL for release ${release}: ${url}`),
			);
		return fetchJson({ url, admit: (body) => download.parse(body, release) });
	};
}
