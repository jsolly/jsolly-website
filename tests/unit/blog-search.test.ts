import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { buildSearchIndex } from "../../src/lib/blog/search-index.server.ts";
import {
	type SearchPorts,
	type SearchState,
	startSearchSession,
} from "../../src/lib/blog/search-session.ts";
import type { ErrorCategory } from "../../src/lib/error-categories.ts";
import {
	bodyOf,
	createFakeTime,
	type FakeTime,
	type RecordingLog,
	recordingLog,
} from "../support/fake-ports.ts";

// The search page's contract (src/components/blog/Search.svelte): it fetches
// the build's index from /blog/search-index.json within 15 seconds, and the
// status line announces the first count at once and each later one after
// 400 ms without typing.
const INDEX_URL = "/blog/search-index.json";
const DEADLINE_MS = 15_000;
const PAUSE_MS = 400;
const FAILED = "Search index failed to load";

const POSTS = [
	{
		slug: "validating-django-forms",
		title: "Validating Django forms",
		description: "Server-side checks for every field.",
		text: "Forms clean their fields before a view saves anything.",
	},
	{
		slug: "partial-pages-with-htmx",
		title: "Partial pages with htmx",
		description: "Swapping fragments without a framework.",
		text: "Each response returns a fragment of the page.",
	},
	{
		slug: "astro-islands",
		title: "Astro islands",
		description: "Hydrating only what needs it.",
		text: "An older version of this site ran on Django.",
	},
];
const ENVELOPE = buildSearchIndex(POSTS);
const INDEX = JSON.stringify(ENVELOPE);

/** How the fake network answers one index request, given its signal. */
type Answer = (signal: AbortSignal) => Promise<Response>;

const served =
	(text: string, status = 200): Answer =>
	() =>
		Promise.resolve(new Response(bodyOf(text), { status }));

/** A request that never answers: only its signal ends it. */
const stalled: Answer = (signal) =>
	new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});

interface Session {
	readonly time: FakeTime;
	readonly logged: RecordingLog;
	readonly requests: string[];
	readonly reports: ErrorCategory[];
	readonly states: SearchState[];
	readonly announced: (number | null)[];
	readonly stop: () => void;
}

/** Starts a session whose index requests take `answers` in order. */
function start(...answers: Answer[]): Session {
	const time = createFakeTime();
	const logged = recordingLog();
	const requests: string[] = [];
	const reports: ErrorCategory[] = [];
	const states: SearchState[] = [];
	const announced: (number | null)[] = [];
	const ports: SearchPorts = {
		fetch(url, { signal }) {
			requests.push(url);
			const answer = answers.shift();
			if (!answer) throw new Error(`Unexpected index request ${url}`);
			return answer(signal);
		},
		deadline: time.deadline,
		timers: time,
		log: logged.log,
		report: (category) => {
			reports.push(category);
			return Promise.resolve();
		},
	};
	const stop = startSearchSession(ports, {
		state: (next) => states.push(next),
		announced: (count) => announced.push(count),
	});
	return { time, logged, requests, reports, states, announced, stop };
}

function current({ states }: Session): SearchState {
	const state = states.at(-1);
	if (!state) throw new Error("The session showed no state");
	return state;
}

function ready(session: Session) {
	const state = current(session);
	if (state.kind !== "ready")
		throw new Error(`Expected ready, not ${state.kind}`);
	return state;
}

function failed(session: Session) {
	const state = current(session);
	if (state.kind !== "error")
		throw new Error(`Expected error, not ${state.kind}`);
	return state;
}

/** The errors a session logged: each message and the cause that followed it. */
function loggedErrors({ logged }: Session): [string, unknown][] {
	return logged.lines.flatMap(([level, message, cause]) =>
		level === "error" ? [[message, cause]] : [],
	);
}

/** The cause of the one failure a session logged. */
function loggedCause(session: Session): unknown {
	const errors = loggedErrors(session);
	const [failure] = errors;
	if (errors.length !== 1 || !failure || failure[0] !== FAILED) {
		throw new Error(`Expected one "${FAILED}" line, not ${errors.length}`);
	}
	return failure[1];
}

