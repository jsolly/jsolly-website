// The verifier's one network seam: a request that never follows redirects and
// reports only the response fields the checks read.

/** The parts of one HTTP response the cutover checks read. */
export interface CutoverResponse {
	readonly status: number;
	readonly location: string | null;
	readonly contentType: string | null;
	readonly cacheControl: string | null;
	/** Vercel's `x-vercel-mitigated` verdict: `deny` when its firewall refused the request. */
	readonly mitigated: string | null;
	/** The body, when the request asked for it; null otherwise. */
	readonly body: Uint8Array | null;
}

/**
 * One GET of an absolute URL, read without following redirects. Rejects with a
 * `RequestFailure` when no response arrives; any other rejection is a bug.
 */
export type CutoverRequest = (
	url: string,
	options: { readonly readBody: boolean },
) => Promise<CutoverResponse>;

/**
 * No complete response arrived from `url`, which is worth one retry: the
 * connection failed before the response, or while its body was read or
 * cancelled. `code` says why: `timeout` when the request's deadline passed
 * first, otherwise the code of the system error the connection failed with
 * (`ECONNRESET`, `ECONNREFUSED`, `ENOTFOUND`, or the runtime's own, such as
 * `UND_ERR_SOCKET`).
 */
export class RequestFailure extends Error {
	override readonly name = "RequestFailure";
	readonly url: string;
	readonly code: string;

	constructor(
		url: string,
		{ code, cause }: { readonly code: string; readonly cause?: unknown },
	) {
		super(`no response from ${url}: ${code}`, { cause });
		this.url = url;
		this.code = code;
	}
}

// fetch, and a read or cancel of its body, reject with a TypeError for a
// failed connection and for a request it refuses to send alike. Only a failed
// connection names a coded system error somewhere along the TypeError's cause
// chain; a refused request names none.
function systemCode(error: TypeError): string | null {
	const seen = new Set<Error>();
	for (
		let link: unknown = error.cause;
		link instanceof Error && !seen.has(link);
		link = link.cause
	) {
		if ("code" in link && typeof link.code === "string") return link.code;
		seen.add(link);
	}
	return null;
}

/**
 * A `CutoverRequest` over `fetch`: a redirect is returned as it was answered,
 * a body is read only when asked for and cancelled otherwise, so the
 * connection is released either way. `deadline` makes each request's signal,
 * which aborts when that request has waited too long for its response and
 * body: a rejection with that signal's reason is a timeout. Any other
 * rejection that is not a failed connection, such as a request fetch refuses
 * to send, is a bug and propagates unchanged, even after the deadline passed.
 */
export function fetchTransport({
	fetch,
	deadline,
}: {
	readonly fetch: typeof globalThis.fetch;
	readonly deadline: () => AbortSignal;
}): CutoverRequest {
	return async (url, { readBody }) => {
		// An unparsable URL is the caller's bug, never a failed request.
		const target = new URL(url);
		const signal = deadline();
		try {
			const response = await fetch(target, { redirect: "manual", signal });
			let body: Uint8Array | null = null;
			if (readBody) {
				body = new Uint8Array(await response.arrayBuffer());
			} else {
				await response.body?.cancel();
			}
			const { headers } = response;
			return {
				status: response.status,
				location: headers.get("location"),
				contentType: headers.get("content-type"),
				cacheControl: headers.get("cache-control"),
				mitigated: headers.get("x-vercel-mitigated"),
				body,
			};
		} catch (error) {
			if (signal.aborted && error === signal.reason) {
				throw new RequestFailure(url, { code: "timeout", cause: error });
			}
			const code = error instanceof TypeError ? systemCode(error) : null;
			if (code !== null) throw new RequestFailure(url, { code, cause: error });
			throw error;
		}
	};
}
