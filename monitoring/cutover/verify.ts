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
// The longest body a check reads: every served file is a few KiB at most.
const MAX_BODY_BYTES = 1 << 20;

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

// The system errors of a connection that failed: Node's socket and resolver
// errors, and undici's socket and timeout errors.
const CONNECTION_CODES = [
	"EAI_AGAIN",
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETDOWN",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CLOSED",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
] as const;

type ConnectionCode = (typeof CONNECTION_CODES)[number];

/** Why no response arrived: the request's deadline passed, or its connection failed. */
type FailureCode = "timeout" | ConnectionCode;

const connectionCodes: ReadonlySet<string> = new Set(CONNECTION_CODES);

const isConnectionCode = (code: string): code is ConnectionCode =>
	connectionCodes.has(code);

/**
 * The response's body is longer than the transport reads. The response
 * arrived, so this fails the check and is never worth a retry.
 */
class OversizedBody extends Error {
	override readonly name = "OversizedBody";
	readonly url: string;
	readonly limit: number;

	constructor(url: string, limit: number) {
		super(`the body of ${url} is over ${limit} bytes`);
		this.url = url;
		this.limit = limit;
	}
}

// fetch, and a read or cancel of its body, reject with a TypeError both for a
// failed connection and for a request fetch refuses to send. Only a failed
// connection has a CONNECTION_CODES code on the TypeError's cause chain. The
// walk stops at a link it has already seen, so a looping chain ends.
function connectionCode(error: TypeError): ConnectionCode | null {
	const seen = new Set<Error>();
	for (
		let link: unknown = error.cause;
		link instanceof Error && !seen.has(link);
		link = link.cause
	) {
		if (
			"code" in link &&
			typeof link.code === "string" &&
			isConnectionCode(link.code)
		) {
			return link.code;
		}
		seen.add(link);
	}
	return null;
}

// Whether `error` is `signal`'s abort: once the signal has aborted, its reason
// itself, or the AbortError or TimeoutError a runtime may raise in its place.
const abortedBy = (signal: AbortSignal, error: unknown): boolean =>
	signal.aborted &&
	(error === signal.reason ||
		(error instanceof Error &&
			(error.name === "AbortError" || error.name === "TimeoutError")));

// Every byte of `body`, or OversizedBody once it runs past MAX_BODY_BYTES. The
// stream's chunks are kept as handed over and copied once, into a buffer of
// the final size. Leaving the loop early cancels the stream, which releases
// its connection.
async function readAtMost(
	url: string,
	body: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	if (body !== null) {
		for await (const chunk of body) {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) throw new OversizedBody(url, MAX_BODY_BYTES);
			chunks.push(chunk);
		}
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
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
	readonly noResponse: FailureCode;
}

/**
 * One GET of `url`, returning a redirect as answered. It reads the body only
 * when asked, cancelling it otherwise, so the connection is released either
 * way. A request whose deadline passes, or whose connection fails, before the
 * response or while its body is read or cancelled, got no response; a body
 * over MAX_BODY_BYTES fails its check. Any other rejection, such as a request
 * fetch refuses to send, is a bug and propagates unchanged, even after the
 * deadline passed.
 */
async function get(
	url: string,
	readBody: boolean,
): Promise<Answer | NoResponse> {
	// An unparsable URL is the caller's bug, never a failed request.
	const target = new URL(url);
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	try {
		const response = await fetch(target, { redirect: "manual", signal });
		if (!readBody) {
			await response.body?.cancel();
			return cutoverResponse(response, null);
		}
		return cutoverResponse(response, await readAtMost(url, response.body));
	} catch (error) {
		if (error instanceof OversizedBody) {
			return { failure: `body over ${error.limit} bytes` };
		}
		if (abortedBy(signal, error)) return { noResponse: "timeout" };
		const code = error instanceof TypeError ? connectionCode(error) : null;
		if (code !== null) return { noResponse: code };
		throw error;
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
 * Every check's outcome, in plan order. A request that gets no response twice,
 * or answers with a body too long to read, is its check's failure; a request
 * that rejects with anything else is a bug, and the run rejects with it.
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
