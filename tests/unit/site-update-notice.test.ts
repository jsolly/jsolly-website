import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import type { KeyValueStore } from "../../src/lib/ports.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import {
	browserWorkerControl,
	mountSiteUpdateNotice,
	type SiteUpdateElements,
} from "../../src/lib/site-update-notice.ts";
import {
	type ReleaseFetch,
	reloadForUpdate,
	staleUpdateAttempt,
} from "../../src/lib/website-update.ts";
import {
	blockedStore,
	bodyOf,
	createFakeTime,
	memoryStore,
	recordDiagnostics,
	settle,
} from "../support/fake-ports.ts";

// docs/development.md "Website updates": a different SHA offers Update and
// reload; Later collapses the actions and Show update reopens them; dismissal
// belongs to that release; a click rechecks the target and a newer target
// needs a second choice; dirty work asks first; nothing reloads on its own; a
// reload that still receives the old shell leaves a manual retry notice;
// pages a recipe worker controls hide this notice.
const MINUTE = 60_000;
const ORIGIN = "https://www.jsolly.com";
const ANNOUNCEMENT =
	"Update available. A new version of this website is ready.";
const STALE_SHELL =
	"This tab still has an older version. Try Update and reload again.";
const TARGET_CHANGED =
	"A different update is now available. Choose Update and reload again when ready.";
const CHECK_FAILED =
	"Could not check the update. Reconnect and try Update and reload again.";

function release(hex: string): ReleaseId {
	const id = hex.repeat(40);
	if (!isReleaseId(id)) throw new Error(`${id} is not a release id`);
	return id;
}
const A = release("a");
const B = release("b");
const C = release("c");

// The markup UpdateNotice.astro renders, with the Button component's <button>s.
const noticeMarkup = (loaded: string) =>
	[
		`<aside id="site-update-notice" data-release="${loaded}" hidden>`,
		`<p role="status">${ANNOUNCEMENT}</p>`,
		'<div id="site-update-details">',
		"<p>Reload when you are ready. Unsaved changes in this tab will reset.</p>",
		'<button id="site-update-button">Update and reload</button>',
		'<button id="site-update-later">Later</button>',
		"</div>",
		'<div id="site-update-reopen" hidden>',
		'<button id="site-update-show">Show update</button>',
		"</div>",
		"</aside>",
	].join("");

interface NoticeOptions {
	readonly loaded?: string;
	readonly session?: KeyValueStore;
	readonly controlled?: boolean;
	readonly confirmAnswer?: boolean;
	readonly page?: string;
}

