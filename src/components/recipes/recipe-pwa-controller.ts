// The recipe app controller, the page entry RecipePwa.astro loads: registers
// the recipe service worker, verifies each worker's release over a bounded
// handshake, activates an offered update on request, and renders the pure
// status in recipe-pwa-status.ts. Preview builds omit the status, so no
// cache-first worker registers there; development registers none and renders
// no release to verify against.

import { fieldsOf } from "../../lib/guards.js";
import { isReleaseId, type ReleaseId } from "../../lib/release-id.js";
import { reportError } from "../../lib/report-error.js";
import type { ReportError } from "../../lib/report-error-client.js";
import {
	confirmUpdateReload,
	reloadForUpdate,
	staleUpdateAttempt,
	subscribePage,
	watchConnectedUpdates,
} from "../../lib/website-update.js";
import { PWA_WORKER_PATH, RECIPES_PATH } from "./constants.js";
import { withRecipeActivation } from "./recipe-browse-coordination.js";
import {
	activationChanged,
	beginApply,
	checkFailed,
	connectivityChanged,
	decideApply,
	dismiss,
	downloadFailed,
	downloadStarted,
	endApply,
	type FoundUpdate,
	failApply,
	initialRecipePwa,
	offeredUpdate,
	type RecipePwaState,
	recipePwaView,
	reopen,
	updateObserved,
} from "./recipe-pwa-status.js";

/**
 * The messages a recipe page posts the recipe worker about its lifecycle.
 * `RECIPE_VERSION` asks which release the worker serves, and it answers on the
 * transferred port. `ACTIVATE_RECIPE_UPDATE` asks a waiting worker to activate
 * now if it serves `release`. `RECIPE_CLIENT_READY` says this document
 * finished loading `release`'s shell.
 */
type LifecycleMessage =
	| { readonly type: "RECIPE_VERSION" }
	| { readonly type: "ACTIVATE_RECIPE_UPDATE"; readonly release: ReleaseId }
	| { readonly type: "RECIPE_CLIENT_READY"; readonly release: ReleaseId };

/** The status aside's elements, as RecipePwa.astro renders them. */
interface RecipePwaElements {
	readonly container: HTMLElement;
	/** The live status; its rendered text is the install guidance. */
	readonly status: HTMLElement;
	readonly action: HTMLElement;
	readonly reopen: HTMLElement;
	readonly update: HTMLButtonElement;
	readonly later: HTMLButtonElement;
	readonly show: HTMLButtonElement;
}

const HANDSHAKE_MS = 5_000;
const ACTIVATION_MS = 15_000;
const UPDATE_CHECK_MS = 8_000;

function post(
	worker: ServiceWorker,
	message: LifecycleMessage,
	transfer: Transferable[] = [],
): void {
	worker.postMessage(message, transfer);
}

/** `promise`, unless `ms` pass first: then a rejection with `timedOut`. */
function within<Value>(
	ms: number,
	promise: Promise<Value>,
	timedOut: string,
): Promise<Value> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(timedOut)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/**
 * Starts the recipe app's status for a page that loaded `loaded`. It registers
 * the worker once the document is no longer prerendering. Browsers without
 * service workers, or pages outside a secure context, have no
 * `navigator.serviceWorker` and keep the install guidance.
 */
