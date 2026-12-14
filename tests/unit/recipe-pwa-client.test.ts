// The recipe app status, driven through its ports on one simulated browser: a
// service worker container whose workers install, wait, activate and answer
// the release handshake the way the recipe worker does, fake time, an
// in-memory session and the status markup RecipePwa.astro renders.
// Expectations come from docs/recipes.md ("A connected visit or throttled
// online focus/reconnection check can download an updated shell. **Update and
// reload** activates that verified release and reloads only the requesting
// tab ...") and docs/development.md ("Website updates"), and from the status
// copy the built PWA suites read, never from the controller's own helpers.
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { describe, it, onTestFinished } from "vitest";
import {
	mountRecipePwa,
	type RecipeRegistration,
	type RecipeWorker,
	type RecipeWorkerContainer,
} from "../../src/components/recipes/recipe-pwa-controller.ts";
import {
	initialRecipePwa,
	type RecipePwaState,
	recipePwaView,
} from "../../src/components/recipes/recipe-pwa-status.ts";
import { classifyRegistrationFailure } from "../../src/components/recipes/recipe-registration-report.ts";
import type { ErrorCategory } from "../../src/lib/error-categories.ts";
import type { KeyValueStore } from "../../src/lib/ports.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import type { PageSignal } from "../../src/lib/website-update.ts";
import {
	createFakeTime,
	memoryStore,
	recordingLog,
	settle,
} from "../support/fake-ports.ts";

const MINUTE = 60_000;
const ORIGIN = "https://www.jsolly.com";
const SCRIPT = `${ORIGIN}/recipes/service-worker.js`;
const SCOPE = `${ORIGIN}/recipes/`;

const INSTRUCTIONS =
	"Save recipes to your home screen. On iPhone or iPad, open in Safari and choose Share → Add to Home Screen. Other browsers offer Install or Add to Home Screen in their menu.";
const SAVED = `Opened recipes can be saved for offline use. ${INSTRUCTIONS}`;
const OFFLINE =
	"You are offline. Open Saved recipes to find recipes available on this device. External links need a connection.";
const NOT_SAVED = `Recipes could not be saved offline. Reconnect and reload to try again. ${INSTRUCTIONS}`;
const READY =
	"Update available. The updated app is ready. Your saved recipes stay available.";
const OTHER_TAB =
	"Recipes were updated in another tab. Reload when you are ready.";
const APPLYING = "Applying recipe update…";
const TARGET_CHANGED =
	"A different recipe update is now available. Choose Update and reload again when ready.";
const APPLY_FAILED =
	"The recipe update could not be applied. Try Update and reload again.";
const STALE_SHELL =
	"This tab still has an older version. Try Update and reload again.";
const CHECK_FAILED =
	"Could not check for recipe updates. Saved recipes remain available. Reconnect and try again.";
const VERIFY_FAILED =
	"Could not verify the recipe update. Saved recipes remain available. Try Update and reload again.";
const DOWNLOAD_FAILED =
	"Update download failed. Previously saved recipes remain available offline. Reconnect and reload to retry the update.";

function release(hex: string): ReleaseId {
	const id = hex.repeat(40);
	if (!isReleaseId(id)) throw new Error(`${id} is not a release id`);
	return id;
}
const RELEASE_A = release("a");
const RELEASE_B = release("b");
const RELEASE_C = release("c");

// The markup RecipePwa.astro renders, with the Button component's <button>s.
const STATUS_MARKUP = [
	'<aside class="recipe-pwa update-notice" hidden aria-label="Recipe app status">',
	`<p id="recipe-offline-status" role="status">${INSTRUCTIONS}</p>`,
	'<div id="recipe-update-action" hidden>',
	"<p>Reloading resets unsaved cooking progress in this tab. Other tabs stay open.</p>",
	'<div class="update-notice-actions">',
	'<button type="button" id="recipe-update-button">Update and reload</button>',
	'<button type="button" id="recipe-update-later">Later</button>',
	"</div></div>",
	'<div id="recipe-update-reopen" hidden><button type="button" id="recipe-update-show">Show update</button></div>',
	"</aside>",
].join("");

type Message = Parameters<RecipeWorker["postMessage"]>[0];

/** How a worker answers the release handshake. */
type Answer = "release" | "silence" | "nonsense";

/**
 * A recipe service worker: it answers RECIPE_VERSION with its release and
 * activates on request while waiting. A scenario changes how it behaves only
 * through `serves`, `answers` and `honorsActivation`.
 */
class FakeWorker implements RecipeWorker {
	readonly scriptURL: string;
	state: ServiceWorkerState = "installing";
	readonly received: Message[] = [];
	#release: ReleaseId;
	#answer: Answer = "release";
	#activates = true;
	readonly #events = new EventTarget();
	readonly #onActivate: (worker: FakeWorker) => void;

	constructor(
		serves: ReleaseId,
		onActivate: (worker: FakeWorker) => void,
		scriptURL = SCRIPT,
	) {
		this.#release = serves;
		this.#onActivate = onActivate;
		this.scriptURL = scriptURL;
	}

