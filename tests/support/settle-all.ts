/**
 * Settles every task before failing, so none outlives the caller's cleanup.
 * One failure is rethrown as it is; several are thrown together as an
 * AggregateError naming `what` failed.
 */
export async function settleAll(
	tasks: readonly Promise<unknown>[],
	what: string,
): Promise<void> {
	const reasons: unknown[] = [];
	for (const result of await Promise.allSettled(tasks)) {
		if (result.status === "rejected") reasons.push(result.reason);
	}
	const [first] = reasons;
	if (reasons.length === 1) throw first;
	if (reasons.length > 1) {
		throw new AggregateError(reasons, `${reasons.length} ${what} failed`);
	}
}
