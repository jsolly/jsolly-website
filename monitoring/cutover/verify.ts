// Runs a cutover plan: every legacy probe on every target (and, for a target
// with an http origin, the 308 upgrade before it), then every destination probe
// on jsolly.com, a few at a time. Each probe is one GET that never follows
// redirects; a request that got no response is retried once.
import { JSOLLY_ORIGIN } from "../../build/blogthedata-redirects.ts";
import {
	type CutoverResponse,
	type Expectation,
	GROUP,
	type Group,
	locationProblem,
	type Plan,
	statusProblem,
} from "./plan.ts";

const CONCURRENCY = 8;
const REQUEST_TIMEOUT_MS = 30_000;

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

// The fields of `response` the cutover checks read.
function cutoverResponse(
	response: Response,
	body: Uint8Array | null,
): CutoverResponse {
	const { headers } = response;
	return {
		status: response.status,
		location: headers.get("location"),
		contentType: headers.get("content-type"),
		cacheControl: headers.get("cache-control"),
		mitigated: headers.get("x-vercel-mitigated"),
		body,
	};
}

/** A response, or the failure that ends its check. */
type Answer = CutoverResponse | { readonly failure: string };

/** No complete response arrived: worth one retry. */
interface NoResponse {
	readonly noResponse: string;
}

// Why a request got no response: fetch's own message is "fetch failed", and its
// cause names the connection error.
const reason = (error: unknown): string =>
	error instanceof Error
		? error.cause instanceof Error
			? error.cause.message
			: error.message
		: String(error);

/**
 * One GET of `url`, returning a redirect as answered. It reads the body only
 * when asked, cancelling it otherwise, so the connection is released either
 * way. Any rejection, before the response or while its body is read, is no
 * response.
 */
async function get(
	url: string,
	readBody: boolean,
): Promise<CutoverResponse | NoResponse> {
	try {
		const response = await fetch(url, {
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!readBody) {
			await response.body?.cancel();
			return cutoverResponse(response, null);
		}
		return cutoverResponse(
			response,
			new Uint8Array(await response.arrayBuffer()),
		);
	} catch (error) {
		return { noResponse: reason(error) };
	}
}

// `get` with one retry for a request that got no response.
async function ask(url: string, readBody: boolean): Promise<Answer> {
	const first = await get(url, readBody);
	if (!("noResponse" in first)) return first;
	console.error(`⚠ retrying ${url} after ${first.noResponse}`);
	const second = await get(url, readBody);
	return "noResponse" in second
		? { failure: `request failed: ${second.noResponse}` }
		: second;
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
 * Every check's outcome, in plan order. A request that gets no response twice
 * is its check's failure.
 */
export function verifyCutover(
	plan: Plan,
	targets: readonly Target[],
): Promise<CheckResult[]> {
	// Every expiry check measures from this one instant, so a run judges every
	// host's security.txt alike.
	const startedAt = Date.now();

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
		tasks.push(probe(group, `${JSOLLY_ORIGIN}${path}`, expectation));
	}
	return pool(tasks, CONCURRENCY);
}