function mountNotice({
	loaded = A,
	session = memoryStore(),
	controlled = false,
	confirmAnswer = true,
	page = "",
}: NoticeOptions = {}) {
	const { window } = new JSDOM(`<body>${noticeMarkup(loaded)}${page}</body>`);
	const { document } = window;
	const find = (selector: string) => {
		const element = document.querySelector(selector);
		if (!(element instanceof window.HTMLElement))
			throw new Error(`Missing ${selector}`);
		return element;
	};
	const button = (selector: string) => {
		const element = find(selector);
		if (!(element instanceof window.HTMLButtonElement))
			throw new Error(`${selector} is not a button`);
		return element;
	};
	const elements: SiteUpdateElements = {
		notice: find("#site-update-notice"),
		status: find("p[role=status]"),
		details: find("#site-update-details"),
		reopen: find("#site-update-reopen"),
		update: button("#site-update-button"),
		later: button("#site-update-later"),
		show: button("#site-update-show"),
	};

	const time = createFakeTime();
	const diagnostics = recordDiagnostics();
	const faults: unknown[] = [];
	const server: {
		release: ReleaseId | Error;
		status: number;
		/** Holds every response until the request aborts. */
		stalled: boolean;
		reads: number;
	} = { release: A, status: 200, stalled: false, reads: 0 };
	const fetch: ReleaseFetch = (_url, { signal }) => {
		server.reads += 1;
		if (!signal) throw new Error("A release read must be abortable");
		if (server.stalled)
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
		if (server.release instanceof Error) return Promise.reject(server.release);
		const body = { sha: server.release };
		return Promise.resolve({
			ok: server.status >= 200 && server.status < 300,
			status: server.status,
			redirected: false,
			url: `${ORIGIN}/release.json`,
			headers: new Headers({ "content-type": "application/json" }),
			body: bodyOf(JSON.stringify(body)),
		});
	};
	const network = { online: true };
	let workerControl = controlled;
	const workerListeners = new Set<() => void>();
	const workers = {
		listeners: workerListeners,
		/** A recipe worker takes control of the page. */
		take() {
			workerControl = true;
			for (const listener of workerListeners) listener();
		},
	};
	const prompts: string[] = [];
	let reloads = 0;

	const stop = mountSiteUpdateNotice(elements, {
		clock: time,
		timers: time,
		random: () => 0.5,
		diagnostics: diagnostics.port,
		reportFault: (error) => {
			faults.push(error);
		},
		page: {
			connected: () => network.online,
			online: () => network.online,
			subscribe: () => undefined,
		},
		fetch,
		origin: ORIGIN,
		session,
		reload: () => {
			reloads += 1;
		},
		document,
		confirm: (message) => {
			prompts.push(message);
			return confirmAnswer;
		},
		workers: {
			controlled: () => workerControl,
			subscribe(listener) {
				workerListeners.add(listener);
				return () => {
					workerListeners.delete(listener);
				};
			},
		},
	});
	// Each replacement of the live status text is an announcement.
	const announcements: string[] = [];
	new window.MutationObserver(() => {
		announcements.push(elements.status.textContent);
	}).observe(elements.status, { childList: true });

	const visible = (element: HTMLElement) =>
		!element.closest("[hidden]") && !elements.notice.hidden;
	return {
		document,
		elements,
		time,
		server,
		network,
		workers,
		diagnostics,
		faults,
		prompts,
		announcements,
		stop,
		session,
		get reloads() {
			return reloads;
		},
		/** What the visitor can see and use. */
		view: () => ({
			shown: !elements.notice.hidden,
			message: elements.status.textContent,
			actions: visible(elements.update) && visible(elements.later),
			reopen: visible(elements.show),
			busy: elements.update.disabled,
		}),
		focused: () => document.activeElement,
		/** Lets the scheduled check run, then the visitor's next click. */
		click: async (element: HTMLButtonElement) => {
			element.click();
			await settle();
		},
	};
}

const OFFERED = {
	shown: true,
	message: ANNOUNCEMENT,
	actions: true,
	reopen: false,
	busy: false,
};

