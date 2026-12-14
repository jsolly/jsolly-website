// ES2026 JSON.parse source text access (`JSON.rawJSON` and the reviver's
// `context.source`), which TypeScript's lib does not declare yet. Node 26 and
// every current browser ship it; delete this file once the lib does.
interface JSON {
	/** A value JSON.stringify writes as exactly this JSON text. */
	rawJSON(text: string): unknown;
	parse(
		text: string,
		reviver: (
			key: string,
			value: unknown,
			context: { readonly source?: string },
		) => unknown,
	): unknown;
}
