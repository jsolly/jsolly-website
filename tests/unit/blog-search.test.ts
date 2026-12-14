import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ZodError } from "zod";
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

// These mirror the search page's documented contract (AGENTS.md, Blog): it
// fetches the build's index from /blog/search-index.json within 15 seconds,
// and the status line announces the first count at once and each later one
// after 400 ms without typing. They are the spec, not the module's constants.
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
// The index the build serves for POSTS.
const INDEX = JSON.stringify(buildSearchIndex(POSTS));

// One post's summary as the envelope (version 1) carries it, written out by
// hand so the malformed envelopes below do not depend on the builder.
const SUMMARY = {
	slug: "astro-islands",
	title: "Astro islands",
	description: "Hydrating only what needs it.",
};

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

/** A server that ignores the request's signal and answers when `send` runs. */
function late(): { readonly answer: Answer; send(response: Response): void } {
	const { promise, resolve } = Promise.withResolvers<Response>();
	return { answer: () => promise, send: resolve };
}

interface IndexRequest {
	readonly url: string;
	readonly signal: AbortSignal;
}

interface Session {
	readonly time: FakeTime;
	readonly logged: RecordingLog;
	readonly requests: IndexRequest[];
	readonly reports: ErrorCategory[];
	readonly states: SearchState[];
	readonly announced: (number | null)[];
	readonly stop: () => void;
}

/** Starts a session whose index requests take `answers` in order. */
function start(...answers: Answer[]): Session {
	const time = createFakeTime();
	const logged = recordingLog();
	const requests: IndexRequest[] = [];
	const reports: ErrorCategory[] = [];
	const states: SearchState[] = [];
	const announced: (number | null)[] = [];
	const ports: SearchPorts = {
		fetch(url, { signal }) {
			requests.push({ url, signal });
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

const kinds = ({ states }: Session) => states.map(({ kind }) => kind);
const urls = ({ requests }: Session) => requests.map(({ url }) => url);

function current({ states }: Session): SearchState {
	const state = states.at(-1);
	if (!state) throw new Error("The session showed no state");
	return state;
}

function ready(session: Session): Extract<SearchState, { kind: "ready" }> {
	const state = current(session);
	if (state.kind !== "ready")
		throw new Error(`Expected ready, not ${state.kind}`);
	return state;
}

function failed(session: Session): Extract<SearchState, { kind: "error" }> {
	const state = current(session);
	if (state.kind !== "error")
		throw new Error(`Expected error, not ${state.kind}`);
	return state;
}

/** The cause of the one failure a session logged. */
function loggedCause({ logged }: Session): unknown {
	const [line, ...more] = logged.lines;
	if (!line || more.length > 0 || line[0] !== "error" || line[1] !== FAILED) {
		throw new Error(
			`Expected one "${FAILED}" line, not ${logged.lines.length}`,
		);
	}
	return line[2];
}

describe("blog search session", () => {
	it("loads the index from the build's path and searches titles before article text", async () => {
		const session = start(served(INDEX));
		assert.deepEqual(kinds(session), ["loading"]);
		await session.time.advance(0);
		assert.deepEqual(urls(session), [INDEX_URL]);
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

	it("leaves no announcement waiting once the page stops the session, and announces nothing after", async () => {
		const session = start(served(INDEX));
		// Past the index deadline, so the only timers left are announcements.
		await session.time.advance(DEADLINE_MS);
		const { announce } = ready(session);
		announce(3);
		announce(2);
		assert.equal(session.time.pending, 1, "2 waits for typing to pause");
		session.stop();
		assert.equal(session.time.pending, 0);
		announce(1);
		assert.equal(session.time.pending, 0, "a stopped session sets no timer");
		await session.time.advance(PAUSE_MS * 2);
		assert.deepEqual(session.announced, [3]);
	});

	it("abandons a stalled index when the page stops the session, and shows, logs and reports nothing more", async () => {
		const session = start(stalled);
		await session.time.advance(DEADLINE_MS / 2);
		const [request] = session.requests;
		assert.equal(request?.signal.aborted, false);
		session.stop();
		assert.equal(request.signal.aborted, true, "the request is aborted");
		await session.time.advance(DEADLINE_MS);
		assert.deepEqual(kinds(session), ["loading"]);
		assert.deepEqual(session.logged.lines, []);
		assert.deepEqual(session.reports, []);
	});

	it("ignores an answer that arrives after the page stops the session", async () => {
		for (const response of [
			new Response(bodyOf(INDEX)),
			new Response(bodyOf("unavailable"), { status: 503 }),
		]) {
			const server = late();
			const session = start(server.answer);
			session.stop();
			server.send(response);
			// biome-ignore lint/performance/noAwaitInLoops: each answer runs its own session to the end.
			await session.time.advance(DEADLINE_MS);
			assert.deepEqual(kinds(session), ["loading"], String(response.status));
			assert.deepEqual(session.logged.lines, [], String(response.status));
			assert.deepEqual(session.reports, [], String(response.status));
		}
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

	it("fails an index the server answers with an HTTP error, naming the path and status", async () => {
		const session = start(served("unavailable", 500));
		await session.time.advance(0);
		failed(session);
		const cause = loggedCause(session);
		assert.ok(cause instanceof Error);
		assert.match(cause.message, /\/blog\/search-index\.json/u);
		assert.match(cause.message, /\b500\b/u);
		assert.deepEqual(session.reports, ["blog-search"]);
	});

	it("fails an index that is not JSON", async () => {
		const session = start(served("<!doctype html><title>Not found</title>"));
		await session.time.advance(0);
		failed(session);
		assert.ok(loggedCause(session) instanceof SyntaxError);
		assert.deepEqual(session.reports, ["blog-search"]);
	});

	it("fails an envelope of another version, with a repeated post, or without an index object", async () => {
		for (const [envelope, problem] of [
			[{ version: 2, documents: [SUMMARY], index: {} }, "version"],
			[
				{ version: 1, documents: [SUMMARY, SUMMARY], index: {} },
				"documents.1.slug",
			],
			[{ version: 1, documents: [SUMMARY], index: [] }, "index"],
		] as const) {
			const session = start(served(JSON.stringify(envelope)));
			// biome-ignore lint/performance/noAwaitInLoops: each malformed index runs its own session to the end.
			await session.time.advance(0);
			failed(session);
			const cause = loggedCause(session);
			assert.ok(cause instanceof ZodError, problem);
			assert.deepEqual(
				cause.issues.map(({ path }) => path.join(".")),
				[problem],
			);
			assert.deepEqual(session.reports, ["blog-search"], problem);
		}
	});

	it("fails an index whose summaries and term index name different posts", async () => {
		const built = buildSearchIndex(POSTS);
		const session = start(
			served(JSON.stringify({ ...built, documents: built.documents.slice(1) })),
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
		assert.deepEqual(urls(session), [INDEX_URL, INDEX_URL]);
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

	it("sends one request when Try again is pressed twice while the retry is out", async () => {
		const server = late();
		const session = start(served("unavailable", 500), server.answer);
		await session.time.advance(0);
		const { retry } = failed(session);
		const first = retry();
		const second = retry();
		server.send(new Response(bodyOf(INDEX)));
		await Promise.all([first, second]);
		assert.deepEqual(urls(session), [INDEX_URL, INDEX_URL]);
		assert.deepEqual(kinds(session), ["loading", "error", "loading", "ready"]);
		assert.deepEqual(session.reports, ["blog-search"]);
	});
});
