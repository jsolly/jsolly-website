// The vocabulary the site's request router decides in, independent of any
// host: the Vercel boundary (src/lib/vercel-middleware.ts) is the one module
// that turns a decision into the platform's response conventions.

/** Header names to values; `joinHeaderFields` checks a set, writes its names in lower case and freezes it. */
export type HeaderFields = Readonly<Record<string, string>>;

/**
 * Where a request goes:
 * - `continue`: on to the requested page or file, adding `headers`;
 * - `rewrite`: to `destination`, a URL of the same site served in its place;
 * - `respond`: the router's own response.
 */
export type Routing =
	| { readonly kind: "continue"; readonly headers: HeaderFields }
	| {
			readonly kind: "rewrite";
			readonly destination: URL;
			readonly headers: HeaderFields;
	  }
	| { readonly kind: "respond"; readonly response: Response };

/** A routing option or header field the router refuses to start with. */
export class RoutingConfigError extends Error {
	override readonly name = "RoutingConfigError";
}

// Field names are RFC 9110 tokens. The values this site sends are printable
// ASCII with spaces or tabs only between words: never empty or padded.
const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const FIELD_VALUE = /^[!-~](?:[\t -~]*[!-~])?$/u;

/**
 * The fields of sets that each own different headers, as one frozen set. No
 * set overrides another, so their order never decides what is sent: a name
 * given twice in any letter case, a name that is not a token, or a value that
 * is empty, padded or holds a control character throws a RoutingConfigError.
 */
export function joinHeaderFields(
	...fieldSets: readonly HeaderFields[]
): HeaderFields {
	const joined = new Map<string, string>();
	for (const fields of fieldSets) {
		for (const [name, value] of Object.entries(fields)) {
			const key = name.toLowerCase();
			if (!FIELD_NAME.test(name)) {
				throw new RoutingConfigError(
					`The header name ${JSON.stringify(name)} is not an HTTP token.`,
				);
			}
			if (!FIELD_VALUE.test(value)) {
				throw new RoutingConfigError(
					`The header ${JSON.stringify(key)} has the value ${JSON.stringify(value)}, which is empty, padded or holds a control character.`,
				);
			}
			if (joined.has(key)) {
				throw new RoutingConfigError(
					`The header ${JSON.stringify(key)} is set by two field sets.`,
				);
			}
			joined.set(key, value);
		}
	}
	return Object.freeze(Object.fromEntries(joined));
}
