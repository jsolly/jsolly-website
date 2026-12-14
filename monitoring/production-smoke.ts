// The production smoke runner. It waits until the scenario's origin answers,
// runs the scenario in a browser context with service workers blocked, then
// proves in a fresh worker-enabled context that the scenario's service worker
// activates at its scope and controls its page after a reload. Every
// diagnostic lands in the receipt, which it writes under `artifactsDir` with
// each context's screenshot and trace. It reaches the network, the browser,
// time and the clock only through `SmokeDeps`; `artifactsDir` is its one path.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	Browser,
	BrowserContext,
	Request as BrowserRequest,
	Page,
} from "playwright";
import type { Clock, Deadline, Env, Timers } from "../src/lib/ports.ts";
import { isReleaseId } from "../src/lib/release-id.ts";
import { LOOPBACK_HOSTS } from "./constants.ts";

const REQUEST_ID = /^[\w-]{1,100}$/u;
const PAGE_TIMEOUT_MS = 15_000;
const TRACING = { screenshots: true, snapshots: true, sources: true } as const;

/** The release a run verifies and the request that asked for it. */
export interface SmokeRequest {
	readonly requestId: string;
	readonly releaseSha: string;
}

/**
 * The smoke request a workflow passes in `env`; throws when either value is
 * missing or malformed, so no run starts without a release to hold the site to.
 */
export function parseSmokeRequest(
	env: Env<"PRODUCTION_SMOKE_REQUEST_ID" | "PRODUCTION_SMOKE_RELEASE_SHA">,
): SmokeRequest {
	const {
		PRODUCTION_SMOKE_REQUEST_ID: requestId,
		PRODUCTION_SMOKE_RELEASE_SHA: releaseSha,
	} = env;
	if (requestId === undefined || !REQUEST_ID.test(requestId)) {
		throw new Error(
			`PRODUCTION_SMOKE_REQUEST_ID must be 1-100 letters, digits, "_" or "-"; got ${JSON.stringify(requestId)}.`,
		);
	}
	if (!isReleaseId(releaseSha)) {
		throw new Error(
			`PRODUCTION_SMOKE_RELEASE_SHA must be a full lowercase commit SHA; got ${JSON.stringify(releaseSha)}.`,
		);
	}
	return { requestId, releaseSha };
}

/** One GET of a canonical URL that must answer 2xx on the scenario's origin. */
export type VerifyHttp = (url: string) => Promise<Response>;

/** What a scenario's browser steps run with. */
export interface SmokeContext {
	readonly page: Page;
	readonly context: BrowserContext;
	readonly releaseSha: string;
	readonly verifyHttp: VerifyHttp;
}

/** Moments when a worker check is about to cancel in-flight background fetches. */
type CancellationPhase = "reload" | "open" | "offline";

/** Lets a worker check mark the background fetches its next step cancels. */
export interface CancellationHooks {
	readonly beforeOpen: () => void;
	readonly beforeOffline: () => void;
}

/** Facts a worker check adds to its service-worker observation. */
export type WorkerEvidence = Readonly<
	Record<string, string | number | boolean>
>;

interface ServiceWorkerCheck {
	/** The page that registers the worker: a same-origin path inside `scope`. */
	readonly page: string;
	/** The worker's directory scope, ending in "/". */
	readonly scope: string;
	/** The worker's script path. */
	readonly script: string;
	/** Behavior under the worker's control, run on the reloaded, controlled page. */
	readonly verify: (
		page: Page,
		hooks: CancellationHooks,
	) => Promise<WorkerEvidence>;
}

export interface SmokeScenario {
	/** The https origin it verifies (http only on a loopback host). */
	readonly origin: string;
	/** The worker-blocked browser steps, run from the origin's home page. */
	readonly smoke: (context: SmokeContext) => Promise<void>;
	readonly serviceWorker: ServiceWorkerCheck;
	/**
	 * Paths the pages fetch in the background for `releaseSha`. A navigation
	 * the hooks announce, or one that leaves the document that sent the fetch,
	 * may cancel it without failing the run.
	 */
	readonly backgroundFetches: (releaseSha: string) => readonly string[];
}