	/** Names `id` from now on, as a worker replaced on the server would. */
	serves(id: ReleaseId): this {
		this.#release = id;
		return this;
	}

	/** How the worker answers the release handshake from now on. */
	answers(answer: Answer): this {
		this.#answer = answer;
		return this;
	}

	/** Whether ACTIVATE_RECIPE_UPDATE for its release activates it while it waits. */
	honorsActivation(activates: boolean): this {
		this.#activates = activates;
		return this;
	}

	/** Moves to `state` and fires statechange, as the browser does. */
	become(state: ServiceWorkerState) {
		this.state = state;
		this.#events.dispatchEvent(new Event("statechange"));
	}

	postMessage(message: Message, transfer: Transferable[]) {
		this.received.push(message);
		if (message.type === "RECIPE_VERSION") {
			const [port] = transfer;
			if (!(port instanceof MessagePort))
				throw new TypeError("A version request carries its reply port");
			if (this.#answer === "release")
				port.postMessage({ release: this.#release });
			if (this.#answer === "nonsense") port.postMessage({ release: "v2" });
		}
		if (
			message.type === "ACTIVATE_RECIPE_UPDATE" &&
			message.release === this.#release &&
			this.#activates
		)
			void settle().then(() => this.#onActivate(this));
	}

	addEventListener(type: "statechange", listener: () => void) {
		this.#events.addEventListener(type, listener);
	}

	removeEventListener(type: "statechange", listener: () => void) {
		this.#events.removeEventListener(type, listener);
	}
}

/** What the next `registration.update()` finds on the server. */
type Deployment =
	| { readonly kind: "unchanged" }
	| { readonly kind: "release"; readonly release: ReleaseId }
	/** A worker script that fails to install. */
	| { readonly kind: "broken" }
	/** A maintenance deploy: the worker script answers 404. */
	| { readonly kind: "missing" }
	| { readonly kind: "unanswered" };

/** What `register()` does. */
type Registering =
	/** A first visit: the worker for `release` installs and claims the page. */
	| { readonly kind: "first-visit"; readonly release: ReleaseId }
	/** A first visit whose worker download fails. */
	| { readonly kind: "first-visit-fails" }
	/**
	 * A returning visit: the active worker serves `release` and controls the
	 * page, unless a hard reload bypassed it.
	 */
	| {
			readonly kind: "returning";
			readonly release: ReleaseId;
			readonly waiting?: ReleaseId;
			readonly hardReload?: boolean;
	  }
	/** Playwright's `serviceWorkers: "block"`. */
	| { readonly kind: "blocked" }
	| { readonly kind: "rejects"; readonly error: Error }
	| { readonly kind: "scope"; readonly scope: string };

/** One browser profile's service workers for the recipe scope. */
function createDevice(registering: Registering) {
	const containerEvents = new EventTarget();
	const registrationEvents = new EventTarget();
	const slots: {
		installing: FakeWorker | null;
		waiting: FakeWorker | null;
		active: FakeWorker | null;
		controller: FakeWorker | null;
	} = { installing: null, waiting: null, active: null, controller: null };
	const server: { deployment: Deployment } = {
		deployment: { kind: "unchanged" },
	};
	const registerCalls: [string, RegistrationOptions][] = [];
	let registered = false;

	/**
	 * Activates `worker`, which claims every page in scope, updating the
	 * registration before each state change as the Service Workers spec orders.
	 */
	function activate(worker: FakeWorker) {
		if (slots.waiting === worker) slots.waiting = null;
		slots.active = worker;
		worker.become("activating");
		slots.controller = worker;
		containerEvents.dispatchEvent(new Event("controllerchange"));
		worker.become("activated");
	}
	const recipeWorker = (id: ReleaseId, scriptURL = SCRIPT) =>
		new FakeWorker(id, activate, scriptURL);

	/**
	 * Downloads `next` on a later turn: it installs and waits, or on a first
	 * visit activates; a broken script turns redundant instead.
	 */
	function install(next: FakeWorker, fails = false) {
		slots.installing = next;
		registrationEvents.dispatchEvent(new Event("updatefound"));
		void settle().then(() => {
			slots.installing = null;
			if (fails) {
				next.become("redundant");
				return;
			}
			slots.waiting = next;
			next.become("installed");
			if (slots.active === null) activate(next);
		});
	}

	const registration: RecipeRegistration = {
		get scope() {
			return registering.kind === "scope" ? registering.scope : SCOPE;
		},
		get installing() {
			return slots.installing;
		},
		get waiting() {
			return slots.waiting;
		},
		get active() {
			return slots.active;
		},
		update() {
			const { deployment } = server;
			switch (deployment.kind) {
				case "unchanged":
					return Promise.resolve();
				case "release":
					install(recipeWorker(deployment.release));
					return Promise.resolve();
				case "broken":
					install(recipeWorker(release("e")), true);
					return Promise.resolve();
				case "missing":
					return Promise.reject(
						new TypeError(
							"A bad HTTP response code (404) was received when fetching the script.",
						),
					);
				case "unanswered":
					return new Promise(() => undefined);
				default:
					throw new TypeError(
						`Unknown deployment: ${JSON.stringify(deployment satisfies never)}`,
					);
			}
		},
		addEventListener: (type, listener) =>
			registrationEvents.addEventListener(type, listener),
		removeEventListener: (type, listener) =>
			registrationEvents.removeEventListener(type, listener),
	};

	if (registering.kind === "returning") {
		const current = recipeWorker(registering.release);
		current.state = "activated";
		slots.active = current;
		slots.controller = registering.hardReload === true ? null : current;
		registered = true;
		if (registering.waiting !== undefined) {
			const waiting = recipeWorker(registering.waiting);
			waiting.state = "installed";
			slots.waiting = waiting;
		}
	}

	const container: RecipeWorkerContainer = {
		get controller() {
			return slots.controller;
		},
		register(scriptURL, options) {
			registerCalls.push([scriptURL, options]);
			switch (registering.kind) {
				case "blocked":
					return Promise.resolve(undefined);
				case "rejects":
					return Promise.reject(registering.error);
				case "first-visit":
					install(recipeWorker(registering.release));
					break;
				case "first-visit-fails":
					install(recipeWorker(RELEASE_A), true);
					break;
				case "returning":
				case "scope":
					break;
				default:
					throw new TypeError(
						`Unknown registration: ${JSON.stringify(registering satisfies never)}`,
					);
			}
			registered = true;
			return Promise.resolve(registration);
		},
		getRegistration: (scope) =>
			Promise.resolve(
				registered && scope === "/recipes/" ? registration : undefined,
			),
		addEventListener: (type, listener) =>
			containerEvents.addEventListener(type, listener),
		removeEventListener: (type, listener) =>
			containerEvents.removeEventListener(type, listener),
	};

	return {
		container,
		server,
		registerCalls,
		get controller() {
			return slots.controller;
		},
		get waiting() {
			return slots.waiting;
		},
		/** Another tab's Update and reload activates `id`, which takes control here too. */
		activateElsewhere(id: ReleaseId, scriptURL = SCRIPT) {
			activate(recipeWorker(id, scriptURL));
		},
		/** Another tab's Update and reload activates the waiting worker. */
		activateWaitingElsewhere() {
			const { waiting } = slots;
			if (waiting === null) throw new Error("No worker is waiting");
			activate(waiting);
		},
	};
}

interface AppOptions {
	readonly registering?: Registering;
	readonly loaded?: ReleaseId;
	readonly session?: KeyValueStore;
	readonly online?: boolean;
	readonly prerendering?: boolean;
	readonly confirmAnswer?: boolean;
	/** Markup elsewhere on the recipe page, such as checked cooking ingredients. */
	readonly page?: string;
	/** Whether the browser has no service workers at all. */
	readonly unsupported?: boolean;
	/** A reporter that breaks its promise never to reject. */
	readonly reporterRejects?: Error;
}

function mountApp({
	registering = { kind: "returning", release: RELEASE_A },
	loaded = RELEASE_A,
	session = memoryStore(),
	online = true,
	prerendering = false,
	confirmAnswer = true,
	page = "",
	unsupported = false,
	reporterRejects,
}: AppOptions = {}) {
	const dom = new JSDOM(`<body>${page}${STATUS_MARKUP}</body>`);
	onTestFinished(() => dom.window.close());
	const { window } = dom;
	const { document } = window;
	const element = (selector: string) => {
		const found = document.querySelector(selector);
		if (!(found instanceof window.HTMLElement))
			throw new Error(`Missing ${selector}`);
		return found;
	};
	const button = (selector: string) => {
		const found = element(selector);
		if (!(found instanceof window.HTMLButtonElement))
			throw new Error(`${selector} is not a button`);
		return found;
	};
	const elements = {
		container: element(".recipe-pwa"),
		status: element("#recipe-offline-status"),
		action: element("#recipe-update-action"),
		reopen: element("#recipe-update-reopen"),
		update: button("#recipe-update-button"),
		later: button("#recipe-update-later"),
		show: button("#recipe-update-show"),
	};

	const device = createDevice(registering);
	const time = createFakeTime();
	const { log, lines: logged } = recordingLog();
	const reports: [ErrorCategory, ...unknown[]][] = [];
	const faults: unknown[] = [];
	const prompts: string[] = [];
	const network = { online };
	const pageListeners = new Set<(signal: PageSignal) => void>();
	const activation: { prerendering: boolean } & EventTarget = Object.assign(
		new EventTarget(),
		{ prerendering },
	);
	/** Holds Update and reload's activation, as browsing in another tab would. */
	const lock: { held: boolean; readonly waiters: (() => void)[] } = {
		held: false,
		waiters: [],
	};
	let reloads = 0;

	const stop = mountRecipePwa(elements, loaded, {
		clock: time,
		timers: time,
		random: () => 0.5,
		log,
		reportFault: (error) => {
			faults.push(error);
		},
		page: {
			connected: () => network.online,
			online: () => network.online,
			subscribe(listener, signal) {
				pageListeners.add(listener);
				signal.addEventListener("abort", () => pageListeners.delete(listener));
			},
		},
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
		workers: unsupported ? null : device.container,
		channel: () => new MessageChannel(),
		exclusively: async (operation) => {
			if (lock.held)
				await new Promise<void>((resolve) => {
					lock.waiters.push(resolve);
				});
			return operation();
		},
		report: (category, ...cause) => {
			reports.push([category, ...cause]);
			return reporterRejects === undefined
				? Promise.resolve()
				: Promise.reject(reporterRejects);
		},
		activation,
	});
	onTestFinished(stop);

	// Each replacement of the live status text is an announcement.
	const announcements: string[] = [];
	new window.MutationObserver(() => {
		announcements.push(elements.status.textContent);
	}).observe(elements.status, { childList: true });

	const shown = (target: HTMLElement) =>
		!elements.container.hidden && target.closest("[hidden]") === null;
	return {
		document,
		elements,
		device,
		time,
		logged,
		reports,
		faults,
		prompts,
		activation,
		announcements,
		stop,
		get reloads() {
			return reloads;
		},
		/** The status text, once every message in flight has been delivered. */
		async status() {
			await settled();
			return elements.status.textContent;
		},
		/** Whether the aside is visible at all. */
		visible: () => !elements.container.hidden,
		/** Whether Update and reload and Later are on screen. */
		actionsShown: () => shown(elements.action),
		reopenShown: () => shown(elements.reopen),
		focused: () => document.activeElement,
		/** The browser reports connectivity `online` and fires online/offline. */
		connect(isOnline: boolean) {
			network.online = isOnline;
			for (const listener of pageListeners) listener({ type: "resume" });
		},
		holdLock() {
			lock.held = true;
		},
		releaseLock() {
			lock.held = false;
			for (const waiter of lock.waiters.splice(0)) waiter();
		},
		/** Runs the scheduled update check five minutes after the startup one. */
		async checkForUpdate() {
			await time.advance(5 * MINUTE);
			await settled();
		},
	};

	/**
	 * Lets the browser finish what is in flight. A worker changes state on a
	 * later turn of the event loop, and its handshake reply crosses a real
	 * MessageChannel, which delivers on the turn after; no scenario here chains
	 * more than those two. Time itself only moves through `time.advance`.
	 */
	async function settled() {
		for (let turn = 0; turn < 3; turn += 1) {
			// biome-ignore lint/performance/noAwaitInLoops: each turn delivers the replies the last one sent.
			await settle();
		}
	}
}

/**
 * What this tab shows on its next page load, on the same `session`, when the
 * reload still receives `loaded`'s shell: the worker that served this page
 * kept control, with `waiting` still behind it.
 */
async function reloadKeepingShell(
	session: KeyValueStore,
	loaded: ReleaseId,
	waiting: ReleaseId,
) {
	const next = mountApp({
		session,
		loaded,
		registering: { kind: "returning", release: loaded, waiting },
	});
	return {
		status: await next.status(),
		target: next.elements.status.getAttribute("data-target"),
		actionsShown: next.actionsShown(),
		reloads: next.reloads,
	};
}

/** The RECIPE_CLIENT_READY messages `worker` received. */
const readyMessages = (worker: FakeWorker | null) =>
	(worker?.received ?? []).flatMap((message) =>
		message.type === "RECIPE_CLIENT_READY" ? [message] : [],
	);

describe("recipe app registration (docs/recipes.md: production pages register the worker)", () => {
	it("registers the worker for /recipes/ without HTTP caching of its script, and a first install never reloads", async () => {
		const app = mountApp({
			registering: { kind: "first-visit", release: RELEASE_A },
		});
		assert.equal(await app.status(), SAVED);
		assert.deepEqual(app.device.registerCalls, [
			[
				"/recipes/service-worker.js",
				{ scope: "/recipes/", updateViaCache: "none" },
			],
		]);
		// All is well online, so the aside stays out of the way.
		assert.equal(app.visible(), false);
		assert.equal(app.reloads, 0);
		assert.deepEqual(app.logged, []);
		assert.deepEqual(app.reports, []);
	});

	it("tells the controlling worker which release this document loaded, again after control changes", async () => {
		const app = mountApp();
		await app.status();
		const first = readyMessages(app.device.controller);
		assert.ok(first.length > 0);
		assert.deepEqual(
			new Set(first.map((message) => message.release)),
			new Set([RELEASE_A]),
		);
		app.device.activateElsewhere(RELEASE_B);
		await app.status();
		const second = readyMessages(app.device.controller);
		assert.ok(second.length > 0);
		assert.deepEqual(
			new Set(second.map((message) => message.release)),
			new Set([RELEASE_A]),
		);
	});

	it("keeps the install guidance and reports nothing when the browser blocks service workers", async () => {
		const app = mountApp({ registering: { kind: "blocked" } });
		assert.equal(await app.status(), INSTRUCTIONS);
		assert.equal(app.visible(), false);
		await app.time.advance(30 * MINUTE);
		assert.equal(app.time.pending, 0, "no update checks are scheduled");
		assert.deepEqual(app.logged, []);
		assert.deepEqual(app.reports, []);
		assert.deepEqual(app.announcements, []);
	});

	it("shows the guidance offline in a browser without service workers", async () => {
		const app = mountApp({ unsupported: true, online: false });
		assert.equal(await app.status(), INSTRUCTIONS);
		assert.equal(app.visible(), true);
		app.connect(true);
		assert.equal(app.visible(), false);
		assert.equal(app.time.pending, 0);
	});

	it("waits for a prerendered document to activate before registering", async () => {
		const app = mountApp({ prerendering: true });
		await app.status();
		assert.deepEqual(app.device.registerCalls, []);
		app.activation.prerendering = false;
		app.activation.dispatchEvent(new Event("prerenderingchange"));
		assert.equal(await app.status(), SAVED);
		assert.equal(app.device.registerCalls.length, 1);
		app.activation.dispatchEvent(new Event("prerenderingchange"));
		await app.status();
		assert.equal(app.device.registerCalls.length, 1, "registers only once");
	});

	it("reports a failed first download without claiming offline readiness", async () => {
		const app = mountApp({ registering: { kind: "first-visit-fails" } });
		assert.equal(await app.status(), NOT_SAVED);
		assert.equal(app.visible(), true);
		assert.deepEqual(app.reports, [["recipe-update-download"]]);
		assert.deepEqual(app.logged, [
			["error", "Recipe offline download failed:", SCRIPT],
		]);
	});

	it("reports a rejected registration with the browser's error as its cause", async () => {
		const error = new TypeError(
			"A bad HTTP response code (404) was received when fetching the script.",
		);
		const app = mountApp({ registering: { kind: "rejects", error } });
		assert.equal(await app.status(), NOT_SAVED);
		assert.deepEqual(app.reports, [["recipe-update-registration", error]]);
	});

	it("refuses a registration outside /recipes/ as a scope defect", async () => {
		const app = mountApp({
			registering: { kind: "scope", scope: `${ORIGIN}/` },
		});
		assert.equal(await app.status(), NOT_SAVED);
		const [report] = app.reports;
		assert.ok(report);
		const [category, cause] = report;
		assert.equal(category, "recipe-update-registration");
		assert.deepEqual(
			classifyRegistrationFailure(cause, {
				online: true,
				userAgent: "Mozilla/5.0",
			}),
			{ report: true, name: "Error", code: "scope" },
		);
	});
});

describe("recipe app offline status", () => {
	it("points to saved recipes while offline and steps aside once reconnected", async () => {
		const app = mountApp({ online: false });
		assert.equal(await app.status(), OFFLINE);
		assert.equal(app.visible(), true);
		app.connect(true);
		assert.equal(await app.status(), SAVED);
		assert.equal(app.visible(), false);
		app.connect(false);
		assert.equal(await app.status(), OFFLINE);
		assert.equal(app.visible(), true);
	});
});

describe("recipe app updates (docs/recipes.md: Update and reload activates that verified release)", () => {
	it("offers a downloaded update; Later collapses it and Show update reopens it, moving focus", async () => {
		const app = mountApp();
		assert.equal(await app.status(), SAVED);
		app.device.server.deployment = { kind: "release", release: RELEASE_B };
		await app.checkForUpdate();
		assert.equal(await app.status(), READY);
		assert.equal(app.elements.status.getAttribute("data-target"), RELEASE_B);
		assert.equal(app.actionsShown(), true);
		assert.equal(app.reopenShown(), false);

		app.elements.later.click();
		assert.equal(app.actionsShown(), false);
		assert.equal(app.reopenShown(), true);
		assert.equal(app.focused(), app.elements.show);
		assert.equal(await app.status(), READY, "the status stays");

		app.elements.show.click();
		assert.equal(app.actionsShown(), true);
		assert.equal(app.reopenShown(), false);
		assert.equal(app.focused(), app.elements.update);
		assert.equal(app.reloads, 0, "no check reloads the page on its own");
	});

	it("dismissal belongs to its release: a newer one announces again", async () => {
		const app = mountApp({
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		app.elements.later.click();
		app.device.server.deployment = { kind: "release", release: RELEASE_C };
		await app.checkForUpdate();
		assert.equal(app.elements.status.getAttribute("data-target"), RELEASE_C);
		assert.equal(app.actionsShown(), true);
	});

	it("Update and reload activates the verified release and reloads only this tab into it", async () => {
		const tab = memoryStore();
		const app = mountApp({
			session: tab,
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		const waiting = app.device.waiting;
		assert.ok(waiting);

		app.holdLock();
		app.elements.update.click();
		assert.equal(await app.status(), APPLYING);
		assert.equal(app.elements.update.disabled, true);
		assert.equal(app.elements.later.disabled, true);
		app.elements.update.click();
		app.releaseLock();
		await app.status();

		assert.deepEqual(
			waiting.received.filter(
				(message) => message.type === "ACTIVATE_RECIPE_UPDATE",
			),
			[{ type: "ACTIVATE_RECIPE_UPDATE", release: RELEASE_B }],
		);
		assert.equal(app.device.controller, waiting);
		assert.equal(app.reloads, 1);
		assert.deepEqual(app.reports, []);
		assert.deepEqual(app.faults, []);

		// The page the reload loads, now on the updated release, steps aside.
		const updated = mountApp({
			session: tab,
			loaded: RELEASE_B,
			registering: { kind: "returning", release: RELEASE_B },
		});
		assert.equal(await updated.status(), SAVED);
		assert.equal(updated.visible(), false);
	});

	it("asks before discarding checked cooking ingredients, and cancelling keeps the tab and focus", async () => {
		const app = mountApp({
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
			page: '<ul><li class="trn-ingredient checked">2 eggs</li></ul>',
			confirmAnswer: false,
		});
		assert.equal(await app.status(), READY);
		app.elements.update.click();
		assert.equal(await app.status(), READY);
		assert.equal(app.prompts.length, 1);
		assert.equal(app.focused(), app.elements.update);
		assert.equal(app.reloads, 0);
		assert.equal(app.device.controller?.state, "activated");
		assert.notEqual(app.device.waiting, null, "the update still waits");
	});

	it("requires a fresh choice when the waiting worker now serves a different release", async () => {
		const tab = memoryStore();
		const app = mountApp({
			session: tab,
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		const waiting = app.device.waiting;
		assert.ok(waiting);
		waiting.serves(RELEASE_C);

		app.elements.update.click();
		assert.equal(await app.status(), TARGET_CHANGED);
		assert.equal(app.elements.status.getAttribute("data-target"), RELEASE_C);
		assert.equal(app.actionsShown(), true);
		assert.equal(app.reloads, 0);
		assert.equal(app.device.waiting, waiting, "nothing was activated");

		app.elements.update.click();
		await app.status();
		assert.equal(app.reloads, 1);
		// The reload was for the second choice, C.
		const stale = await reloadKeepingShell(tab, RELEASE_A, RELEASE_C);
		assert.equal(stale.status, STALE_SHELL);
		assert.equal(stale.target, RELEASE_C);
	});

	it("returns to the saved status without a retry when the offer is gone by the time Update and reload verifies it", async () => {
		const app = mountApp({
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
				hardReload: true,
			},
		});
		assert.equal(await app.status(), READY);
		const waiting = app.device.waiting;
		assert.ok(waiting);
		// The deploy rolled back: the waiting worker now serves this tab's own
		// release, and nothing controls the page to replace.
		waiting.serves(RELEASE_A);

		app.elements.update.click();
		assert.equal(await app.status(), SAVED);
		assert.equal(app.visible(), false);
		assert.equal(app.actionsShown(), false);
		assert.equal(app.reopenShown(), false);
		assert.ok(!app.announcements.includes(TARGET_CHANGED));
		assert.equal(app.elements.status.getAttribute("data-target"), "");
		assert.equal(app.reloads, 0);
		assert.deepEqual(
			waiting.received.filter(
				(message) => message.type === "ACTIVATE_RECIPE_UPDATE",
			),
			[],
		);
		assert.deepEqual(app.reports, []);
	});

	it("returns to the saved status when another tab rolls back to this tab's release while Update and reload waits its turn", async () => {
		const app = mountApp();
		assert.equal(await app.status(), SAVED);
		app.device.activateElsewhere(RELEASE_B);
		assert.equal(await app.status(), OTHER_TAB);

		app.holdLock();
		app.elements.update.click();
		assert.equal(await app.status(), APPLYING);
		app.device.activateElsewhere(RELEASE_A);
		app.releaseLock();

		assert.equal(await app.status(), SAVED);
		assert.equal(app.visible(), false);
		assert.equal(app.actionsShown(), false);
		assert.ok(!app.announcements.includes(TARGET_CHANGED));
		assert.equal(app.reloads, 0);
		assert.deepEqual(app.reports, []);
	});

	it("reloads without a second choice when another tab activated the offered release first", async () => {
		const tab = memoryStore();
		const app = mountApp({
			session: tab,
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);

		app.holdLock();
		app.elements.update.click();
		app.device.activateWaitingElsewhere();
		app.releaseLock();
		await app.status();

		assert.equal(app.reloads, 1);
		assert.deepEqual(app.reports, []);
		const stale = await reloadKeepingShell(tab, RELEASE_A, RELEASE_B);
		assert.equal(stale.target, RELEASE_B, "the reload was for B");
	});

	it("still offers a waiting worker for this tab's own release while an older worker controls the page", async () => {
		const app = mountApp({
			registering: {
				kind: "returning",
				release: RELEASE_C,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		const waiting = app.device.waiting;
		assert.ok(waiting);
		// The waiting worker now serves the release this tab loaded; activating
		// it still replaces the older controller.
		waiting.serves(RELEASE_A);

		app.elements.update.click();
		assert.equal(await app.status(), TARGET_CHANGED);
		assert.equal(app.elements.status.getAttribute("data-target"), RELEASE_A);
		assert.equal(app.actionsShown(), true);
		assert.equal(app.reloads, 0);
		assert.equal(app.device.waiting, waiting, "nothing was activated");

		app.elements.update.click();
		await app.status();
		assert.equal(app.device.controller, waiting);
		assert.equal(app.reloads, 1);
	});

	it("fails an activation that never takes control after 15 seconds and offers a retry", async () => {
		const app = mountApp({
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		const waiting = app.device.waiting;
		assert.ok(waiting);
		waiting.honorsActivation(false);

		app.elements.update.click();
		await app.time.advance(14_999);
		assert.equal(await app.status(), APPLYING);
		await app.time.advance(1);
		assert.equal(await app.status(), APPLY_FAILED);
		assert.equal(app.actionsShown(), true);
		assert.equal(app.elements.update.disabled, false);
		assert.equal(app.reloads, 0);
		assert.deepEqual(app.reports, [["recipe-update-activation"]]);

		waiting.honorsActivation(true);
		app.elements.update.click();
		await app.status();
		assert.equal(app.reloads, 1, "the retry succeeds");
	});

	it("announces a release another tab activated", async () => {
		const tab = memoryStore();
		const app = mountApp({ session: tab });
		assert.equal(await app.status(), SAVED);
		app.device.activateElsewhere(RELEASE_B);
		assert.equal(await app.status(), OTHER_TAB);
		assert.equal(app.elements.status.getAttribute("data-target"), RELEASE_B);
		assert.equal(app.actionsShown(), true);

		app.elements.update.click();
		await app.status();
		assert.equal(app.reloads, 1, "reloading needs no activation");
		const stale = await reloadKeepingShell(tab, RELEASE_A, RELEASE_B);
		assert.equal(stale.target, RELEASE_B, "the reload was for B");
	});

	it("leaves a manual retry notice, not a reload loop, when a reload still receives the old shell", async () => {
		const tab = memoryStore();
		const app = mountApp({
			session: tab,
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		app.elements.update.click();
		await app.status();
		assert.equal(app.reloads, 1);

		const stale = await reloadKeepingShell(tab, RELEASE_A, RELEASE_B);
		assert.deepEqual(stale, {
			status: STALE_SHELL,
			target: RELEASE_B,
			actionsShown: true,
			reloads: 0,
		});
		// The notice stays on every load of the old shell until a reload succeeds.
		const again = await reloadKeepingShell(tab, RELEASE_A, RELEASE_B);
		assert.equal(again.status, STALE_SHELL);

		const updated = mountApp({
			session: tab,
			loaded: RELEASE_B,
			registering: { kind: "returning", release: RELEASE_B },
		});
		assert.equal(await updated.status(), SAVED);
		assert.equal(updated.visible(), false);
	});

	it("drops a retry notice once the workers offer no update", async () => {
		const tab = memoryStore();
		const app = mountApp({
			session: tab,
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await app.status(), READY);
		app.elements.update.click();
		await app.status();
		assert.equal(app.reloads, 1);

		// The deploy rolled back before the reload: the old shell is current again.
		const rolledBack = mountApp({ session: tab });
		assert.equal(await rolledBack.status(), SAVED);
		assert.equal(rolledBack.visible(), false);
	});
});

describe("recipe app update failures", () => {
	it("reports a failed update check, then a failed update download, keeping saved recipes", async () => {
		const app = mountApp();
		assert.equal(await app.status(), SAVED);

		// A maintenance deploy serves no worker script.
		app.device.server.deployment = { kind: "missing" };
		await app.checkForUpdate();
		assert.equal(await app.status(), CHECK_FAILED);
		assert.equal(app.visible(), true);
		assert.deepEqual(app.reports, [["recipe-update-check"]]);

		app.device.server.deployment = { kind: "broken" };
		// The failed check backs off to two minutes.
		await app.time.advance(2 * MINUTE);
		assert.equal(await app.status(), DOWNLOAD_FAILED);
		assert.deepEqual(app.reports.at(-1), ["recipe-update-download"]);
		// The built PWA suite reads this console diagnostic.
		assert.deepEqual(app.logged.at(-1), [
			"error",
			"Recipe update download failed:",
			SCRIPT,
		]);

		app.connect(false);
		assert.equal(await app.status(), `You are offline. ${DOWNLOAD_FAILED}`);
	});

	it("fails an update check the server never answers after eight seconds", async () => {
		const app = mountApp();
		assert.equal(await app.status(), SAVED);
		app.device.server.deployment = { kind: "unanswered" };
		await app.checkForUpdate();
		await app.time.advance(7_999);
		assert.equal(await app.status(), SAVED);
		await app.time.advance(1);
		assert.equal(await app.status(), CHECK_FAILED);
		assert.deepEqual(app.reports, [["recipe-update-check"]]);
	});

	it("fails the release check when a worker is silent for five seconds or names no full release", async () => {
		const silent = mountApp();
		assert.equal(await silent.status(), SAVED);
		const controller = silent.device.controller;
		assert.ok(controller);
		controller.answers("silence");
		silent.device.server.deployment = { kind: "unchanged" };
		await silent.checkForUpdate();
		await silent.time.advance(4_999);
		assert.equal(await silent.status(), SAVED);
		await silent.time.advance(1);
		assert.equal(await silent.status(), CHECK_FAILED);
		assert.deepEqual(silent.reports, [["recipe-update-version"]]);

		const nonsense = mountApp({
			registering: {
				kind: "returning",
				release: RELEASE_A,
				waiting: RELEASE_B,
			},
		});
		assert.equal(await nonsense.status(), READY);
		const waiting = nonsense.device.waiting;
		assert.ok(waiting);
		waiting.answers("nonsense");
		await nonsense.checkForUpdate();
		assert.equal(await nonsense.status(), VERIFY_FAILED);
		assert.equal(nonsense.actionsShown(), true, "the confirmed target stays");
		assert.deepEqual(nonsense.reports, [["recipe-update-version"]]);
	});

	it("logs a reporter that rejects instead of leaving the rejection unhandled", async () => {
		const unreachable = new Error("Monitoring is unreachable");
		const app = mountApp({ reporterRejects: unreachable });
		assert.equal(await app.status(), SAVED);
		app.device.server.deployment = { kind: "missing" };
		await app.checkForUpdate();
		assert.equal(await app.status(), CHECK_FAILED);
		assert.deepEqual(app.reports, [["recipe-update-check"]]);
		assert.deepEqual(app.logged.at(-1), [
			"error",
			"Recipe failure report failed:",
			unreachable,
		]);
		assert.deepEqual(app.faults, []);
	});

	it("refuses to verify a worker that is not the recipe worker script", async () => {
		const app = mountApp();
		assert.equal(await app.status(), SAVED);
		app.device.activateElsewhere(RELEASE_B, `${ORIGIN}/sw.js`);
		assert.equal(await app.status(), CHECK_FAILED);
		assert.deepEqual(app.reports, [["recipe-update-version"]]);
	});
});

describe("recipe app lifecycle", () => {
	it("stops checking and listening once unmounted", async () => {
		const app = mountApp();
		assert.equal(await app.status(), SAVED);
		app.stop();
		assert.equal(app.time.pending, 0);
		app.device.server.deployment = { kind: "release", release: RELEASE_B };
		app.device.activateElsewhere(RELEASE_B);
		app.connect(false);
		app.elements.later.click();
		assert.equal(await app.status(), SAVED);
		assert.deepEqual(readyMessages(app.device.controller), []);
	});
});

describe("recipe app status view", () => {
	const base = (changes: Partial<RecipePwaState>): RecipePwaState => ({
		...initialRecipePwa(RELEASE_A, null, true),
		...changes,
	});
	it("chooses one message for every state the status can be in, and shows the aside unless all is well online", () => {
		const cases: [string, RecipePwaState, string, boolean][] = [
			["before any worker", base({}), INSTRUCTIONS, false],
			[
				"offline before any worker",
				base({ online: false }),
				INSTRUCTIONS,
				true,
			],
			["first download failed", base({ failed: true }), NOT_SAVED, true],
			["saved", base({ active: true }), SAVED, false],
			["saved offline", base({ active: true, online: false }), OFFLINE, true],
			[
				"update download failed",
				base({ active: true, failed: true }),
				DOWNLOAD_FAILED,
				true,
			],
			[
				"update check failed offline",
				base({ active: true, checkFailed: true, online: false }),
				`You are offline. ${CHECK_FAILED}`,
				true,
			],
			[
				"waiting update",
				base({ active: true, available: RELEASE_B, waiting: true }),
				READY,
				true,
			],
			[
				"another tab's update",
				base({ active: true, available: RELEASE_B }),
				OTHER_TAB,
				true,
			],
			[
				"unverified update",
				base({
					active: true,
					available: RELEASE_B,
					waiting: true,
					checkFailed: true,
				}),
				VERIFY_FAILED,
				true,
			],
			[
				"applying",
				base({
					active: true,
					available: RELEASE_B,
					waiting: true,
					applying: true,
				}),
				APPLYING,
				true,
			],
			[
				"stale shell",
				base({ available: RELEASE_B, problem: "stale-shell" }),
				STALE_SHELL,
				true,
			],
			[
				"target changed",
				base({ available: RELEASE_C, problem: "target-changed" }),
				TARGET_CHANGED,
				true,
			],
			[
				"apply failed",
				base({ available: RELEASE_B, problem: "apply-failed" }),
				APPLY_FAILED,
				true,
			],
		];
		for (const [label, state, message, shown] of cases) {
			const view = recipePwaView(state, INSTRUCTIONS);
			assert.equal(view.message, message, label);
			assert.equal(view.hidden, !shown, `${label}: visibility`);
		}
	});
});