describe("site update notice", () => {
	it("stays hidden while the deployed release is the loaded one", async () => {
		const notice = mountNotice();
		await notice.time.advance(30 * MINUTE);
		assert.equal(notice.server.reads, 7, "startup and every five minutes");
		assert.equal(notice.view().shown, false);
		assert.equal(notice.reloads, 0);
	});

	it("offers Update and reload once a check finds a different release, and never reloads on its own", async () => {
		const notice = mountNotice();
		await notice.time.advance(0);
		notice.server.release = B;
		await notice.time.advance(5 * MINUTE);
		assert.deepEqual(notice.view(), OFFERED);
		assert.deepEqual(notice.announcements, [ANNOUNCEMENT]);

		await notice.time.advance(60 * MINUTE);
		assert.equal(notice.reloads, 0);
		assert.deepEqual(
			notice.announcements,
			[ANNOUNCEMENT],
			"later checks of the same release do not re-announce it",
		);
	});

	it("collapses with Later and reopens with Show update, moving focus to the next control", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);

		await notice.click(notice.elements.later);
		assert.deepEqual(notice.view(), {
			...OFFERED,
			actions: false,
			reopen: true,
		});
		assert.equal(notice.focused(), notice.elements.show);

		await notice.click(notice.elements.show);
		assert.deepEqual(notice.view(), OFFERED);
		assert.equal(notice.focused(), notice.elements.update);
	});

	it("announces a distinct release again after Later", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		await notice.click(notice.elements.later);

		notice.server.release = C;
		await notice.time.advance(5 * MINUTE);
		assert.deepEqual(notice.view(), OFFERED);
		assert.deepEqual(notice.announcements, [ANNOUNCEMENT, ANNOUNCEMENT]);
	});

	it("hides again when the deployment returns to the loaded release", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		notice.server.release = A;
		await notice.time.advance(5 * MINUTE);
		assert.equal(notice.view().shown, false);
	});

	it("rechecks on Update and reload and reloads into the offered release", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		const reads = notice.server.reads;

		await notice.click(notice.elements.update);
		assert.equal(notice.server.reads, reads + 1);
		assert.equal(notice.reloads, 1);
		assert.equal(
			staleUpdateAttempt("site", A, {
				session: notice.session,
				diagnostics: notice.diagnostics.port,
			}),
			B,
			"the attempt is recorded for a reload that still gets the old shell",
		);
	});

	it("asks for a second choice when a newer release replaced the offered one", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		notice.server.release = C;

		await notice.click(notice.elements.update);
		assert.equal(notice.reloads, 0);
		assert.deepEqual(notice.view(), { ...OFFERED, message: TARGET_CHANGED });

		await notice.click(notice.elements.update);
		assert.equal(notice.reloads, 1);
	});

	it("drops the offer when Update and reload finds the loaded release deployed again", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		notice.server.release = A;

		await notice.click(notice.elements.update);
		assert.equal(notice.reloads, 0);
		assert.equal(notice.view().shown, false);
	});

	it("disables its actions while Update and reload checks", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		notice.elements.update.click();
		assert.equal(notice.view().busy, true);
		assert.equal(notice.elements.later.disabled, true);
		await settle();
		assert.equal(notice.reloads, 1);
		assert.equal(notice.view().busy, false);
	});

	it("explains a failed check and keeps the offer when offline or the read fails", async () => {
		const offline = mountNotice();
		offline.server.release = B;
		await offline.time.advance(0);
		const reads = offline.server.reads;
		offline.network.online = false;
		await offline.click(offline.elements.update);
		assert.equal(offline.server.reads, reads, "no request while offline");
		assert.deepEqual(offline.view(), { ...OFFERED, message: CHECK_FAILED });
		assert.deepEqual(offline.diagnostics.errors, [
			["Site update reload check failed.", "Error"],
		]);

		const failing = mountNotice();
		failing.server.release = B;
		await failing.time.advance(0);
		failing.server.release = new TypeError("Failed to fetch");
		await failing.click(failing.elements.update);
		assert.equal(failing.reloads, 0);
		assert.deepEqual(failing.view(), { ...OFFERED, message: CHECK_FAILED });
		assert.deepEqual([...offline.faults, ...failing.faults], []);
	});

	it("reports a failed scheduled check without changing what the visitor sees", async () => {
		const notice = mountNotice();
		notice.server.release = new TypeError("Failed to fetch");
		await notice.time.advance(0);
		assert.equal(notice.view().shown, false);
		assert.deepEqual(notice.diagnostics.errors, [
			["Site update check failed.", "TypeError"],
		]);
		assert.deepEqual(notice.faults, [], "a failed check is not a fault");
	});

	it("reports why a scheduled check got no release metadata", async () => {
		const notice = mountNotice();
		notice.server.status = 503;
		await notice.time.advance(0);
		assert.equal(notice.view().shown, false);
		assert.deepEqual(notice.diagnostics.errors, [
			[
				"Site update check failed.",
				"ReleaseMetadataError",
				"Release metadata request failed with HTTP 503",
			],
		]);
	});

	it("asks before discarding unsaved work, and a cancel keeps the tab and its focus", async () => {
		const notice = mountNotice({
			confirmAnswer: false,
			page: '<ul><li class="trn-ingredient checked">Eggs</li></ul>',
		});
		notice.server.release = B;
		await notice.time.advance(0);
		const reads = notice.server.reads;

		await notice.click(notice.elements.update);
		assert.equal(notice.prompts.length, 1);
		assert.equal(notice.server.reads, reads);
		assert.equal(notice.reloads, 0);
		assert.equal(notice.focused(), notice.elements.update);
		assert.deepEqual(notice.view(), OFFERED);
	});

	it("leaves a manual retry notice when a reload still received the old release", async () => {
		const store = memoryStore();
		const previous = recordDiagnostics();
		reloadForUpdate("site", A, B, {
			session: store,
			diagnostics: previous.port,
			reload: () => undefined,
		});

		const notice = mountNotice({ session: store });
		assert.deepEqual(notice.view(), { ...OFFERED, message: STALE_SHELL });
		notice.server.release = B;
		await notice.time.advance(30 * MINUTE);
		assert.deepEqual(notice.view(), { ...OFFERED, message: STALE_SHELL });
		assert.equal(notice.reloads, 0, "the retry is the visitor's choice");

		await notice.click(notice.elements.update);
		assert.equal(notice.reloads, 1);
	});

	it("still works when session storage is blocked", async () => {
		const notice = mountNotice({ session: blockedStore });
		notice.server.release = B;
		await notice.time.advance(0);
		assert.deepEqual(notice.view(), OFFERED);
		await notice.click(notice.elements.update);
		assert.equal(notice.reloads, 1);
	});

	it("stays hidden on pages a recipe worker controls, and hides when one takes control", async () => {
		const store = memoryStore();
		reloadForUpdate("site", A, B, {
			session: store,
			diagnostics: recordDiagnostics().port,
			reload: () => undefined,
		});
		const controlled = mountNotice({ session: store, controlled: true });
		controlled.server.release = B;
		await controlled.time.advance(30 * MINUTE);
		assert.equal(controlled.view().shown, false);
		assert.equal(controlled.server.reads, 0);
		await controlled.click(controlled.elements.update);
		assert.equal(controlled.reloads, 0);

		const taken = mountNotice();
		taken.server.release = B;
		await taken.time.advance(0);
		assert.equal(taken.view().shown, true);
		taken.workers.take();
		assert.equal(taken.view().shown, false);
	});

	it("refuses to start without a full loaded release", () => {
		for (const loaded of ["", "main", "A".repeat(40)])
			assert.throws(
				() => mountNotice({ loaded }),
				/Site update notice needs a full release SHA in data-release/u,
			);
	});

	it("stops checking and listening once unmounted", async () => {
		const notice = mountNotice();
		await notice.time.advance(0);
		notice.stop();
		assert.equal(notice.time.pending, 0);
		assert.equal(notice.workers.listeners.size, 0);
		notice.server.release = B;
		const reads = notice.server.reads;
		await notice.time.advance(60 * MINUTE);
		assert.equal(notice.server.reads, reads);
		await notice.click(notice.elements.update);
		assert.equal(notice.server.reads, reads);
	});

	it("abandons an Update and reload still reading the release once unmounted", async () => {
		const notice = mountNotice();
		notice.server.release = B;
		await notice.time.advance(0);
		notice.server.stalled = true;
		await notice.click(notice.elements.update);
		assert.equal(notice.view().busy, true);
		notice.stop();
		await notice.time.advance(MINUTE);
		assert.equal(notice.reloads, 0);
		assert.deepEqual(notice.diagnostics.errors, []);
		assert.deepEqual(notice.faults, []);
	});
});

describe("browser worker control", () => {
	it("reports no control where the browser has no service workers", () => {
		const { navigator } = new JSDOM("").window;
		const workers = browserWorkerControl(navigator);
		assert.equal(workers.controlled(), false);
		workers.subscribe(() => undefined)();
	});
});