/** One fact the run established, in the order it did. */
type SmokeObservation =
	| {
			readonly source: "http" | "browser";
			readonly url: string;
			readonly status: number;
	  }
	| {
			readonly source: "browser-head";
			readonly url: string;
			readonly status: number;
			readonly method: "HEAD";
	  }
	| {
			readonly source: "verification-cancellation";
			readonly url: string;
			readonly method: string;
			readonly phase: CancellationPhase;
			readonly failure: string;
	  }
	| {
			readonly source: "navigation-cancellation";
			readonly url: string;
			readonly method: string;
			readonly failure: string;
			/** The main-frame navigation that replaced the document that sent it. */
			readonly navigation: string;
			readonly navigationStatus: number;
	  }
	| (WorkerEvidence & {
			readonly source: "service-worker";
			readonly url: string;
			readonly status: number;
			readonly scope: string;
			readonly script: string;
			readonly state: "activated";
			readonly controlled: true;
	  });

export interface SmokeReceipt extends SmokeRequest {
	readonly observations: readonly SmokeObservation[];
	readonly errors: readonly string[];
	readonly success: boolean;
}

type SmokeFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Everything outside the runner that a run reaches. */
export interface SmokeDeps {
	readonly fetch: SmokeFetch;
	readonly launch: () => Promise<Browser>;
	readonly clock: Clock;
	readonly timers: Timers;
	readonly deadline: Deadline;
}

/** How long a run waits for readiness, between readiness polls, for the browser steps and for one HTTP check. */
export interface SmokeDeadlines {
	readonly readinessMs: number;
	readonly pollMs: number;
	readonly behaviorMs: number;
	readonly requestMs: number;
}

const DEADLINES: SmokeDeadlines = {
	readinessMs: 120_000,
	pollMs: 10_000,
	behaviorMs: 90_000,
	requestMs: 15_000,
};

export interface SmokeRun {
	readonly scenario: SmokeScenario;
	readonly request: SmokeRequest;
	/** The directory that receives receipt.json, screenshots and traces. */
	readonly artifactsDir: string;
	readonly deps: SmokeDeps;
	readonly deadlines?: SmokeDeadlines;
}

interface WorkerUrls {
	readonly page: string;
	readonly scope: string;
	readonly script: string;
}

/** The scenario's origin, if the runner may verify it: https, or http on a loopback host. */
function verifiableOrigin(text: string): string {
	const url = URL.parse(text);
	if (url === null || url.href !== `${url.origin}/`) {
		throw new Error(`Smoke origin ${text} must be a bare origin.`);
	}
	const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
	if (url.protocol !== "https:" && !loopback) {
		throw new Error(`Smoke origin ${text} must use HTTPS.`);
	}
	return url.origin;
}

/** The check's paths as absolute URLs on `origin`; throws when one cannot be. */
function workerUrls(check: ServiceWorkerCheck, origin: string): WorkerUrls {
	const resolve = (name: keyof WorkerUrls) => {
		const url = new URL(check[name], origin);
		if (url.origin !== origin || url.search !== "" || url.hash !== "") {
			throw new Error(`Noncanonical service worker ${name}: ${check[name]}`);
		}
		return url.href;
	};
	const urls = {
		page: resolve("page"),
		scope: resolve("scope"),
		script: resolve("script"),
	};
	if (!urls.scope.endsWith("/") || !urls.page.startsWith(urls.scope)) {
		throw new Error("Service worker page must be inside its directory scope");
	}
	return urls;
}

/** Throws unless `url` answered 2xx on `origin`. */
function verifyAnswer(url: string, status: number, origin: string): void {
	if (new URL(url).origin !== origin) {
		throw new Error(`Noncanonical response: ${url}`);
	}
	if (status < 200 || status >= 300) {
		throw new Error(`HTTP ${status}: ${url}`);
	}
}

/** The failure Chromium reports for a request its page cancelled. */
const ABORTED = "net::ERR_ABORTED";

/**
 * Which navigation began leaving the document that sent each tracked request,
 * fed one page's main-frame events in the order the browser reports them.
 * Chromium cancels a document's requests when a navigation away from it
 * commits, and may report each as an `ERR_ABORTED` failure; that report can
 * arrive before or after the commit, but always after the navigation's
 * request. A request that fails while no navigation has started since its
 * document committed had no navigation to cancel it.
 */
