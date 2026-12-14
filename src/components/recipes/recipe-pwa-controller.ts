// The recipe app controller: registers the recipe service worker, verifies
// each worker's release over a bounded handshake, activates an offered update
// on request, and renders the pure status in recipe-pwa-status.ts. Every
// browser capability enters through `RecipePwaPorts`; recipe-pwa-client.ts
// binds the real ones.

import { fieldsOf } from "../../lib/guards.ts";
import type { Timers } from "../../lib/ports.ts";
import { isReleaseId, type ReleaseId } from "../../lib/release-id.ts";
import type { ReportError } from "../../lib/report-error-client.ts";
import {
	confirmUpdateReload,
	reloadForUpdate,
	staleUpdateAttempt,
	type UpdatePorts,
	watchConnectedUpdates,
} from "../../lib/website-update.ts";
import { PWA_WORKER_PATH, RECIPES_PATH } from "./constants.ts";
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
} from "./recipe-pwa-status.ts";

/** An event source the controller listens to for one event type. */
interface Listenable<Type extends string> {
	addEventListener(type: Type, listener: () => void): void;
	removeEventListener(type: Type, listener: () => void): void;
}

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

/** A service worker as the recipe app reaches it; `ServiceWorker` satisfies it. */
export interface RecipeWorker extends Listenable<"statechange"> {
	readonly scriptURL: string;
	readonly state: ServiceWorkerState;
	postMessage(message: LifecycleMessage, transfer: Transferable[]): void;
}

/** A service worker registration; `ServiceWorkerRegistration` satisfies it. */
export interface RecipeRegistration extends Listenable<"updatefound"> {
	readonly scope: string;
	readonly installing: RecipeWorker | null;
	readonly waiting: RecipeWorker | null;
	readonly active: RecipeWorker | null;
	/**
	 * Checks the server for a new worker script. A new worker shows up as
	 * `updatefound`, so the controller never reads the resolved value; `unknown`
	 * accepts both the registration current browsers resolve and older `void`.
	 */
	update(): Promise<unknown>;
}

/**
 * The page's service worker container; `navigator.serviceWorker` satisfies
 * it. `register` resolves without a registration where the browser blocks
 * service workers, as Playwright's `serviceWorkers: "block"` does.
 */
export interface RecipeWorkerContainer extends Listenable<"controllerchange"> {
	readonly controller: RecipeWorker | null;
	register(
		scriptURL: string,
		options: RegistrationOptions,
	): Promise<RecipeRegistration | undefined>;
	getRegistration(scope: string): Promise<RecipeRegistration | undefined>;
}

/** Whether the document is still prerendering, and when that ends. */
export interface DocumentActivation extends Listenable<"prerenderingchange"> {
	readonly prerendering: boolean;
}

export interface RecipePwaPorts
	extends Pick<
		UpdatePorts,
		| "clock"
		| "timers"
		| "random"
		| "log"
		| "reportFault"
		| "page"
		| "origin"
		| "session"
		| "reload"
		| "document"
		| "confirm"
	> {
	/** The page's service worker container, or null where the browser has none. */
	readonly workers: RecipeWorkerContainer | null;
	/**
	 * Runs an activation once every tab's recipe browsing has finished, holding
	 * new browsing off until it settles: `withRecipeActivation` on the window's
	 * Web Locks.
	 */
	readonly exclusively: <Result>(
		operation: () => Promise<Result>,
	) => Promise<Result>;
	/** Opens the channel a release question's answer returns on. */
	readonly channel: () => MessageChannel;
	/** Sends a failure to monitoring by its category, and a registration failure's cause. */
	readonly report: ReportError;
	readonly activation: DocumentActivation;
}

