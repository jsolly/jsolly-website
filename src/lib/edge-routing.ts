// What the site's request router decides, with no platform in it: the Vercel
// boundary (src/lib/vercel-middleware.ts) is the one module that turns a
// decision into a platform response.

/** Response header fields, name to value. */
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

/**
 * Why the router refused an option. `header` is spelled as the refused part
 * wrote it: for `header-twice`, the second part that set the header.
 */
export type RoutingConfigProblem =
	| { readonly reason: "header-name"; readonly header: string }
	| {
			readonly reason: "header-value";
			readonly header: string;
			readonly value: string;
	  }
	| { readonly reason: "header-twice"; readonly header: string }
	| {
			readonly reason: "page-key";
			readonly role: "Markdown route" | "retired page";
			readonly key: string;
	  }
	| {
			readonly reason: "markdown-sibling";
			readonly key: string;
			readonly sibling: string;
			readonly expected: string;
	  };

/** A router option the router refuses to start with; `problem` says why. */
export class RoutingConfigError extends Error {
	override readonly name = "RoutingConfigError";
	readonly problem: RoutingConfigProblem;

	constructor(problem: RoutingConfigProblem) {
		super(describe(problem));
		this.problem = problem;
	}
}

function describe(problem: RoutingConfigProblem): string {
	switch (problem.reason) {
		case "header-name":
			return `The header name ${JSON.stringify(problem.header)} is not an HTTP token.`;
		case "header-value":
			return `The header ${JSON.stringify(problem.header)} has the value ${JSON.stringify(problem.value)}, which is empty, padded or holds a control character.`;
		case "header-twice":
			return `The header ${JSON.stringify(problem.header)} is set twice in one answer.`;
		case "page-key":
			return `The ${problem.role} ${JSON.stringify(problem.key)} is not a page key: "/" or decoded "/"-separated names, without a trailing slash, ".md", "." or ".." segments, "?", "#" or "\\".`;
		case "markdown-sibling":
			return `The Markdown route ${JSON.stringify(problem.key)} must map to ${JSON.stringify(problem.expected)}, but maps to ${JSON.stringify(problem.sibling)}.`;
		default:
			return unknownProblem(problem);
	}
}

/** Compile-time proof that every problem has a message above. */
function unknownProblem({ reason }: { readonly reason: never }): never {
	throw new Error(`No message for the routing problem ${String(reason)}.`);
}

// Field names are RFC 9110 tokens. The values this site sends are printable
// ASCII with spaces or tabs only between words: never empty or padded.
const FIELD_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const FIELD_VALUE = /^[!-~](?:[\t -~]*[!-~])?$/u;

/**
 * Merges the parts of one answer's header fields into a single frozen object
 * with lower-case names. Each part sets different headers, so the order of
 * the parts never changes the result. Throws a RoutingConfigError when a name
 * is not an HTTP token, when a value is empty, padded or holds a control
 * character, or when two parts set the same header in any letter case.
 */
export function joinHeaderFields(
	...parts: readonly HeaderFields[]
): HeaderFields {
	const joined = new Map<string, string>();
	for (const part of parts) {
		for (const [header, value] of Object.entries(part)) {
			if (!FIELD_NAME.test(header)) {
				throw new RoutingConfigError({ reason: "header-name", header });
			}
			if (!FIELD_VALUE.test(value)) {
				throw new RoutingConfigError({ reason: "header-value", header, value });
			}
			const key = header.toLowerCase();
			if (joined.has(key)) {
				throw new RoutingConfigError({ reason: "header-twice", header });
			}
			joined.set(key, value);
		}
	}
	return Object.freeze(Object.fromEntries(joined));
}