export interface DocumentNavigations<R> {
	/** The page's current document sent `request`. */
	sent(request: R): void;
	/** The main frame requested `navigation`, a new document. */
	navigating(navigation: R): void;
	/**
	 * The main frame committed a document, or navigated within one: either way
	 * a request sent from now on belongs to a document no navigation has left.
	 */
	committed(): void;
	/**
	 * Forgets `request`, which failed, and returns the latest navigation started
	 * since the document that sent it committed, if any.
	 */
	leaving(request: R): R | undefined;
	/** Forgets `request`, which finished. */
	finished(request: R): void;
}

export function documentNavigations<R>(): DocumentNavigations<R> {
	const navigations: R[] = [];
	// How many navigations had started when the current document committed.
	let committedAfter = 0;
	// Each tracked request's `committedAfter` when its document sent it.
	const sentAfter = new Map<R, number>();
	return {
		sent(request) {
			sentAfter.set(request, committedAfter);
		},
		navigating(navigation) {
			navigations.push(navigation);
		},
		committed() {
			committedAfter = navigations.length;
		},
		leaving(request) {
			const after = sentAfter.get(request);
			sentAfter.delete(request);
			return after === undefined || after === navigations.length
				? undefined
				: navigations.at(-1);
		},
		finished(request) {
			sentAfter.delete(request);
		},
	};
}

/** A failed request as the runner reads it. */
interface FailedRequest {
	url(): string;
	method(): string;
}

/** A navigation as the runner reads it: its URL and whether it was answered. */
interface NavigationRequest {
	url(): string;
	response(): Promise<{ status(): number } | null>;
}

/**
 * The observation that `failed`, a background request that failed with
 * `failure`, was cancelled by `navigation` leaving the document that sent it;
 * null unless the browser aborted it and that navigation was answered, so the
 * frame was replacing the document. A request that errored, timed out (the
 * page then logs its own failure) or was aborted with no answered navigation
 * leaving its document stays unexplained, and the caller records it as an
 * error.
 */
export async function navigationCancellation(
	failed: FailedRequest,
	failure: string,
	navigation: NavigationRequest | undefined,
): Promise<SmokeObservation | null> {
	if (navigation === undefined || failure !== ABORTED) return null;
	const answer = await navigation.response();
	if (answer === null) return null;
	return {
		source: "navigation-cancellation",
		url: failed.url(),
		method: failed.method(),
		failure,
		navigation: navigation.url(),
		navigationStatus: answer.status(),
	};
}

/**
 * Whether `request` asks for a new document in `page`'s main frame. A
 * navigation request for a frame not created yet has no frame to return, and
 * so is never the main frame's.
 */
function isMainFrameNavigation(request: BrowserRequest, page: Page): boolean {
	if (!request.isNavigationRequest()) return false;
	try {
		return request.frame() === page.mainFrame();
	} catch {
		return false;
	}
}

const sleep = (timers: Timers, ms: number) =>
	new Promise<void>((resolve) => {
		timers.after(ms, resolve);
	});

/**
 * Runs `scenario` against its origin for `request` and resolves to the
 * receipt it also writes; every failure is in `errors`, so it only rejects
 * when the receipt itself cannot be written.
 */
