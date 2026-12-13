// Readers and checks for the plain-text site files, robots.txt (RFC 9309) and
// security.txt (RFC 9116), shared by the jsolly.com tests, the legacy host's
// unit test and the cutover verifier, so both hosts' files meet one bar. Pure:
// callers pass the text, and the commit date the Expires bound is measured from.

export const DAY_MS = 86_400_000;
const EXPIRES_LIFETIME_MS = 365 * DAY_MS;
// Both RFCs end a line with CRLF or a bare LF.
const LINE_BREAK = /\r?\n/u;
// The one `Name: value` line form both files use (RFC 9116 requires the
// single space; RFC 9309 robots.txt allows it).
const FIELD = /^(?<name>[A-Za-z-]+): (?<value>\S.*)$/u;
const RFC3339 =
	/^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const LOWERCASE_NAME = /^[a-z-]+$/u;

/** One `Name: value` line: the name lowercased, the value as written. */
export type Field = readonly [name: string, value: string];

/** A site file's lines, in file order, without blank lines and `#` comments. */
export interface FieldLines {
	readonly fields: readonly Field[];
	/** The lines that are neither blank, a comment nor a field. */
	readonly unparsed: readonly string[];
}

/** The one Expires of a security.txt, or why it has none. */
export type Expires =
	| { readonly valid: true; readonly text: string; readonly time: number }
	| { readonly valid: false; readonly problem: string };

/** The security.txt fields a host must carry, by lowercase name: one value, or the values in order. */
export type ExpectedFields = Readonly<
	Record<string, string | readonly string[]>
>;

export function fieldLines(text: string): FieldLines {
	const fields: Field[] = [];
	const unparsed: string[] = [];
	for (const line of text.split(LINE_BREAK)) {
		if (line === "" || line.startsWith("#")) continue;
		const { name, value } = FIELD.exec(line)?.groups ?? {};
		if (name === undefined || value === undefined) {
			unparsed.push(line);
		} else {
			fields.push([name.toLowerCase(), value]);
		}
	}
	return { fields, unparsed };
}

/** The values of field `name` (lowercase), in file order. */
export function fieldValues(fields: readonly Field[], name: string): string[] {
	return fields.filter(([field]) => field === name).map(([, value]) => value);
}

// An RFC 3339 shaped `text` as epoch milliseconds, or undefined for an
// impossible time. Date.parse rejects month 13 and hour 25 but rolls a day
// past the month's end (02-30) into the next month, so the day is checked
// against the month's length too.
function rfc3339Time(text: string): number | undefined {
	const { year, month, day } = RFC3339.exec(text)?.groups ?? {};
	if (year === undefined || month === undefined || day === undefined) {
		return undefined;
	}
	const monthDays = new Date(Date.UTC(Number(year), Number(month), 0));
	const time = Date.parse(text);
	return Number(day) > monthDays.getUTCDate() || Number.isNaN(time)
		? undefined
		: time;
}

/** The Expires of security.txt `fields`, valid only when it appears once as a possible RFC 3339 time. */
export function securityTxtExpires(fields: readonly Field[]): Expires {
	const values = fieldValues(fields, "expires");
	const [text] = values;
	if (values.length !== 1 || text === undefined || !RFC3339.test(text)) {
		return {
			valid: false,
			problem: `Expires is ${JSON.stringify(values)}, not one RFC 3339 time`,
		};
	}
	const time = rfc3339Time(text);
	return time === undefined
		? { valid: false, problem: `Expires ${text} is not a valid time` }
		: { valid: true, text, time };
}

/**
 * What is wrong with security.txt `text`, as messages (none when it is valid):
 * a line that is not blank, a comment or a field; an `expected` field that
 * does not carry exactly its values; any other field but Expires; or an
 * Expires that is not one valid RFC 3339 time after `committed` and less than
 * 365 days after it. Callers pass HEAD's commit date, not today, which keeps
 * the check hermetic; the daily cutover verifier checks the live files against
 * the clock. Throws when `committed` is not a time, or an expected name is not
 * a lowercase field name other than Expires.
 */
export function securityTxtProblems(
	text: string,
	expected: ExpectedFields,
	{ committed }: { readonly committed: string },
): string[] {
	const committedAt = Date.parse(committed);
	if (Number.isNaN(committedAt)) {
		throw new Error(`committed ${JSON.stringify(committed)} is not a time`);
	}
	for (const name of Object.keys(expected)) {
		if (!LOWERCASE_NAME.test(name) || name === "expires") {
			throw new Error(
				`expected field ${JSON.stringify(name)} is not a lowercase field name other than expires`,
			);
		}
	}
	const { fields, unparsed } = fieldLines(text);
	const problems = unparsed.map((line) => `line "${line}" is not a field`);
	for (const [name, value] of Object.entries(expected)) {
		const found = fieldValues(fields, name);
		const values = typeof value === "string" ? [value] : value;
		if (
			found.length !== values.length ||
			found.some((item, index) => item !== values[index])
		) {
			problems.push(
				`${name} is ${JSON.stringify(found)}, not ${JSON.stringify(values)}`,
			);
		}
	}
	for (const [name, value] of fields) {
		if (name !== "expires" && !Object.hasOwn(expected, name)) {
			problems.push(`unexpected field ${name}: ${value}`);
		}
	}
	const expires = securityTxtExpires(fields);
	if (!expires.valid) {
		problems.push(expires.problem);
		return problems;
	}
	const lifetime = expires.time - committedAt;
	if (lifetime <= 0) {
		problems.push(`Expires ${expires.text} is not after ${committed}`);
	} else if (lifetime >= EXPIRES_LIFETIME_MS) {
		problems.push(
			`Expires ${expires.text} is 365 days or more after ${committed}`,
		);
	}
	return problems;
}
