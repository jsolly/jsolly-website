// Integrity checks for downloaded snapshot files. The build binds both a
// file's SHA-256 digest and its decoded byte count, so a body is read on a
// clone (the exact original response, headers included, is what gets cached)
// and never buffered past the size it must have.
import type { AssetDigest } from "./config.ts";

/** Lowercase hex SHA-256 of `bytes`. */
export type Sha256 = (bytes: Uint8Array<ArrayBuffer>) => Promise<string>;

/** `Sha256` over a Web Crypto `SubtleCrypto`, as a worker's `crypto.subtle` provides it. */
export function subtleSha256(subtle: Pick<SubtleCrypto, "digest">): Sha256 {
	return async (bytes) =>
		Array.from(new Uint8Array(await subtle.digest("SHA-256", bytes)), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
}

const ignoreClosed = () => {
	/* Cancellation can race an already closed stream. */
};

/**
 * `response`, once it is a usable, unredirected body of exactly `expected`'s
 * size and digest; throws naming `path` otherwise, and with `signal`'s reason
 * as soon as `signal` aborts. The returned response's body is still unread.
 */
export async function verifyResponse(
	response: Response | undefined,
	path: string,
	expected: AssetDigest,
	signal: AbortSignal,
	sha256: Sha256,
): Promise<Response> {
	const body =
		response?.ok && !response.redirected ? response.clone().body : null;
	if (!response || !body)
		throw new Error(`Recipe snapshot response unavailable: ${path}`);
	const reader = body.getReader();
	const cancel = () => {
		const reason: unknown = signal.reason;
		void reader.cancel(reason).catch(ignoreClosed);
	};
	signal.addEventListener("abort", cancel, { once: true });
	const bytes = new Uint8Array(expected.size);
	let size = 0;
	try {
		signal.throwIfAborted();
		for (;;) {
			// biome-ignore lint/performance/noAwaitInLoops: stream reads must be sequential to bound buffered bytes.
			const chunk = await reader.read();
			signal.throwIfAborted();
			if (chunk.done) break;
			if (size + chunk.value.byteLength > expected.size)
				throw new Error(`Recipe snapshot exceeds expected size: ${path}`);
			bytes.set(chunk.value, size);
			size += chunk.value.byteLength;
		}
		if (size !== expected.size)
			throw new Error(`Recipe snapshot size mismatch: ${path}`);
		if ((await sha256(bytes)) !== expected.sha256)
			throw new Error(`Recipe snapshot integrity check failed: ${path}`);
		return response;
	} finally {
		signal.removeEventListener("abort", cancel);
		void reader.cancel().catch(ignoreClosed);
	}
}
