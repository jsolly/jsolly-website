// The production smoke's page-lifecycle record up to the browser: the
// isolated-world script run in a jsdom window, whose reports must be what the
// runner reads; which document each report belongs to, fed DevTools facts in
// the order Chromium sends them; and the journal entries the reports become.
// tests/built/smoke-lifecycle-browser.test.ts runs the script in Chromium.
import assert from "node:assert/strict";
import { runInContext } from "node:vm";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import { createEventJournal } from "../../monitoring/smoke-journal.ts";
import {
	LIFECYCLE_BINDING,
	LIFECYCLE_SCRIPT,
	LIFECYCLE_WORLD,
	type LifecycleEvent,
	lifecycleDocuments,
} from "../../monitoring/smoke-lifecycle.ts";
import { createFakeTime } from "../support/fake-ports.ts";

const ABOUT = "https://www.jsolly.com/about/";

/** A report as the script sends it. */
const REPORT = {
	event: "initial",
	target: null,
	trusted: null,
	visibilityState: "visible",
	hidden: false,
	onLine: true,
	hasFocus: true,
	persisted: null,
	timeOrigin: 1_700_000_000_000.25,
	time: 1_700_000_000_452.5,
	dateNow: 1_700_000_000_452,
	url: ABOUT,
};

const report = (fields: Partial<LifecycleEvent> = {}) =>
	JSON.stringify({ ...REPORT, ...fields });

/**
 * A jsdom page at /about/ with the script run in it, as Chromium runs it at
 * document start, and every report it sent so far, read as the runner reads
 * them.
 */
function scriptedPage(send?: (payload: string) => void) {
	const dom = new JSDOM(
		"<!doctype html><main><button>Menu</button><img alt=''></main>",
		{ url: ABOUT, runScripts: "outside-only", pretendToBeVisual: true },
	);
	const payloads: string[] = [];
	Object.defineProperty(dom.window, LIFECYCLE_BINDING, {
		value:
			send ??
			((payload: string) => {
				payloads.push(payload);
			}),
	});
	const loaded = new Promise<void>((resolve) => {
		dom.window.addEventListener("load", () => resolve());
	});
	runInContext(LIFECYCLE_SCRIPT, dom.getInternalVMContext());
	const documents = lifecycleDocuments();
	const reports = () =>
		payloads.map((payload) => {
			const received = documents.received(7, payload);
			if (!received.ok) throw new Error(received.error);
			return received.event;
		});
	return { window: dom.window, reports, loaded };
}

describe("the lifecycle script", () => {
	it("reports the document's state when it starts, at load and at pageshow, in reports the runner reads", async () => {
		const { window, reports, loaded } = scriptedPage();
		await loaded;
		assert.partialDeepStrictEqual(reports(), [
			{
				event: "initial",
				target: null,
				trusted: null,
				visibilityState: "visible",
				hidden: false,
				onLine: true,
				persisted: null,
				url: ABOUT,
				executionContextId: 7,
			},
			{ event: "load", target: "document", trusted: true, url: ABOUT },
			{ event: "pageshow", target: "document", persisted: false },
		]);
		const [initial] = reports();
		assert.ok(initial);
		assert.equal(initial.timeOrigin, window.performance.timeOrigin);
		assert.ok(initial.time >= initial.timeOrigin);
		assert.equal(initial.hasFocus, window.document.hasFocus());
	});

	it("reports every lifecycle event in the capture phase, naming its target, whether it was trusted and a transition's persisted", async () => {
		const { window, reports, loaded } = scriptedPage();
		await loaded;
		const { document } = window;
		const before = reports().length;
		document.dispatchEvent(new window.Event("visibilitychange"));
		document.dispatchEvent(new window.Event("freeze"));
		document.dispatchEvent(new window.Event("resume"));
		window.dispatchEvent(new window.Event("offline"));
		window.dispatchEvent(new window.Event("online"));
		window.dispatchEvent(new window.Event("blur"));
		window.dispatchEvent(new window.Event("focus"));
		document
			.querySelector("button")
			?.dispatchEvent(new window.FocusEvent("focus"));
		window.dispatchEvent(
			new window.PageTransitionEvent("pagehide", { persisted: true }),
		);
		window.dispatchEvent(
			new window.PageTransitionEvent("pageshow", { persisted: false }),
		);
		// An element's load is not the document's, even when it bubbles.
		document
			.querySelector("img")
			?.dispatchEvent(new window.Event("load", { bubbles: true }));
		assert.deepEqual(
			reports()
				.slice(before)
				.map(({ event, target, trusted, persisted }) => [
					event,
					target,
					trusted,
					persisted,
				]),
			[
				["visibilitychange", "document", false, null],
				["freeze", "document", false, null],
				["resume", "document", false, null],
				["offline", "window", false, null],
				["online", "window", false, null],
				["blur", "window", false, null],
				["focus", "window", false, null],
				["focus", "element", false, null],
				["pagehide", "window", false, true],
				["pageshow", "window", false, false],
			],
		);
	});

	it("stays silent without its binding, and when the binding throws", async () => {
		const missing = new JSDOM("<!doctype html>", {
			url: ABOUT,
			runScripts: "outside-only",
		});
		assert.doesNotThrow(() =>
			runInContext(LIFECYCLE_SCRIPT, missing.getInternalVMContext()),
		);
		let calls = 0;
		const { window, loaded } = scriptedPage(() => {
			calls += 1;
			throw new Error("binding gone");
		});
		await loaded;
		assert.doesNotThrow(() =>
			window.dispatchEvent(new window.Event("offline")),
		);
		assert.ok(calls >= 3, "initial, load and offline each tried to report");
	});
});

