// A suite's shared facts, gathered once before its tests run.
import { afterAll, beforeAll } from "vitest";
import { settleAll } from "./settle-all.ts";

/** Registers a cleanup that runs after the suite. */
export type Defer = (cleanup: () => Promise<void>) => void;

/**
 * Gathers a suite's facts in a beforeAll hook and returns their reader. The
 * facts are frozen, and reading them before the hook finished throws rather
 * than yielding undefined. `gather` hands every resource it opens to `defer`
 * as soon as it opens it, so the resource closes after the suite even when a
 * later step of `gather` fails. Every cleanup runs, even when another
 * fails.
 */
export function suiteFacts<T extends object>(
	gather: (defer: Defer) => Promise<T>,
	timeoutMs?: number,
): () => Readonly<T> {
	let facts: Readonly<T> | undefined;
	const cleanups: (() => Promise<void>)[] = [];
	beforeAll(async () => {
		facts = Object.freeze(
			await gather((cleanup) => {
				cleanups.push(cleanup);
			}),
		);
	}, timeoutMs);
	afterAll(() =>
		settleAll(
			cleanups.map((cleanup) => cleanup()),
			"suite cleanups",
		),
	);
	return () => {
		if (facts === undefined) {
			throw new Error("suite facts read before their beforeAll hook finished");
		}
		return facts;
	};
}
