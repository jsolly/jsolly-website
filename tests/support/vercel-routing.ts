// What Vercel does with a Routing Middleware answer, read the way the platform
// reads it. The helpers' published contract (@vercel/edge; documented at
// https://vercel.com/docs/routing-middleware/js-reference) is only that `next()`
// continues to the requested page or file and `rewrite(url)` serves `url`
// instead; the response headers that carry those instructions are the
// helpers' private encoding. This adapter learns that encoding from the
// helpers themselves, so no test names a header key the platform never
// documented, and a change in @vercel/edge's encoding fails here, by name.
import { next, rewrite } from "@vercel/edge";

const CONTINUE_MARKERS = continueMarkers();
const REWRITE_HEADER = rewriteHeader();

/** The headers `next()` marks a continuation with. */
function continueMarkers(): readonly (readonly [string, string])[] {
	const markers = [...next().headers];
	if (markers.length === 0) {
		throw new Error("@vercel/edge next() no longer marks its response");
	}
	return markers;
}

/** The header `rewrite(url)` carries its destination in. */
function rewriteHeader(): string {
	const probe = "https://rewrite-probe.invalid/probe";
	const carrier = [...rewrite(probe).headers].find(
		([, value]) => value === probe,
	);
	if (carrier === undefined) {
		throw new Error(
			"@vercel/edge rewrite() no longer carries its destination in a header",
		);
	}
	return carrier[0];
}

/** Where Vercel takes a middleware answer. */
export interface VercelRouting {
	/** Vercel continues to the requested page or file, adding the answer's headers. */
	readonly continues: boolean;
	/** The URL Vercel serves instead, or null. */
	readonly rewrite: string | null;
}

/** Where Vercel takes `response`: on, elsewhere, or neither (the answer is the response). */
export function vercelRouting(response: Response): VercelRouting {
	return {
		continues: CONTINUE_MARKERS.every(
			([name, value]) => response.headers.get(name) === value,
		),
		rewrite: response.headers.get(REWRITE_HEADER),
	};
}
