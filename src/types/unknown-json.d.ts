// JSON from outside the program is unchecked until a parser checks it. The
// lib types JSON.parse and Body.json as `any`, which flows into any binding
// unchecked; these overloads merge ahead of the lib's, so both return
// `unknown` and every read must narrow or parse before it is used.
interface JSON {
	parse(text: string): unknown;
}

interface Body {
	json(): Promise<unknown>;
}
