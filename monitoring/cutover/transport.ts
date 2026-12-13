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
 * `RequestFailure` when no response arrives, and with `OversizedBody` when the
 * body it was asked to read is too long; any other rejection is a bug.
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
 * (`ECONNRESET`, `ECONNREFUSED`, `ENOTFOUND`, or undici's, such as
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

/**
 * The answered response's body is longer than the transport reads. The
 * response arrived, so this is the check's failure, never worth a retry.
 */
export class OversizedBody extends Error {
	override readonly name = "OversizedBody";
	readonly url: string;
	readonly limit: number;

	constructor(url: string, limit: number) {
		super(`the body of ${url} is over ${limit} bytes`);
		this.url = url;
		this.limit = limit;
	}
}

// The system errors a connection that failed on its way fails with: Node's
// own socket and resolver errors and undici's socket and timeout errors. Each
// is worth one retry.
const CONNECTION_CODES: ReadonlySet<string> = new Set([
	"EAI_AGAIN",
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETDOWN",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CLOSED",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
]);

// fetch, and a read or cancel of its body, reject with a TypeError for a
// failed connection and for a request it refuses to send alike. A failed
// connection names one of CONNECTION_CODES along the TypeError's cause chain;
// a refused request names none, or another code, such as undici's
// UND_ERR_INVALID_ARG.
function connectionCode(error: TypeError): string | null {
	const seen = new Set<Error>();
	for (
		let link: unknown = error.cause;
		link instanceof Error && !seen.has(link);
		link = link.cause
	) {
		if (
			"code" in link &&
			typeof link.code === "string" &&
			CONNECTION_CODES.has(link.code)
		) {
			return link.code;
		}
		seen.add(link);
	}
	return null;
}

// Every byte of `body`, or OversizedBody once it runs past `limit`. Leaving
// the loop early cancels the stream, releasing its connection.
async function readAtMost(
	url: string,
	body: ReadableStream<Uint8Array> | null,
	limit: number,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	if (body !== null) {
		for await (const chunk of body) {
			size += chunk.byteLength;
			if (size > limit) throw new OversizedBody(url, limit);
			chunks.push(chunk);
		}
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * A `CutoverRequest` over `fetch`: a redirect is returned as it was answered,
 * a body is read only when asked for and cancelled otherwise, so the
 * connection is released either way. `deadline` makes each request's signal,
 * which aborts when that request has waited too long for its response and
 * body: a rejection with that signal's reason is a timeout. A body over
 * `maxBodyBytes` rejects with `OversizedBody`. Any other rejection that is not
 * a failed connection, such as a request fetch refuses to send, is a bug and
 * propagates unchanged, even after the deadline passed.
 */
export function fetchTransport({
	fetch,
	deadline,
	maxBodyBytes,
}: {
	readonly fetch: typeof globalThis.fetch;
	readonly deadline: () => AbortSignal;
	readonly maxBodyBytes: number;
}): CutoverRequest {
	return async (url, { readBody }) => {
		// An unparsable URL is the caller's bug, never a failed request.
		const target = new URL(url);
		const signal = deadline();
		try {
			const response = await fetch(target, { redirect: "manual", signal });
			let body: Uint8Array | null = null;
			if (readBody) {
				body = await readAtMost(url, response.body, maxBodyBytes);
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
			const code = error instanceof TypeError ? connectionCode(error) : null;
			if (code !== null) throw new RequestFailure(url, { code, cause: error });
			throw error;
		}
	};
}
