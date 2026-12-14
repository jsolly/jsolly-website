/** Whether `a` and `b` hold exactly the same items. */
export function sameSet(a: Set<string>, b: Set<string>): boolean {
	return a.size === b.size && [...a].every((item) => b.has(item));
}
