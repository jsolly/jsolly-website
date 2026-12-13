// The verifier's one network seam: a request that never follows redirects and
// reports only the response fields the cutover checks read.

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
 * `RequestFailure` when no complete response arrives, and with `OversizedBody`
 * when the body it was asked to read is too long; any other rejection is a bug.
 */
export type CutoverRequest = (
	url: string,
	options: { readonly readBody: boolean },
) => Promise<CutoverResponse>;

// The system errors of a connection that failed: Node's socket and resolver
// errors, and undici's socket and timeout errors.
const CONNECTION_CODES = [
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
] as const;

type ConnectionCode = (typeof CONNECTION_CODES)[number];

/** Why no response arrived: the request's deadline passed, or its connection failed. */
export type FailureCode = "timeout" | ConnectionCode;

const connectionCodes: ReadonlySet<string> = new Set(CONNECTION_CODES);

const isConnectionCode = (code: string): code is ConnectionCode =>
	connectionCodes.has(code);

/**
 * No complete response arrived from `url`: its deadline passed or its
 * connection failed, before the response or while its body was read or
 * cancelled. Worth one retry.
 */
export class RequestFailure extends Error {
	override readonly name = "RequestFailure";
	readonly url: string;
	readonly code: FailureCode;

	constructor(
		url: string,
		{ code, cause }: { readonly code: FailureCode; readonly cause?: unknown },
	) {
		super(`no response from ${url}: ${code}`, { cause });
		this.url = url;
		this.code = code;
	}
}

/**
 * The response's body is longer than the transport reads. The response
 * arrived, so this fails the check and is never worth a retry.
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

// fetch, and a read or cancel of its body, reject with a TypeError both for a
// failed connection and for a request fetch refuses to send. Only a failed
// connection has a CONNECTION_CODES code on the TypeError's cause chain. The
// walk stops at a link it has already seen, so a looping chain ends.
function connectionCode(error: TypeError): ConnectionCode | null {
	const seen = new Set<Error>();
	for (
		let link: unknown = error.cause;
		link instanceof Error && !seen.has(link);
		link = link.cause
	) {
		if (
			"code" in link &&
			typeof link.code === "string" &&
			isConnectionCode(link.code)
		) {
			return link.code;
		}
		seen.add(link);
	}
	return null;
}

// Whether `error` is `signal`'s abort: once the signal has aborted, its reason
// itself, or the AbortError or TimeoutError a runtime may raise in its place.
const abortedBy = (signal: AbortSignal, error: unknown): boolean =>
	signal.aborted &&
	(error === signal.reason ||
		(error instanceof Error &&
			(error.name === "AbortError" || error.name === "TimeoutError")));

// Every byte of `body`, or OversizedBody once it runs past `limit`. The
// stream's chunks are kept as handed over and copied once, into a buffer of
// the final size. Leaving the loop early cancels the stream, which releases
// its connection.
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

// The fields of `response` the cutover checks read.
function cutoverResponse(
	response: Response,
	body: Uint8Array | null,
): CutoverResponse {
	const { headers } = response;
	return {
		status: response.status,
		location: headers.get("location"),
		contentType: headers.get("content-type"),
		cacheControl: headers.get("cache-control"),
		mitigated: headers.get("x-vercel-mitigated"),
		body,
	};
}

/**
 * The cutover verifier's `CutoverRequest` over `fetch`. It returns a redirect
 * as answered and reads a body only when asked, cancelling it otherwise, so
 * the connection is released either way. Each request runs under a fresh
 * `deadline()` signal, whose abort is a timeout. A body over `maxBodyBytes`
 * rejects with `OversizedBody`. Any other rejection, such as a request fetch
 * refuses to send, is a bug and propagates unchanged, even after the deadline
 * passed.
 */
export function cutoverFetch({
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
			if (!readBody) {
				await response.body?.cancel();
				return cutoverResponse(response, null);
			}
			const body = await readAtMost(url, response.body, maxBodyBytes);
			return cutoverResponse(response, body);
		} catch (error) {
			if (abortedBy(signal, error)) {
				throw new RequestFailure(url, { code: "timeout", cause: error });
			}
			const code = error instanceof TypeError ? connectionCode(error) : null;
			if (code !== null) throw new RequestFailure(url, { code, cause: error });
			throw error;
		}
	};
}