describe("blog search session", () => {
	it("loads the index from the build's path and searches titles before article text", async () => {
		const session = start(served(INDEX));
		assert.deepEqual(
			session.states.map(({ kind }) => kind),
			["loading"],
		);
		await session.time.advance(0);
		assert.deepEqual(session.requests, [INDEX_URL]);
		const { search } = ready(session);
		assert.deepEqual(
			search("django").map(({ slug }) => slug),
			["validating-django-forms", "astro-islands"],
		);
		assert.deepEqual(search("   "), []);
		assert.deepEqual(session.logged.lines, []);
		assert.deepEqual(session.reports, []);
	});

	it("announces the first count at once and each later one after typing pauses", async () => {
		const session = start(served(INDEX));
		await session.time.advance(0);
		const { announce } = ready(session);
		announce(2);
		assert.deepEqual(session.announced, [2]);
		announce(1);
		await session.time.advance(PAUSE_MS - 1);
		assert.deepEqual(session.announced, [2]);
		await session.time.advance(1);
		assert.deepEqual(session.announced, [2, 1]);
		announce(null);
		await session.time.advance(PAUSE_MS);
		assert.deepEqual(
			session.announced,
			[2, 1, null],
			"null brings the hint back",
		);
	});

	it("drops a count still waiting when a newer one arrives", async () => {
		const session = start(served(INDEX));
		await session.time.advance(0);
		const { announce } = ready(session);
		announce(3);
		announce(2);
		await session.time.advance(PAUSE_MS - 100);
		announce(1);
		await session.time.advance(PAUSE_MS - 1);
		assert.deepEqual(session.announced, [3], "the first pause restarted");
		await session.time.advance(1);
		assert.deepEqual(session.announced, [3, 1]);
		await session.time.advance(PAUSE_MS * 2);
		assert.deepEqual(session.announced, [3, 1], "2 was never announced");
	});

	it("announces nothing still waiting once the page stops the session", async () => {
		const session = start(served(INDEX));
		await session.time.advance(0);
		const { announce } = ready(session);
		announce(3);
		announce(2);
		session.stop();
		await session.time.advance(DEADLINE_MS);
		assert.deepEqual(session.announced, [3]);
	});

	it("fails a stalled index at its 15-second deadline with one logged error and one report", async () => {
		const session = start(stalled);
		await session.time.advance(DEADLINE_MS - 1);
		assert.equal(current(session).kind, "loading");
		assert.deepEqual(session.logged.lines, []);
		await session.time.advance(1);
		failed(session);
		const cause = loggedCause(session);
		assert.ok(cause instanceof DOMException);
		assert.equal(cause.name, "TimeoutError");
		assert.deepEqual(session.reports, ["blog-search"]);
	});

	it("fails an index the server answers with an HTTP error", async () => {
		const session = start(served("unavailable", 500));
		await session.time.advance(0);
		failed(session);
		const cause = loggedCause(session);
		assert.ok(cause instanceof Error);
		assert.equal(cause.message, "Search index HTTP 500");
		assert.deepEqual(session.reports, ["blog-search"]);
	});

	it("fails an index that is not JSON, is another version, or repeats a post", async () => {
		const { documents } = ENVELOPE;
		for (const body of [
			"<!doctype html><title>Not found</title>",
			JSON.stringify({ ...ENVELOPE, version: 2 }),
			JSON.stringify({ ...ENVELOPE, documents: [...documents, ...documents] }),
		]) {
			const session = start(served(body));
			// biome-ignore lint/performance/noAwaitInLoops: each malformed index runs its own session to the end.
			await session.time.advance(0);
			failed(session);
			assert.ok(loggedCause(session) instanceof Error, body);
			assert.deepEqual(session.reports, ["blog-search"], body);
		}
	});

	it("fails an index whose summaries and term index name different posts", async () => {
		const session = start(
			served(
				JSON.stringify({ ...ENVELOPE, documents: ENVELOPE.documents.slice(1) }),
			),
		);
		await session.time.advance(0);
		failed(session);
		const cause = loggedCause(session);
		assert.ok(cause instanceof Error);
		assert.equal(
			cause.message,
			"Search index and document summaries do not match",
		);
	});

	it("loads again on Try again after a failure, and searches once the index arrives", async () => {
		const session = start(stalled, served(INDEX));
		await session.time.advance(DEADLINE_MS);
		const { retry } = failed(session);
		const retried = retry();
		assert.equal(current(session).kind, "loading");
		await retried;
		assert.deepEqual(session.requests, [INDEX_URL, INDEX_URL]);
		assert.deepEqual(
			ready(session)
				.search("htmx")
				.map(({ slug }) => slug),
			["partial-pages-with-htmx"],
		);
		assert.deepEqual(
			session.reports,
			["blog-search"],
			"only the failure reports",
		);
		const { announce } = ready(session);
		announce(1);
		assert.deepEqual(
			session.announced,
			[1],
			"the first count after a retry shows at once",
		);
	});
});