describe("lifecycle documents", () => {
	it("names each report's world, frame and the loader its frame last committed when the world was created", () => {
		const documents = lifecycleDocuments();
		documents.committed("MAIN", "BLANK");
		documents.created({ id: 3, name: LIFECYCLE_WORLD, frameId: "MAIN" });
		documents.committed("MAIN", "ABOUT");
		documents.created({ id: 5, name: "", frameId: "MAIN" });
		documents.created({ id: 6, name: LIFECYCLE_WORLD, frameId: "MAIN" });
		documents.committed("MAIN", "CONTACT");
		assert.deepEqual(
			documents.received(6, report({ event: "pageshow", persisted: false })),
			{
				ok: true,
				event: {
					event: "pageshow",
					target: null,
					trusted: null,
					visibilityState: "visible",
					hidden: false,
					onLine: true,
					hasFocus: true,
					persisted: false,
					timeOrigin: 1_700_000_000_000.25,
					time: 1_700_000_000_452.5,
					dateNow: 1_700_000_000_452,
					url: ABOUT,
					executionContextId: 6,
					frameId: "MAIN",
					loaderId: "ABOUT",
				},
			},
		);
		assert.partialDeepStrictEqual(documents.received(3, report()), {
			ok: true,
			event: { executionContextId: 3, frameId: "MAIN", loaderId: "BLANK" },
		});
	});

	it("leaves the frame or loader null when DevTools never named it", () => {
		const documents = lifecycleDocuments();
		documents.created({ id: 2, name: LIFECYCLE_WORLD, frameId: "CHILD" });
		documents.created({ id: 4, name: LIFECYCLE_WORLD, frameId: null });
		const cases: [number, string | null][] = [
			[2, "CHILD"],
			[4, null],
			[9, null],
		];
		for (const [id, frameId] of cases) {
			assert.partialDeepStrictEqual(documents.received(id, report()), {
				ok: true,
				event: { executionContextId: id, frameId, loaderId: null },
			});
		}
	});

	it("refuses a report it cannot read, saying why", () => {
		const documents = lifecycleDocuments();
		const { hidden: _hidden, ...withoutHidden } = REPORT;
		const cases: [string, RegExp][] = [
			["{", /^unreadable report: SyntaxError/u],
			[JSON.stringify(withoutHidden), /^malformed report: .*hidden/su],
			[
				JSON.stringify({ ...REPORT, event: "unload" }),
				/^malformed report: .*event/su,
			],
			[JSON.stringify({ ...REPORT, extra: 1 }), /^malformed report: .*extra/su],
		];
		for (const [payload, why] of cases) {
			const received = documents.received(1, payload);
			assert.equal(received.ok, false, payload);
			assert.match(received.ok ? "" : received.error, why);
		}
	});
});

describe("lifecycle journal entries", () => {
	it("stamps each report like every other entry, after the DevTools events before it", async () => {
		const time = createFakeTime(2_000);
		const journal = createEventJournal(time);
		const page = journal.openContext("block").openPage();
		page.devtools({
			event: "Page.frameNavigated",
			frameId: "MAIN",
			parentId: null,
			loaderId: "ABOUT",
			url: ABOUT,
			type: "Navigation",
		});
		await time.advance(7);
		const documents = lifecycleDocuments();
		documents.committed("MAIN", "ABOUT");
		documents.created({ id: 6, name: LIFECYCLE_WORLD, frameId: "MAIN" });
		const received = documents.received(
			6,
			report({
				event: "offline",
				target: "window",
				trusted: true,
				onLine: false,
			}),
		);
		assert.ok(received.ok);
		page.lifecycle(received.event);
		assert.deepEqual(journal.document().entries[1], {
			seq: 1,
			at: 2_007,
			context: 0,
			page: 0,
			source: "lifecycle",
			...received.event,
		});
		assert.partialDeepStrictEqual(journal.document().entries[1], {
			event: "offline",
			onLine: false,
			loaderId: "ABOUT",
		});
	});
});
