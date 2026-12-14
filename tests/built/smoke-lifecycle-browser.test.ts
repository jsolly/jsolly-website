// The production smoke's page-lifecycle record in Chromium: the runner's
// DevTools capture (`journalDevtools`) on a page served from this machine,
// whose isolated-world script must report each document's start,
// DOMContentLoaded, load and pageshow, the connectivity the context's
// offline switch sets, and lifecycle events the page itself dispatches,
// while the page's main world gains no globals. Chromium's headless shell
// never hides or freezes a page (Page.setWebLifecycleState fires no
// freeze/resume there), so the visibility and freeze listeners are proven
// with events the main world dispatches, which the record marks untrusted.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { journalDevtools } from "../../monitoring/production-smoke.ts";
import {
	createEventJournal,
	type EventJournalDocument,
	type PageJournal,
} from "../../monitoring/smoke-journal.ts";
import {
	LIFECYCLE_BINDING,
	type LifecycleEvent,
} from "../../monitoring/smoke-lifecycle.ts";
import { nodeClock } from "../../src/lib/node-ports.ts";

type Entry = EventJournalDocument["entries"][number];

const PAGES = new Map([
	[
		"/",
		'<!doctype html><title>Home</title><a href="/next/">Next</a><script>window.pageGlobal = 1;</script>',
	],
	["/next/", "<!doctype html><title>Next</title><p>Next</p>"],
]);

let server: Server;
let origin: string;
let browser: Browser;