export async function runSmoke({
	scenario,
	request,
	artifactsDir,
	deps,
	deadlines = DEADLINES,
}: SmokeRun): Promise<SmokeReceipt> {
	await mkdir(artifactsDir, { recursive: true });
	const observations: SmokeObservation[] = [];
	const errors: string[] = [];
	const recordError = (error: unknown) => {
		errors.push(String(error));
	};
	const diagnostics: Promise<void>[] = [];
	const drainDiagnostics = async () => {
		for (let checked = 0; checked < diagnostics.length; ) {
			const pending = diagnostics.slice(checked);
			checked = diagnostics.length;
			// biome-ignore lint/performance/noAwaitInLoops: drain each newly queued diagnostics batch before checking for more.
			await Promise.all(pending);
		}
	};
	let origin = "";
	const verifyHttp: VerifyHttp = async (url) => {
		const response = await deps.fetch(url, {
			redirect: "follow",
			cache: "no-store",
			signal: deps.deadline(deadlines.requestMs),
		});
		observations.push({
			source: "http",
			url: response.url,
			status: response.status,
		});
		verifyAnswer(response.url, response.status, origin);
		return response;
	};

	// Watches one page: every console error, page error, same-origin HTTP
	// error and failed request becomes a receipt error, except background
	// fetches aborted while in flight when the returned function marks a
	// phase, or after an answered navigation began leaving their document.
	const watchPage = (target: Page) => {
		const background = new Set(
			scenario
				.backgroundFetches(request.releaseSha)
				.map((path) => new URL(path, origin).href),
		);
		const pending = new Set<BrowserRequest>();
		const expected = new Map<BrowserRequest, CancellationPhase>();
		const documents = documentNavigations<BrowserRequest>();
		target.setDefaultTimeout(PAGE_TIMEOUT_MS);
		target.on("request", (sent) => {
			if (isMainFrameNavigation(sent, target)) {
				documents.navigating(sent);
			} else if (sent.method() === "GET" && background.has(sent.url())) {
				pending.add(sent);
				documents.sent(sent);
			}
		});
		target.on("framenavigated", (frame) => {
			if (frame === target.mainFrame()) documents.committed();
		});
		target.on("requestfinished", (finished) => {
			pending.delete(finished);
			expected.delete(finished);
			documents.finished(finished);
		});
		target.on("console", (message) => {
			if (message.type() === "error") recordError(`console: ${message.text()}`);
		});
		target.on("pageerror", (error) => recordError(`pageerror: ${error}`));
		target.on("requestfailed", (failed) => {
			const phase = expected.get(failed);
			const navigation = documents.leaving(failed);
			pending.delete(failed);
			expected.delete(failed);
			if (new URL(failed.url()).origin !== origin) return;
			const failure = failed.failure()?.errorText ?? "unknown failure";
			if (phase !== undefined && failure === ABORTED) {
				observations.push({
					source: "verification-cancellation",
					url: failed.url(),
					method: failed.method(),
					phase,
					failure,
				});
				return;
			}
			diagnostics.push(
				(async () => {
					const cancelled = await navigationCancellation(
						failed,
						failure,
						navigation,
					);
					if (cancelled !== null) {
						observations.push(cancelled);
						return;
					}
					if (failed.method() === "HEAD" && failure === ABORTED) {
						// Chromium can abort a HEAD body after receiving its successful headers.
						const answer = await failed.response();
						if (answer && answer.status() >= 200 && answer.status() < 300) {
							observations.push({
								source: "browser-head",
								url: answer.url(),
								status: answer.status(),
								method: "HEAD",
							});
							return;
						}
					}
					recordError(`requestfailed: ${failed.url()} ${failure}`);
				})().catch(recordError),
			);
		});
		target.on("response", (answer) => {
			if (new URL(answer.url()).origin !== origin) return;
			if (answer.status() >= 400) {
				recordError(`HTTP ${answer.status()}: ${answer.url()}`);
			} else if (
				answer.request().resourceType() === "document" &&
				answer.status() >= 200 &&
				answer.status() < 300
			) {
				observations.push({
					source: "browser",
					url: answer.url(),
					status: answer.status(),
				});
			}
		});
		// Only requests already in flight at this explicit verification step
		// can qualify; later requests and every other failure stay diagnostic.
		return (phase: CancellationPhase) => {
			for (const inFlight of pending) expected.set(inFlight, phase);
		};
	};

	let browser: Browser | undefined;
	let context: BrowserContext | undefined;
	let page: Page | undefined;
	let workerContext: BrowserContext | undefined;
	let workerPage: Page | undefined;
	let scenarioRun: Promise<void> | undefined;
	let cancelBehaviorDeadline: (() => void) | undefined;
	let success = false;
	try {
		origin = verifiableOrigin(scenario.origin);
		const urls = workerUrls(scenario.serviceWorker, origin);
		const home = `${origin}/`;
		const ready = deps.clock.now() + deadlines.readinessMs;
		for (;;) {
			try {
				// biome-ignore lint/performance/noAwaitInLoops: readiness retries must wait for the preceding request.
				await verifyHttp(home);
				break;
			} catch (error) {
				const left = ready - deps.clock.now();
				if (left <= 0) {
					throw new Error(`Readiness deadline: ${error}`, { cause: error });
				}
				await sleep(deps.timers, Math.min(deadlines.pollMs, left));
			}
		}
		const launched = await deps.launch();
		browser = launched;
		const blocked = await launched.newContext({ serviceWorkers: "block" });
		context = blocked;
		// Routing disables the HTTP cache so every document comes from the network.
		await blocked.route("**/*", (route) => route.continue());
		await blocked.tracing.start(TRACING);
		const mainPage = await blocked.newPage();
		page = mainPage;
		watchPage(mainPage);
		scenarioRun = (async () => {
			const response = await mainPage.goto(home, {
				waitUntil: "domcontentloaded",
			});
			if (!response) throw new Error("Navigation returned no document");
			verifyAnswer(response.url(), response.status(), origin);
			await scenario.smoke({
				page: mainPage,
				context: blocked,
				releaseSha: request.releaseSha,
				verifyHttp,
			});
			// A fresh context cannot inherit a previous release's worker or cache.
			// Main behavioral checks remain in the worker-blocked context above.
			const allowed = await launched.newContext({ serviceWorkers: "allow" });
			workerContext = allowed;
			await allowed.tracing.start(TRACING);
			const controlledPage = await allowed.newPage();
			workerPage = controlledPage;
			observations.push(
				await verifyServiceWorker(
					controlledPage,
					urls,
					scenario.serviceWorker,
					watchPage(controlledPage),
					deadlines.behaviorMs,
				),
			);
			await drainDiagnostics();
			if (errors.length > 0) throw new Error("Browser diagnostics failed");
		})();
		await Promise.race([
			scenarioRun,
			new Promise<never>((_, reject) => {
				cancelBehaviorDeadline = deps.timers.after(deadlines.behaviorMs, () =>
					reject(new Error("Behavior deadline exceeded")),
				);
			}),
		]);
		success = true;
	} catch (error) {
		recordError(error);
	} finally {
		cancelBehaviorDeadline?.();
		await page
			?.screenshot({ path: join(artifactsDir, "page.png"), fullPage: true })
			.catch(recordError);
		await workerPage
			?.screenshot({
				path: join(artifactsDir, "service-worker.png"),
				fullPage: true,
			})
			.catch(recordError);
		await workerContext?.tracing
			.stop({ path: join(artifactsDir, "service-worker-trace.zip") })
			.catch(recordError);
		await context?.tracing
			.stop({ path: join(artifactsDir, "trace.zip") })
			.catch(recordError);
		await browser?.close().catch(recordError);
		// The race above already recorded how the scenario ended; once the
		// deadline wins, the closed browser is its only cause of failure.
		await scenarioRun?.then(
			() => undefined,
			() => undefined,
		);
		await drainDiagnostics();
	}
	const receipt: SmokeReceipt = {
		...request,
		observations,
		errors,
		success: success && errors.length === 0,
	};
	await writeFile(
		join(artifactsDir, "receipt.json"),
		`${JSON.stringify(receipt, null, 2)}\n`,
	);
	return receipt;
}