/** The status aside's elements, as RecipePwa.astro renders them. */
export interface RecipePwaElements {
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

function listen<Type extends string>(
	target: Listenable<Type>,
	type: Type,
	listener: () => void,
): () => void {
	target.addEventListener(type, listener);
	return () => target.removeEventListener(type, listener);
}

/** `promise`, unless `ms` pass first: then a rejection with `timedOut`. */
function within<Value>(
	timers: Timers,
	ms: number,
	promise: Promise<Value>,
	timedOut: string,
): Promise<Value> {
	return new Promise((resolve, reject) => {
		const cancel = timers.after(ms, () => reject(new Error(timedOut)));
		promise.then(
			(value) => {
				cancel();
				resolve(value);
			},
			(error: unknown) => {
				cancel();
				reject(error);
			},
		);
	});
}

/**
 * Starts the recipe app's status for a page that loaded `loaded`. It registers
 * the worker once the document is no longer prerendering; the returned
 * function stops checking and removes every listener.
 */
export function mountRecipePwa(
	elements: RecipePwaElements,
	loaded: ReleaseId,
	ports: RecipePwaPorts,
): () => void {
	const { status, update, later, show } = elements;
	const { workers, timers, log } = ports;
	const instructions = status.textContent;
	const scope = new URL(RECIPES_PATH, ports.origin).href;
	const script = new URL(PWA_WORKER_PATH, ports.origin).href;
	let state: RecipePwaState = initialRecipePwa(
		loaded,
		staleUpdateAttempt("recipes", loaded, ports),
		ports.page.online(),
	);
	let registration: RecipeRegistration | null = null;
	let downloading: RecipeWorker | null = null;
	// Each refresh takes the next number; one that settles after a newer one
	// started changes nothing.
	let refreshes = 0;
	const stops: (() => void)[] = [];
	const mounted = new AbortController();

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
		ports.report(...failure).catch((error: unknown) => {
			log.error("Recipe failure report failed:", error);
		});
	}

	const activated = (current: RecipeRegistration) =>
		current.active?.state === "activated";

	/** The release `worker` serves, as the recipe worker at `script` answers. */
	function askRelease(worker: RecipeWorker): Promise<ReleaseId> {
		return new Promise((resolve, reject) => {
			if (worker.scriptURL !== script) {
				reject(new Error("Unexpected recipe worker"));
				return;
			}
			const channel = ports.channel();
			const finish = (settle: () => void) => {
				cancel();
				channel.port1.close();
				channel.port2.close();
				settle();
			};
			const cancel = timers.after(HANDSHAKE_MS, () =>
				finish(() => reject(new Error("Recipe version handshake timed out"))),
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
				worker.postMessage({ type: "RECIPE_VERSION" }, [channel.port2]);
			} catch (error) {
				finish(() => reject(error));
			}
		});
	}

	// Readiness belongs to the loaded document, including an offline reload, so
	// the controlling worker can release this client's previous snapshot.
	function announceReady() {
		workers?.controller?.postMessage(
			{ type: "RECIPE_CLIENT_READY", release: loaded },
			[],
		);
	}

	function failCheck(
		category: "recipe-update-version" | "recipe-update-check",
		error: unknown,
	) {
		state = checkFailed(state);
		report(category);
		log.error("Recipe update check failed:", error);
		render();
	}

	/**
	 * Verifies the waiting worker, or else the controller, and records the
	 * update it offers. Resolves whether the check completed; a check a newer
	 * one or an Update and reload request superseded counts as completed.
	 */
	async function refresh(
		container: RecipeWorkerContainer,
		current: RecipeRegistration,
	): Promise<boolean> {
		refreshes += 1;
		const sequence = refreshes;
		const { waiting } = current;
		const { controller } = container;
		const superseded = () =>
			sequence !== refreshes || state.applying || mounted.signal.aborted;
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
		container: RecipeWorkerContainer,
		current: RecipeRegistration,
	) => {
		refresh(container, current).catch((error: unknown) =>
			failCheck("recipe-update-version", error),
		);
	};

	function observeDownload(
		container: RecipeWorkerContainer,
		current: RecipeRegistration,
	) {
		const worker = current.installing;
		if (worker === null || worker === downloading) return;
		downloading = worker;
		state = downloadStarted(state);
		let installed = false;
		stops.push(
			listen(worker, "statechange", () => {
				if (worker.state === "installed") installed = true;
				if (worker.state === "redundant" && !installed) {
					state = downloadFailed(state);
					report("recipe-update-download");
					log.error(
						activated(current)
							? "Recipe update download failed:"
							: "Recipe offline download failed:",
						worker.scriptURL,
					);
				}
				state = activationChanged(state, activated(current));
				render();
				refreshInBackground(container, current);
			}),
		);
	}