beforeAll(async () => {
	server = createServer((request, response) => {
		const body = PAGES.get(new URL(request.url ?? "/", "http://x").pathname);
		response.writeHead(body === undefined ? 404 : 200, {
			"content-type": "text/html; charset=utf-8",
		});
		response.end(body ?? "");
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const address: AddressInfo | string | null = server.address();
	if (address === null || typeof address === "string") {
		throw new Error(`The test server has no TCP address: ${address}`);
	}
	origin = `http://127.0.0.1:${address.port}`;
	browser = await launchLoopbackBrowser();
});

afterAll(async () => {
	await browser?.close();
	await new Promise((resolve) => server?.close(resolve));
});

/**
 * One page's journal, and a promise for the first entry that matches, which
 * settles as soon as the runner's capture journals it.
 */
function watchedJournal() {
	const journal = createEventJournal(nodeClock);
	const target = journal.openContext("block").openPage();
	const checks = new Set<() => void>();
	const journaled = () => {
		for (const check of checks) check();
	};
	const page: PageJournal = {
		page(event) {
			target.page(event);
			journaled();
		},
		devtools(event) {
			target.devtools(event);
			journaled();
		},
		lifecycle(event) {
			target.lifecycle(event);
			journaled();
		},
	};
	const entries = () => journal.document().entries;
	const lifecycle = (entry: Entry): (Entry & LifecycleEvent) | undefined =>
		entry.source === "lifecycle" ? entry : undefined;
	/** The first lifecycle entry `matches` accepts, once it is journaled. */
	const until = (matches: (entry: Entry & LifecycleEvent) => boolean) =>
		new Promise<Entry & LifecycleEvent>((resolve) => {
			const check = () => {
				for (const entry of entries()) {
					const found = lifecycle(entry);
					if (found !== undefined && matches(found)) {
						checks.delete(check);
						resolve(found);
						return;
					}
				}
			};
			checks.add(check);
			check();
		});
	const reports = () => entries().flatMap((entry) => lifecycle(entry) ?? []);
	return { page, entries, until, reports };
}

/** Every own property name of the page's main-world window, sorted. */
const globals = (page: Page) =>
	page.evaluate(() => ({
		keys: Object.keys(window).sort((a, b) => a.localeCompare(b)),
		names: Object.getOwnPropertyNames(window).sort((a, b) =>
			a.localeCompare(b),
		),
	}));

async function capturedPage(context: BrowserContext) {
	const page = await context.newPage();
	const journal = watchedJournal();
	await journalDevtools(context, page, journal.page);
	return { page, journal };
}

it("records each document's start, DOMContentLoaded, load and pageshow with the loader DevTools committed, and adds no main-world globals", {
	timeout: 60_000,
}, async () => {
	const plain = await browser.newContext();
	const uncaptured = await plain.newPage();
	await uncaptured.goto(`${origin}/`, { waitUntil: "load" });
	const before = await globals(uncaptured);
	await plain.close();

	const context = await browser.newContext();
	try {
		const { page, journal } = await capturedPage(context);
		await journal.until(
			({ event, url }) => event === "initial" && url === "about:blank",
		);
		await page.goto(`${origin}/`, { waitUntil: "load" });
		const home = await journal.until(
			({ event, url }) => event === "pageshow" && url === `${origin}/`,
		);
		assert.deepEqual(
			await globals(page),
			before,
			"the main world's globals are unchanged",
		);
		assert.equal(
			await page.evaluate((name) => name in window, LIFECYCLE_BINDING),
			false,
		);

		const committed = journal
			.entries()
			.flatMap((entry) =>
				entry.source === "devtools" && entry.event === "Page.frameNavigated"
					? [entry]
					: [],
			);
		const homeCommit = committed.find(({ url }) => url === `${origin}/`);
		assert.ok(homeCommit);
		const homeReports = journal
			.reports()
			.filter(
				({ executionContextId }) =>
					executionContextId === home.executionContextId,
			);
		assert.deepEqual(
			homeReports.map(({ event, target }) => [event, target]),
			[
				["initial", null],
				["DOMContentLoaded", "document"],
				["load", "document"],
				["pageshow", "document"],
			],
		);
		for (const report of homeReports) {
			assert.partialDeepStrictEqual(report, {
				frameId: homeCommit.frameId,
				loaderId: homeCommit.loaderId,
				url: `${origin}/`,
				visibilityState: "visible",
				hidden: false,
				onLine: true,
				hasFocus: true,
			});
		}
		const documentRequest = journal
			.entries()
			.find(
				(entry) =>
					entry.source === "devtools" &&
					entry.event === "Network.requestWillBeSent" &&
					entry.loaderId === homeCommit.loaderId &&
					entry.url === `${origin}/`,
			);
		assert.ok(documentRequest?.source === "devtools");
		assert.ok(documentRequest.event === "Network.requestWillBeSent");
		assert.ok(
			Math.abs(home.time - documentRequest.wallTime * 1_000) < 10_000,
			"report times and DevTools wall times share the wall clock",
		);

		await page.click("a");
		const next = await journal.until(
			({ event, url }) => event === "pageshow" && url === `${origin}/next/`,
		);
		const nextCommit = journal
			.entries()
			.find(
				(entry) =>
					entry.source === "devtools" &&
					entry.event === "Page.frameNavigated" &&
					entry.url === `${origin}/next/`,
			);
		assert.ok(nextCommit?.source === "devtools");
		assert.ok(nextCommit.event === "Page.frameNavigated");
		assert.equal(next.loaderId, nextCommit.loaderId);
		assert.notEqual(next.executionContextId, home.executionContextId);
		assert.ok(
			journal.entries().every((entry) => entry.event !== "capture-gap"),
			"the capture installed every step",
		);
	} finally {
		await context.close();
	}
});

it("records the connectivity the context's offline switch sets, and lifecycle events the page dispatches", {
	timeout: 60_000,
}, async () => {
	const context = await browser.newContext();
	try {
		const { page, journal } = await capturedPage(context);
		await page.goto(`${origin}/next/`, { waitUntil: "load" });
		await journal.until(
			({ event, url }) => event === "pageshow" && url === `${origin}/next/`,
		);

		await context.setOffline(true);
		assert.partialDeepStrictEqual(
			await journal.until(({ event }) => event === "offline"),
			{
				target: "window",
				trusted: true,
				onLine: false,
				visibilityState: "visible",
				hidden: false,
			},
		);
		await context.setOffline(false);
		assert.partialDeepStrictEqual(
			await journal.until(({ event }) => event === "online"),
			{ target: "window", trusted: true, onLine: true },
		);

		await page.evaluate(() => {
			document.dispatchEvent(new Event("visibilitychange"));
			document.dispatchEvent(new Event("freeze"));
			document.dispatchEvent(new Event("resume"));
			window.dispatchEvent(new FocusEvent("blur"));
			window.dispatchEvent(new FocusEvent("focus"));
			window.dispatchEvent(
				new PageTransitionEvent("pagehide", { persisted: true }),
			);
		});
		await journal.until(({ event }) => event === "pagehide");
		assert.deepEqual(
			journal
				.reports()
				.filter(({ trusted }) => trusted === false)
				.map(({ event, target, persisted }) => [event, target, persisted]),
			[
				["visibilitychange", "document", null],
				["freeze", "document", null],
				["resume", "document", null],
				["blur", "window", null],
				["focus", "window", null],
				["pagehide", "window", true],
			],
		);
		assert.ok(
			journal.entries().every((entry) => entry.event !== "capture-gap"),
		);
	} finally {
		await context.close();
	}
});
