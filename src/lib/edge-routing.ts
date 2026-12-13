// The vocabulary the site's request router decides in, independent of any
// host: the Vercel boundary (src/lib/vercel-middleware.ts) is the one module
// that turns a decision into the platform's response conventions.

/** Header names to values, as a deployment fact or an answer's own fields spell them. */
export type HeaderFields = Readonly<Record<string, string>>;

/**
 * Where a request goes, in the terms the platform's routing middleware
 * contract documents: continue to the requested page or file with extra
 * response headers, serve another URL of the same site in its place, or send
 * the router's own response.
 */
export type Routing =
	| { readonly kind: "continue"; readonly headers: Headers }
	| {
			readonly kind: "rewrite";
			readonly destination: URL;
			readonly headers: Headers;
	  }
	| { readonly kind: "respond"; readonly response: Response };

/** A routing option or answer layer the router refuses to start with. */
export class RoutingConfigError extends Error {
	override readonly name = "RoutingConfigError";
}

/**
 * One `Headers` from field sets that each own different headers. No set
 * overrides another, so their order never decides what is sent: a header
 * named twice, in any letter case, throws instead.
 */
export function disjointHeaders(
	...fieldSets: readonly HeaderFields[]
): Headers {
	const headers = new Headers();
	for (const fields of fieldSets) {
		for (const [name, value] of Object.entries(fields)) {
			if (headers.has(name)) {
				throw new RoutingConfigError(
					`The header ${JSON.stringify(name.toLowerCase())} is set by two answer layers.`,
				);
			}
			headers.set(name, value);
		}
	}
	return headers;
}
