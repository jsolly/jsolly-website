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

/** One GET of an absolute URL, read without following redirects. Throws a `RequestFailure` when no response arrives. */
export type CutoverRequest = (
	url: string,
	options: { readonly readBody: boolean },
) => Promise<CutoverResponse>;

/** No response arrived; a transient failure (a dropped connection, a timeout) is worth one retry. */
export class RequestFailure extends Error {
	override readonly name = "RequestFailure";
	readonly transient: boolean;

	constructor(
		message: string,
		options: { readonly transient: boolean; readonly cause?: unknown },
	) {
		super(message, { cause: options.cause });
		this.transient = options.transient;
	}
}

// The system error code (ECONNREFUSED, ENOTFOUND) or message under a fetch
// failure, which undici reports as the error's cause.
function causeOf(error: Error): string | undefined {
	const { cause } = error;
	if (!(cause instanceof Error)) return undefined;
	return "code" in cause && typeof cause.code === "string"
		? cause.code
		: cause.message;
}

/** A `CutoverRequest` over `fetch`, giving up on a response after `timeoutMs`. */
export function fetchTransport({
	fetch,
	timeoutMs,
}: {
	readonly fetch: typeof globalThis.fetch;
	readonly timeoutMs: number;
}): CutoverRequest {
	return async (url, { readBody }) => {
		try {
			const response = await fetch(url, {
				redirect: "manual",
				signal: AbortSignal.timeout(timeoutMs),
			});
			const { headers } = response;
			const body = readBody
				? new Uint8Array(await response.arrayBuffer())
				: null;
			if (!readBody) await response.body?.cancel();
			return {
				status: response.status,
				location: headers.get("location"),
				contentType: headers.get("content-type"),
				cacheControl: headers.get("cache-control"),
				mitigated: headers.get("x-vercel-mitigated"),
				body,
			};
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			const cause = causeOf(error);
			throw new RequestFailure(
				cause === undefined ? error.message : `${error.message} (${cause})`,
				{
					// fetch rejects with a TypeError when the network fails, and
					// AbortSignal.timeout aborts with a TimeoutError.
					transient:
						error instanceof TypeError || error.name === "TimeoutError",
					cause: error,
				},
			);
		}
	};
}
