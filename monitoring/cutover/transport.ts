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
 * cancelled. `code` says why: `timeout` when the deadline passed first,
 * otherwise the system error code the connection failed with (`ECONNRESET`,
 * `ECONNREFUSED`, `ENOTFOUND`, or the runtime's own, such as
 * `UND_ERR_SOCKET`), or `network` when it named none.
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

// fetch, and a read or cancel of its body, reject with a TypeError when the
// connection fails, and name the system error as that TypeError's cause.
function systemCode(cause: unknown): string | null {
	return cause instanceof Error &&
		"code" in cause &&
		typeof cause.code === "string"
		? cause.code
		: null;
}

/**
 * A `CutoverRequest` over `fetch`: a redirect is returned as it was answered,
 * a body is read only when asked for and cancelled otherwise, so the
 * connection is released either way. `deadline` makes each request's signal,
 * which aborts when that request has waited too long for its response and
 * body. A rejection that is neither the deadline nor a failed connection is a
 * bug and propagates unchanged.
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
			if (signal.aborted) {
				throw new RequestFailure(url, { code: "timeout", cause: error });
			}
			if (error instanceof TypeError) {
				throw new RequestFailure(url, {
					code: systemCode(error.cause) ?? "network",
					cause: error,
				});
			}
			throw error;
		}
	};
}