function mountRecipePwa(elements: RecipePwaElements, loaded: ReleaseId): void {
	const { status, update, later, show } = elements;
	const workers = "serviceWorker" in navigator ? navigator.serviceWorker : null;
	const instructions = status.textContent;
	const scope = new URL(RECIPES_PATH, location.origin).href;
	const script = new URL(PWA_WORKER_PATH, location.origin).href;
	let state: RecipePwaState = initialRecipePwa(
		loaded,
		staleUpdateAttempt("recipes", loaded),
		navigator.onLine,
	);
	let registration: ServiceWorkerRegistration | null = null;
	let downloading: ServiceWorker | null = null;
	// Each refresh takes the next number; one that settles after a newer one
	// started changes nothing.
	let refreshes = 0;

	function render() {
		const view = recipePwaView(state, instructions);
		// The markup spells "no release" as an empty attribute.
		const target = view.target ?? "";
		if (
			status.textContent !== view.message ||
			status.getAttribute("data-target") !== target
		) {
			status.textContent = view.message;
			status.setAttribute("data-target", target);
		}
		elements.action.hidden = view.actionHidden;
		elements.reopen.hidden = view.reopenHidden;
		update.disabled = view.busy;
		later.disabled = view.busy;
		elements.container.hidden = view.hidden;
	}

	/**
	 * Sends a failure to monitoring. The reporter promises never to reject; one
	 * that does anyway is logged here rather than left unhandled.
	 */
	function report(...failure: Parameters<ReportError>) {
		reportError(...failure).catch((error: unknown) => {
			console.error("Recipe failure report failed:", error);
		});
	}

	const activated = (current: ServiceWorkerRegistration) =>
		current.active?.state === "activated";

	/** The release `worker` serves, as the recipe worker at `script` answers. */
	function askRelease(worker: ServiceWorker): Promise<ReleaseId> {
		return new Promise((resolve, reject) => {
			if (worker.scriptURL !== script) {
				reject(new Error("Unexpected recipe worker"));
				return;
			}
			const channel = new MessageChannel();
			const finish = (settle: () => void) => {
				clearTimeout(timer);
				channel.port1.close();
				channel.port2.close();
				settle();
			};
			const timer = setTimeout(
				() =>
					finish(() => reject(new Error("Recipe version handshake timed out"))),
				HANDSHAKE_MS,
			);
			channel.port1.onmessage = (event: MessageEvent<unknown>) => {
				const { release } = fieldsOf(event.data);
				finish(
					isReleaseId(release)
						? () => resolve(release)
						: () => reject(new Error("Invalid recipe worker identity")),
				);
			};
			try {
				post(worker, { type: "RECIPE_VERSION" }, [channel.port2]);
			} catch (error) {
				finish(() => reject(error));
			}
		});
	}

	// Readiness belongs to the loaded document, including an offline reload, so
	// the controlling worker can release this client's previous snapshot.
	function announceReady() {
		const controller = workers?.controller;
		if (controller)
			post(controller, { type: "RECIPE_CLIENT_READY", release: loaded });
	}

	function failCheck(
		category: "recipe-update-version" | "recipe-update-check",
		error: unknown,
	) {
		state = checkFailed(state);
		report(category);
		console.error("Recipe update check failed:", error);
		render();
	}

	/**
	 * Verifies the waiting worker, or else the controller, and records the
	 * update it offers. Resolves whether the check completed; a check a newer
	 * one or an Update and reload request superseded counts as completed.
	 */
	async function refresh(
		container: ServiceWorkerContainer,
		current: ServiceWorkerRegistration,
	): Promise<boolean> {
		refreshes += 1;
		const sequence = refreshes;
		const { waiting } = current;
		const { controller } = container;
		const superseded = () => sequence !== refreshes || state.applying;
		let found: FoundUpdate | null = null;
		try {
			if (waiting !== null) {
				const release = await askRelease(waiting);
				if (waiting !== current.waiting) return true;
				found = offeredUpdate(
					loaded,
					{ release, waiting: true },
					controller !== null,
				);
			} else if (controller !== null) {
				// A legacy worker without the handshake stays usable but cannot
				// name an update; a failure here keeps any confirmed target.
				const release = await askRelease(controller);
				if (controller !== container.controller) return true;
				found = offeredUpdate(loaded, { release, waiting: false }, true);
			}
		} catch (error) {
			if (
				superseded() ||
				waiting !== current.waiting ||
				(waiting === null && controller !== container.controller)
			)
				return true;
			failCheck("recipe-update-version", error);
			return false;
		}
		if (superseded()) return true;
		state = updateObserved(state, found, activated(current));
		announceReady();
		render();
		return true;
	}

	const refreshInBackground = (
		container: ServiceWorkerContainer,
		current: ServiceWorkerRegistration,
	) => {
		refresh(container, current).catch((error: unknown) =>
			failCheck("recipe-update-version", error),
		);
	};

	function observeDownload(
		container: ServiceWorkerContainer,
		current: ServiceWorkerRegistration,
	) {
		const worker = current.installing;
		if (worker === null || worker === downloading) return;
		downloading = worker;
		state = downloadStarted(state);
		let installed = false;
		worker.addEventListener("statechange", () => {
			if (worker.state === "installed") installed = true;
			if (worker.state === "redundant" && !installed) {
				state = downloadFailed(state);
				report("recipe-update-download");
				console.error(
					activated(current)
						? "Recipe update download failed:"
						: "Recipe offline download failed:",
					worker.scriptURL,
				);
			}
			state = activationChanged(state, activated(current));
			render();
			refreshInBackground(container, current);
		});
	}

	/**
	 * Asks the waiting `worker` to activate, then resolves once it controls this
	 * page and still serves `release`; rejects when another worker takes
	 * control, the identity changes, or 15 seconds pass.
	 */
	function activate(
		container: ServiceWorkerContainer,
		worker: ServiceWorker,
		release: ReleaseId,
	): Promise<void> {
		return new Promise((resolve, reject) => {
			const initial = container.controller;
			let settled = false;
			let verifying = false;
			const listening = new AbortController();
			const finish = (settle: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				listening.abort();
				settle();
			};
			const fail = (error: unknown) => finish(() => reject(error));
			async function verify() {
				const { controller } = container;
				if (controller !== worker) {
					if (controller !== initial)
						fail(new Error("A different recipe worker took control"));
					return;
				}
				if (verifying || settled || worker.state !== "activated") return;
				verifying = true;
				if ((await askRelease(worker)) !== release)
					throw new Error("Recipe controller identity changed");
				finish(resolve);
			}
			const onChange = () => {
				verify().catch(fail);
			};
			const timer = setTimeout(
				() => fail(new Error("Recipe activation timed out")),
				ACTIVATION_MS,
			);
			container.addEventListener("controllerchange", onChange, {
				signal: listening.signal,
			});
			worker.addEventListener("statechange", onChange, {
				signal: listening.signal,
			});
			onChange();
			if (container.controller !== worker) {
				try {
					post(worker, { type: "ACTIVATE_RECIPE_UPDATE", release });
				} catch (error) {
					fail(error);
				}
			}
		});
	}

	/** Activates the offered release in the worker that serves it; resolves the release to reload into, or null to stay. */
	async function activateOffered(): Promise<ReleaseId | null> {
		if (workers === null)
			throw new Error("This browser has no service workers");
		const current = await workers.getRegistration(RECIPES_PATH);
		if (current?.scope !== scope)
			throw new Error("Recipe registration disappeared");
		const worker = current.waiting ?? workers.controller;
		if (worker === null) throw new Error("Unexpected recipe worker");
		const waiting = current.waiting === worker;
		const offer = offeredUpdate(
			loaded,
			{ release: await askRelease(worker), waiting },
			workers.controller !== null,
		);
		const decision = decideApply(state, offer);
		if (decision.kind === "stay") {
			state = decision.state;
			return null;
		}
		if (waiting) {
			if (worker.state !== "installed")
				throw new Error("Recipe update is not fully installed");
			await activate(workers, worker, decision.target);
		} else if (workers.controller !== worker || worker.state !== "activated")
			throw new Error("Recipe controller changed");
		return decision.target;
	}

	async function apply() {
		// A second click while one request runs, or a click on actions already
		// folded away, has nothing to start; this is not a failed state.
		if (state.applying || state.available === null) return;
		if (!confirmUpdateReload()) {
			update.focus();
			return;
		}
		state = beginApply(state);
		render();
		try {
			// Runs once every tab's recipe browsing has finished, holding new
			// browsing off until it settles.
			const target = await withRecipeActivation(activateOffered);
			if (target !== null) reloadForUpdate("recipes", loaded, target);
		} catch (error) {
			state = failApply(state);
			report("recipe-update-activation");
			console.error("Recipe update activation failed:", error);
		} finally {
			state = endApply(state);
			render();
		}
	}

	async function register(container: ServiceWorkerContainer) {
		// A browser that blocks service workers, as Playwright's
		// `serviceWorkers: "block"` does, resolves with no registration.
		const current: ServiceWorkerRegistration | undefined =
			await container.register(PWA_WORKER_PATH, {
				scope: RECIPES_PATH,
				updateViaCache: "none",
			});
		// Such a browser keeps the install guidance.
		if (current === undefined) return;
		// recipe-registration-report.ts classifies this message as a scope defect.
		if (current.scope !== scope) throw new Error("Unexpected recipe scope");
		registration = current;
		state = activationChanged(state, activated(current));
		announceReady();
		observeDownload(container, current);
		current.addEventListener("updatefound", () =>
			observeDownload(container, current),
		);
		render();
		// Discover already-downloaded workers even when this document starts offline.
		refreshInBackground(container, current);
		let startup = true;
		watchConnectedUpdates(async (signal) => {
			// register() already made the startup network check.
			if (startup) {
				startup = false;
				return true;
			}
			try {
				await within(
					UPDATE_CHECK_MS,
					current.update(),
					"Recipe update check timed out",
				);
				if (signal.aborted) return false;
				return await refresh(container, current);
			} catch (error) {
				if (!signal.aborted) failCheck("recipe-update-check", error);
				return false;
			}
		});
	}

	function start(container: ServiceWorkerContainer) {
		// The cause classifier loads only after register() rejects, so startup
		// does not carry it.
		register(container).catch((error: unknown) => {
			state = downloadFailed(state);
			report("recipe-update-registration", error);
			console.error("Recipe service worker registration failed:", error);
			render();
		});
	}

	later.addEventListener("click", () => {
		state = dismiss(state);
		render();
		show.focus();
	});
	show.addEventListener("click", () => {
		state = reopen(state);
		render();
		update.focus();
	});
	update.addEventListener("click", () => {
		apply().catch((error: unknown) => window.reportError(error));
	});
	subscribePage(() => {
		state = connectivityChanged(state, navigator.onLine);
		render();
	});
	if (workers !== null)
		workers.addEventListener("controllerchange", () => {
			announceReady();
			if (registration !== null) refreshInBackground(workers, registration);
		});
	render();
	if (workers !== null) {
		// A prerendered document is not fully active: register() would reject
		// with InvalidStateError, so registration waits for activation.
		// `Document.prerendering` is not in TypeScript's DOM library yet.
		if ("prerendering" in document && document.prerendering === true) {
			document.addEventListener("prerenderingchange", () => start(workers), {
				once: true,
			});
		} else start(workers);
	}
}

