// Runs a cutover plan through one request seam: every legacy probe on every
// target (and, for a target with an http origin, the 308 upgrade before it),
// then every destination probe, a few at a time, retrying a request that got
// no response once.
import {
	type Expectation,
	GROUP,
	type Group,
	locationProblem,
	type Plan,
	statusProblem,
} from "./plan.ts";
import {
	type CutoverRequest,
	type CutoverResponse,
	type FailureCode,
	OversizedBody,
	RequestFailure,
} from "./transport.ts";

const CONCURRENCY = 8;

/** One deployment to probe: its https origin and, when it also answers http, that origin. */
export interface Target {
	readonly origin: string;
	readonly upgradeOrigin: string | null;
}

/** One check's outcome: its problem, or null when the answer was right. */
export interface CheckResult {
	readonly group: Group;
	readonly url: string;
	readonly problem: string | null;
}

export interface VerifyOptions {
	readonly plan: Plan;
	readonly targets: readonly Target[];
	readonly destinationOrigin: string;
	readonly request: CutoverRequest;
	/**
	 * When the run started, in epoch milliseconds. Every expiry check measures
	 * from this one instant, so a run judges every host's security.txt alike.
	 */
	readonly startedAt: number;
	/** Told of each request retried after it got no response. */
	readonly onRetry: (retry: Retry) => void;
}

/** A request that got no response and is asked once more: its URL and why. */
interface Retry {
	readonly url: string;
	readonly code: FailureCode;
}

type Answer = CutoverResponse | { readonly failure: string };

type Ask = (url: string, readBody: boolean) => Promise<Answer>;

// `request` with one retry for a request that got no response: the response,
// or the failure that ends its check. Any other rejection is a bug and
// propagates.
function retryingOnce({
	request,
	onRetry,
}: {
	readonly request: CutoverRequest;
	readonly onRetry: (retry: Retry) => void;
}): Ask {
	async function attempt(
		url: string,
		readBody: boolean,
	): Promise<Answer | RequestFailure> {
		try {
			return await request(url, { readBody });
		} catch (error) {
			if (error instanceof RequestFailure) return error;
			if (error instanceof OversizedBody) {
				return { failure: `body over ${error.limit} bytes` };
			}
			throw error;
		}
	}

	return async (url, readBody) => {
		const first = await attempt(url, readBody);
		if (!(first instanceof RequestFailure)) return first;
		onRetry({ url, code: first.code });
		const second = await attempt(url, readBody);
		return second instanceof RequestFailure
			? { failure: `request failed: ${second.code}` }
			: second;
	};
}

const encodePath = (path: string): string =>
	path.split("/").map(encodeURIComponent).join("/");

// `path` (with any query) asked of `origin`, each path segment encoded.
function probeUrl(origin: string, path: string): string {
	const queryAt = path.indexOf("?");
	return queryAt === -1
		? `${origin}${encodePath(path)}`
		: `${origin}${encodePath(path.slice(0, queryAt))}${path.slice(queryAt)}`;
}

async function pool<Result>(
	tasks: readonly (() => Promise<Result>)[],
	size: number,
): Promise<Result[]> {
	const results: Result[] = [];
	// One iterator shared by every worker: each takes the next task once its
	// last one settles.
	const queue = tasks.entries();
	async function worker(): Promise<void> {
		for (const [index, task] of queue) {
			// biome-ignore lint/performance/noAwaitInLoops: a worker runs its tasks one at a time.
			results[index] = await task();
		}
	}
	await Promise.all(Array.from({ length: size }, worker));
	return results;
}

function check(
	answer: Answer,
	expectation: Expectation,
	startedAt: number,
): string | null {
	return "failure" in answer
		? answer.failure
		: expectation.check(answer, startedAt);
}

/**
 * Every check's outcome, in plan order. A request that gets no response twice,
 * or answers with a body too long to read, is its check's failure; a request
 * that rejects with anything else is a bug, and the run rejects with it.
 */
export function verifyCutover({
	plan,
	targets,
	destinationOrigin,
	request,
	startedAt,
	onRetry,
}: VerifyOptions): Promise<CheckResult[]> {
	const ask = retryingOnce({ request, onRetry });

	const probe =
		(group: Group, url: string, expectation: Expectation) =>
		async (): Promise<CheckResult> => ({
			group,
			url,
			problem: check(
				await ask(url, expectation.readBody),
				expectation,
				startedAt,
			),
		});

	const upgrade =
		(httpUrl: string, httpsUrl: string, expectation: Expectation) =>
		async (): Promise<CheckResult> => {
			const answer = await ask(httpUrl, false);
			if ("failure" in answer) {
				return { group: GROUP.upgrade, url: httpUrl, problem: answer.failure };
			}
			const problem =
				statusProblem(answer, 308) ??
				locationProblem(answer.location, httpsUrl);
			if (problem !== null || answer.location === null) {
				return { group: GROUP.upgrade, url: httpUrl, problem };
			}
			const then = check(
				await ask(answer.location, expectation.readBody),
				expectation,
				startedAt,
			);
			return {
				group: GROUP.upgrade,
				url: httpUrl,
				problem: then === null ? null : `after the 308, ${then}`,
			};
		};

	const tasks = targets.flatMap(({ origin, upgradeOrigin }) =>
		plan.legacy.flatMap(({ group, path, expectation }) => {
			const url = probeUrl(origin, path);
			return upgradeOrigin === null
				? [probe(group, url, expectation)]
				: [
						probe(group, url, expectation),
						upgrade(probeUrl(upgradeOrigin, path), url, expectation),
					];
		}),
	);
	for (const { group, path, expectation } of plan.destinations) {
		tasks.push(probe(group, `${destinationOrigin}${path}`, expectation));
	}
	return pool(tasks, CONCURRENCY);
}