/**
 * Opens the worker's page in a worker-enabled context, waits for the worker
 * to activate at its scope and control the page across a reload, then runs
 * the check's own verification on the controlled page.
 */
async function verifyServiceWorker(
	page: Page,
	urls: WorkerUrls,
	check: ServiceWorkerCheck,
	prepareCancellation: (phase: CancellationPhase) => void,
	behaviorMs: number,
): Promise<SmokeObservation> {
	const response = await page.goto(urls.page, {
		waitUntil: "domcontentloaded",
	});
	if (!response) throw new Error("Worker navigation returned no document");
	verifyAnswer(response.url(), response.status(), new URL(urls.page).origin);
	// Await the browser's readiness promise explicitly: an async polling
	// predicate is a truthy Promise before its result is available.
	await page.evaluate(async ({ scope, script }) => {
		const registration = await navigator.serviceWorker.ready;
		if (
			registration.scope !== scope ||
			registration.active?.scriptURL !== script
		) {
			throw new Error("Unexpected service worker registration");
		}
	}, urls);
	await page.waitForFunction(
		({ script }) =>
			navigator.serviceWorker.controller?.scriptURL === script &&
			navigator.serviceWorker.controller.state === "activated",
		urls,
		{ timeout: behaviorMs },
	);
	// Background pagination may keep a healthy page continuously busy.
	await page.waitForLoadState("load");
	prepareCancellation("reload");
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		({ script }) => navigator.serviceWorker.controller?.scriptURL === script,
		urls,
		{ timeout: behaviorMs },
	);
	if (page.url() !== urls.page) throw new Error("Worker page redirected");
	const evidence = await check.verify(page, {
		beforeOpen: () => prepareCancellation("open"),
		beforeOffline: () => prepareCancellation("offline"),
	});
	return {
		...evidence,
		source: "service-worker",
		url: urls.page,
		status: response.status(),
		scope: urls.scope,
		script: urls.script,
		state: "activated",
		controlled: true,
	};
}