function requireElement<T extends Element>(
	root: ParentNode,
	selector: string,
	type: abstract new () => T,
): T {
	const element = root.querySelector(selector);
	if (!(element instanceof type))
		throw new Error(`Recipe app status is missing ${selector}`);
	return element;
}

/** The release this page was built from, which the site update notice carries. */
function loadedRelease(): ReleaseId {
	const release = document
		.querySelector("#site-update-notice")
		?.getAttribute("data-release");
	if (!isReleaseId(release))
		throw new Error(
			`The recipe app needs the page's release in #site-update-notice, got ${JSON.stringify(release)}`,
		);
	return release;
}

const status = document.querySelector("#recipe-offline-status");
if (status instanceof HTMLElement && !import.meta.env.DEV) {
	const container = status.closest(".recipe-pwa");
	if (!(container instanceof HTMLElement))
		throw new Error("Recipe app status is outside its .recipe-pwa aside");
	mountRecipePwa(
		{
			container,
			status,
			action: requireElement(container, "#recipe-update-action", HTMLElement),
			reopen: requireElement(container, "#recipe-update-reopen", HTMLElement),
			update: requireElement(
				container,
				"#recipe-update-button",
				HTMLButtonElement,
			),
			later: requireElement(
				container,
				"#recipe-update-later",
				HTMLButtonElement,
			),
			show: requireElement(container, "#recipe-update-show", HTMLButtonElement),
		},
		loadedRelease(),
	);
}
