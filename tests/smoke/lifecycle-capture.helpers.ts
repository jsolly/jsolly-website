// Helpers for the page-lifecycle scenarios: a loopback server for their
// documents, a page the runner's DevTools
// capture journals into a record the scenario waits on and reads, and a probe
// of the page's main-world globals.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext, Page } from "playwright";
import { journalDevtools } from "../../monitoring/production-smoke.ts";
import {
	createEventJournal,
	type EventJournalDocument,
	type PageJournal,
} from "../../monitoring/smoke-journal.ts";
import type { LifecycleEvent } from "../../monitoring/smoke-lifecycle.ts";

type Entry = EventJournalDocument["entries"][number];

/**
 * One page's journal, and a promise for the first entry that matches, which
 * settles as soon as the runner's capture journals it.
 */
function watchedJournal() {
	const journal = createEventJournal();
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
export const globals = (page: Page) =>
	page.evaluate(() => ({
		keys: Object.keys(window).sort((a, b) => a.localeCompare(b)),
		names: Object.getOwnPropertyNames(window).sort((a, b) =>
			a.localeCompare(b),
		),
	}));

export async function capturedPage(context: BrowserContext) {
	const page = await context.newPage();
	const journal = watchedJournal();
	await journalDevtools(context, page, journal.page);
	return { page, journal };
}

/** Serves `pages` (path to HTML) on loopback; any other path answers 404. */
export async function servePages(pages: ReadonlyMap<string, string>) {
	const server = createServer((request, response) => {
		const body = pages.get(new URL(request.url ?? "/", "http://x").pathname);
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
	return {
		origin: `http://127.0.0.1:${address.port}`,
		close: () =>
			new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	};
}