	/**
	 * Asks the waiting `worker` to activate, then resolves once it controls this
	 * page and still serves `release`; rejects when another worker takes
	 * control, the identity changes, or 15 seconds pass.
	 */
	function activate(
		container: RecipeWorkerContainer,
		worker: RecipeWorker,
		release: ReleaseId,
	): Promise<void> {
		return new Promise((resolve, reject) => {
			const initial = container.controller;
			let settled = false;
			let verifying = false;
			const cleanups: (() => void)[] = [];
			const finish = (settle: () => void) => {
				if (settled) return;
				settled = true;
				for (const cleanup of cleanups) cleanup();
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
			cleanups.push(
				timers.after(ACTIVATION_MS, () =>
					fail(new Error("Recipe activation timed out")),
				),
				listen(container, "controllerchange", onChange),
				listen(worker, "statechange", onChange),
			);
			onChange();
			if (container.controller !== worker) {
				try {
					worker.postMessage({ type: "ACTIVATE_RECIPE_UPDATE", release }, []);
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
		if (!confirmUpdateReload(ports)) {
			update.focus();
			return;
		}
		state = beginApply(state);
		render();
		try {
			const target = await ports.exclusively(activateOffered);
			if (target !== null) reloadForUpdate("recipes", loaded, target, ports);
		} catch (error) {
			state = failApply(state);
			report("recipe-update-activation");
			log.error("Recipe update activation failed:", error);
		} finally {
			state = endApply(state);
			render();
		}
	}

	async function register(container: RecipeWorkerContainer) {
		const current = await container.register(PWA_WORKER_PATH, {
			scope: RECIPES_PATH,
			updateViaCache: "none",
		});
		// A browser that blocks service workers keeps the install guidance.
		if (current === undefined || mounted.signal.aborted) return;
		// recipe-registration-report.ts classifies this message as a scope defect.
		if (current.scope !== scope) throw new Error("Unexpected recipe scope");
		registration = current;
		state = activationChanged(state, activated(current));
		announceReady();
		observeDownload(container, current);
		stops.push(
			listen(current, "updatefound", () => observeDownload(container, current)),
		);
		render();
		// Discover already-downloaded workers even when this document starts offline.
		refreshInBackground(container, current);
		let startup = true;
		stops.push(
			watchConnectedUpdates(async (signal) => {
				// register() already made the startup network check.
				if (startup) {
					startup = false;
					return true;
				}
				try {
					await within(
						timers,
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
			}, ports),
		);
	}

	function start(container: RecipeWorkerContainer) {
		// The cause classifier loads only after register() rejects, so startup
		// does not carry it.
		register(container).catch((error: unknown) => {
			if (mounted.signal.aborted) return;
			state = downloadFailed(state);
			report("recipe-update-registration", error);
			log.error("Recipe service worker registration failed:", error);
			render();
		});
	}

	stops.push(
		listen(later, "click", () => {
			state = dismiss(state);
			render();
			show.focus();
		}),
		listen(show, "click", () => {
			state = reopen(state);
			render();
			update.focus();
		}),
		listen(update, "click", () => {
			apply().catch(ports.reportFault);
		}),
	);
	ports.page.subscribe(() => {
		state = connectivityChanged(state, ports.page.online());
		render();
	}, mounted.signal);
	if (workers !== null) {
		stops.push(
			listen(workers, "controllerchange", () => {
				announceReady();
				if (registration !== null) refreshInBackground(workers, registration);
			}),
		);
	}
	render();
	if (workers !== null) {
		// A prerendered document is not fully active: register() would reject
		// with InvalidStateError, so registration waits for activation.
		const { activation } = ports;
		if (activation.prerendering) {
			const stop = listen(activation, "prerenderingchange", () => {
				stop();
				start(workers);
			});
			stops.push(stop);
		} else start(workers);
	}
	return () => {
		mounted.abort();
		for (const stop of stops) stop();
	};
}
