// The recipe service worker, driven through its ports on one simulated
// device: in-memory Cache Storage, Web Locks and window clients persist
// across worker instances the way a browser profile does, while a scripted
// network serves one deployment's files. Expectations come from the
// documented offline contract (docs/recipes.md) and from digests computed
// here, never from the worker's own helpers.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { describe, it } from "vitest";
import { parseWorkerConfig } from "../../build/recipes/worker/config.ts";
import { routeRequest } from "../../build/recipes/worker/routing.ts";
import {
	type ClientRef,
	createRecipeWorker,
	type Locks,
	type PageRequest,
	type RecipeWorker,
	type SnapshotStorage,
	type SnapshotStore,
} from "../../build/recipes/worker/runtime.ts";
import {
	subtleSha256,
	verifyResponse,
} from "../../build/recipes/worker/verify.ts";
import {
	parseListReply,
	parseSaveReply,
} from "../../src/components/recipes/recipe-offline-protocol.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";
import {
	createFakeTime,
	type FakeTime,
	type LoggedLine,
	recordingLog,
} from "../support/fake-ports.ts";

const ORIGIN = "https://www.jsolly.com";
const SAVED_AT = Date.UTC(2026, 11, 13, 9, 30);
// Persisted names installed workers share across releases (docs/recipes.md).
const OWNERSHIP_CACHE = "recipe-pages-pwa-ownership";
const SAVE_FAILED =
	"This recipe could not be saved offline. Reconnect and reopen it to retry.";
const OLDER_VERSION_NOTICE =
	'<aside role="status" data-saved-recipe-version="older">';

const sha256 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

function releaseId(text: string): ReleaseId {
	if (!isReleaseId(text)) throw new Error(`Not a release id: ${text}`);
	return text;
}

// One deployment's files and the worker configuration its build writes.

type Label = "A" | "B" | "C";

interface Served {
	readonly body: Uint8Array<ArrayBuffer>;
	readonly type: string;
}

interface Deployment {
	readonly label: Label;
	readonly release: ReleaseId;
	readonly cache: string;
	readonly config: Readonly<Record<string, unknown>>;
	readonly files: ReadonlyMap<string, Served>;
}

const page = (title: string, label: Label) =>
	`<!doctype html><html><body><main id="main"><h1>${title} (${label})</h1></main></body></html>`;

function buildDeployment(
	label: Label,
	{
		manifestId = "tacos",
		cache = `recipe-pages-pwa-${label.toLowerCase().repeat(20)}`,
	}: { readonly manifestId?: string; readonly cache?: string } = {},
): Deployment {
	const release = releaseId(label.toLowerCase().repeat(40));
	const files = new Map<string, Served>();
	const add = (path: string, text: string, type: string) => {
		files.set(path, { body: new TextEncoder().encode(text), type });
		return path;
	};
	const digest = (path: string) => {
		const served = files.get(path);
		if (!served) throw new Error(`No fixture file ${path}`);
		return { sha256: sha256(served.body), size: served.body.byteLength };
	};
	const manifest = (path: string, value: object) => {
		add(path, JSON.stringify(value), "application/json");
		return { path, ...digest(path) };
	};
	const shell = [
		add("/recipes/", page("Keto recipes", label), "text/html"),
		add("/recipes/saved/", page("Saved recipes", label), "text/html"),
		add("/recipes.md", `# Keto recipes (${label})\n`, "text/markdown"),
		add(
			`/_astro/app.${label}.js`,
			`export const app = "${label}";`,
			"text/javascript",
		),
	];
	const bundle = [
		add("/recipes/tacos/", page("Tacos", label), "text/html"),
		add("/recipes/tacos.md", `# Tacos (${label})\n`, "text/markdown"),
		add(
			"/recipes/data/packs/tacos.json",
			JSON.stringify({
				schemaVersion: 1,
				releaseId: release,
				recipe: { id: "tacos", title: "Tacos" },
			}),
			"application/json",
		),
		add(
			`/_astro/recipe-runtime.${label}.js`,
			`export const runtime = "${label}";`,
			"text/javascript",
		),
		add(
			"/recipes/media/tacos.webp",
			`tacos illustration ${label}`,
			"image/webp",
		),
	];
	add("/recipes/media/tacos-small.webp", `small tacos ${label}`, "image/webp");
	const tools = add(
		`/_astro/saved-tools.${label}.js`,
		`export const tools = "${label}";`,
		"text/javascript",
	);
	const tacos = manifest("/recipes/data/offline/tacos.json", {
		schemaVersion: 1,
		id: manifestId,
		release,
		image: "/recipes/media/tacos.webp",
		imagePaths: [
			"/recipes/media/tacos.webp",
			"/recipes/media/tacos-small.webp",
		],
		assets: bundle.map((path) => [path, digest(path)]),
	});
	const savedView = manifest("/recipes/data/offline/_saved-view.json", {
		schemaVersion: 1,
		release,
		assets: [[tools, digest(tools)]],
	});
	return {
		label,
		release,
		cache,
		config: {
			cache,
			release,
			assets: shell.map((path) => [path, digest(path)]),
			recipeManifests: { tacos },
			savedView,
		},
		files,
	};
}

const A = buildDeployment("A");
const B = buildDeployment("B");
const C = buildDeployment("C");

// The network: whichever deployment is live, reachable or not.

interface Fetched {
	readonly path: string;
	readonly accept: string | null;
	readonly credentials: RequestCredentials | "page";
	readonly cache: RequestCache | undefined;
}

interface Stall {
	/** Resolves once the stalled path is requested. */
	readonly requested: Promise<void>;
	/** Lets the stalled response through. */
	release(): void;
}

function createNetwork(live: Deployment) {
	let deployed = live;
	let online = true;
	const overrides = new Map<string, string>();
	const stalls = new Map<
		string,
		{
			readonly requested: PromiseWithResolvers<void>;
			readonly released: PromiseWithResolvers<void>;
		}
	>();
	const log: Fetched[] = [];

	const aborted = (signal: AbortSignal | null | undefined) =>
		new Promise<never>((_, reject) => {
			signal?.addEventListener("abort", () => {
				const reason: unknown = signal.reason;
				reject(reason);
			});
		});

	async function fetch(
		request: Request | PageRequest,
		init?: RequestInit,
	): Promise<Response> {
		const { pathname: path } = new URL(request.url);
		const files = deployed.files;
		log.push({
			path,
			accept: request.headers.get("accept"),
			credentials: request instanceof Request ? request.credentials : "page",
			cache: init?.cache,
		});
		if (!online) throw new TypeError("Failed to fetch");
		const stall = stalls.get(path);
		if (stall) {
			stalls.delete(path);
			stall.requested.resolve();
			await Promise.race([stall.released.promise, aborted(init?.signal)]);
		}
		const override = overrides.get(path);
		const served = files.get(path);
		if (override !== undefined) return new Response(override);
		if (!served) return new Response("Not found", { status: 404 });
		return new Response(served.body.slice(), {
			headers: { "content-type": served.type, vary: "Accept" },
		});
	}

	return {
		fetch,
		log,
		serve(next: Deployment) {
			deployed = next;
			overrides.clear();
		},
		setOnline(value: boolean) {
			online = value;
		},
		/** Serves `text` at `path` instead of the deployment's file. */
		tamper(path: string, text: string) {
			overrides.set(path, text);
		},
		stall(path: string): Stall {
			const requested = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			stalls.set(path, { requested, released });
			return { requested: requested.promise, release: released.resolve };
		},
	};
}

type Network = ReturnType<typeof createNetwork>;

// The device: storage, locks and windows that outlive any one worker.

const keyOf = (request: RequestInfo | URL) =>
	request instanceof Request ? request.url : new URL(request).href;

interface Stored {
	readonly body: Uint8Array<ArrayBuffer>;
	readonly status: number;
	readonly statusText: string;
	readonly headers: Headers;
}

function memoryCache(): SnapshotStore {
	const entries = new Map<string, Stored>();
	return {
		match(request) {
			const stored = entries.get(keyOf(request));
			return Promise.resolve(
				stored &&
					new Response(stored.body.slice(), {
						status: stored.status,
						statusText: stored.statusText,
						headers: new Headers(stored.headers),
					}),
			);
		},
		async put(request, response) {
			entries.set(keyOf(request), {
				body: new Uint8Array(await response.arrayBuffer()),
				status: response.status,
				statusText: response.statusText,
				headers: new Headers(response.headers),
			});
		},
		delete: (request) => Promise.resolve(entries.delete(keyOf(request))),
	};
}

function memoryCaches(): SnapshotStorage {
	const stores = new Map<string, SnapshotStore>();
	return {
		open(name) {
			const store = stores.get(name) ?? memoryCache();
			stores.set(name, store);
			return Promise.resolve(store);
		},
		has: async (name) => stores.has(name),
		delete: async (name) => stores.delete(name),
		keys: async () => [...stores.keys()],
	};
}

function memoryLocks(): Locks {
	const queues = new Map<string, Promise<unknown>>();
	return {
		request<Result>(
			name: string,
			run: () => Promise<Result>,
		): Promise<Awaited<Result>> {
			const previous = queues.get(name) ?? Promise.resolve();
			const turn = (async (): Promise<Awaited<Result>> => {
				await previous.catch(() => undefined);
				return await run();
			})();
			queues.set(name, turn);
			return turn;
		},
	};
}

interface Device {
	readonly caches: SnapshotStorage;
	readonly time: FakeTime;
	readonly logged: LoggedLine[];
	readonly windows: Map<string, ClientRef>;
	readonly skipped: Label[];
	/** Opens a window client `id` showing `path`. */
	open(id: string, path: string): ClientRef;
	/** A worker for `deployment` on this device. */
	worker(deployment: Deployment): RecipeWorker<PageRequest>;
}

function createDevice(network: Network): Device {
	const caches = memoryCaches();
	const locks = memoryLocks();
	const time = createFakeTime(SAVED_AT);
	const { log, lines: logged } = recordingLog();
	const windows = new Map<string, ClientRef>();
	const skipped: Label[] = [];
	let attempts = 0;
	return {
		caches,
		time,
		logged,
		windows,
		skipped,
		open(id, path) {
			const client = { id, url: `${ORIGIN}${path}` };
			windows.set(id, client);
			return client;
		},
		worker: (deployment) =>
			createRecipeWorker<PageRequest>(parseWorkerConfig(deployment.config), {
				origin: ORIGIN,
				caches,
				fetch: network.fetch,
				locks,
				clients: {
					matchAll: async () => [...windows.values()],
					get: async (id) => windows.get(id),
					claim: async () => undefined,
				},
				skipWaiting: () => {
					skipped.push(deployment.label);
					return Promise.resolve();
				},
				clock: time,
				uuid: () => {
					attempts += 1;
					return `attempt-${attempts}`;
				},
				timers: time,
				// Hashed in-process: Web Crypto finishes on a thread pool, so a
				// download could still be hashing when fake time fires its deadline.
				sha256: async (bytes) => sha256(bytes),
				log,
			}),
	};
}

function setup(live: Deployment = A) {
	const network = createNetwork(live);
	return { network, device: createDevice(network) };
}

/** Installs and activates `deployment`'s worker, as a first visit or an accepted update does. */
async function deploy(
	{ network, device }: ReturnType<typeof setup>,
	deployment: Deployment,
): Promise<RecipeWorker<PageRequest>> {
	network.serve(deployment);
	const worker = device.worker(deployment);
	await worker.install();
	await worker.activate();
	return worker;
}

// Fetch events and messages, as a page produces them.

interface Fetch {
	readonly method?: string;
	readonly accept?: string;
	readonly mode?: RequestMode;
	readonly client?: string;
	readonly resulting?: string;
	readonly release?: string;
}

function event(
	path: string,
	{
		method = "GET",
		accept = "*/*",
		mode = "cors",
		client = "",
		resulting = "",
		release,
	}: Fetch = {},
) {
	const headers = new Headers({ accept });
	if (release !== undefined) headers.set("X-Recipe-Release", release);
	return {
		request: { method, url: `${ORIGIN}${path}`, mode, headers },
		clientId: client,
		resultingClientId: resulting,
	};
}

function respond(
	worker: RecipeWorker<PageRequest>,
	path: string,
	options?: Fetch,
): Promise<Response> {
	const response = worker.respond(event(path, options));
	if (!response) throw new Error(`The worker left ${path} to the browser.`);
	return response;
}

const navigate = (
	worker: RecipeWorker<PageRequest>,
	path: string,
	resulting: string,
) =>
	respond(worker, path, { mode: "navigate", accept: "text/html", resulting });

async function message(
	worker: RecipeWorker<PageRequest>,
	data: unknown,
	source: ClientRef | null,
): Promise<readonly unknown[]> {
	const replies: unknown[] = [];
	await worker.message(data, source, {
		postMessage: (answer) => {
			replies.push(answer);
		},
	});
	return replies;
}

/** The one reply a request gets. */
async function reply(
	worker: RecipeWorker<PageRequest>,
	data: unknown,
	source: ClientRef,
): Promise<unknown> {
	const replies = await message(worker, data, source);
	if (replies.length !== 1)
		throw new Error(`Expected one reply, got ${replies.length}.`);
	return replies[0];
}

const save = (
	worker: RecipeWorker<PageRequest>,
	source: ClientRef,
	release: ReleaseId,
	id = "tacos",
) => reply(worker, { type: "SAVE_RECIPE", id, release }, source);

const listSaved = async (
	worker: RecipeWorker<PageRequest>,
	source: ClientRef,
) =>
	parseListReply(await reply(worker, { type: "LIST_SAVED_RECIPES" }, source));

const bundleCaches = async (device: Device) =>
	(await device.caches.keys()).filter((name) =>
		name.startsWith("recipe-saved-v1-"),
	);

describe("recipe service worker routing", () => {
	it("leaves network-only requests to the browser and negotiates page representations by Accept", () => {
		const assets = new Set(["/recipes/", "/_astro/app.js"]);
		const route = (
			path: string,
			{
				method = "GET",
				accept = "*/*",
				mode = "cors",
				origin = ORIGIN,
			}: {
				readonly method?: string;
				readonly accept?: string | null;
				readonly mode?: RequestMode;
				readonly origin?: string;
			} = {},
		) =>
			routeRequest(
				{ method, url: new URL(path, origin), mode, accept },
				{ origin: ORIGIN, assets },
			);
		const network = { kind: "network" };
		const snapshot = (key: string) => ({ kind: "snapshot", key });

		assert.deepEqual(route("/recipes/", { method: "POST" }), network);
		assert.deepEqual(route("/recipes/", { method: "PUT" }), network);
		assert.deepEqual(
			route("/recipes/", { origin: "https://cdn.example" }),
			network,
		);
		assert.deepEqual(route("/release.json"), network);
		assert.deepEqual(route("/recipes/data/summaries/library-a.json"), network);
		assert.deepEqual(route("/recipes/data/search/index-a.json"), network);
		// Native browse=1 submissions need the network; Markdown stays negotiable.
		assert.deepEqual(
			route("/recipes/?browse=1", { accept: "text/html" }),
			network,
		);
		assert.deepEqual(
			route("/recipes/?browse=1", { accept: "text/markdown" }),
			snapshot("/recipes.md"),
		);

		assert.deepEqual(
			route("/recipes/", { accept: null }),
			snapshot("/recipes/"),
		);
		assert.deepEqual(
			route("/recipes/", { method: "HEAD", accept: "text/markdown" }),
			snapshot("/recipes.md"),
		);
		// Saved recipe URLs outlive the release's asset list.
		assert.deepEqual(
			route("/recipes/tacos/", { accept: "text/markdown, text/html;q=0.5" }),
			snapshot("/recipes/tacos.md"),
		);
		assert.deepEqual(route("/recipes/tacos/", { accept: "image/png" }), {
			kind: "not-acceptable",
		});
		assert.deepEqual(
			route("/recipes/", { method: "HEAD", accept: "image/png" }),
			{
				kind: "not-acceptable",
			},
		);
		// Other paths are not negotiated pages.
		assert.deepEqual(
			route("/blog/", { accept: "image/png" }),
			snapshot("/blog/"),
		);
		assert.deepEqual(route("/_astro/app.js"), snapshot("/_astro/app.js"));

		assert.deepEqual(
			route("/recipes/tacos/", { mode: "navigate", accept: "text/html" }),
			snapshot("/recipes/tacos/"),
		);
		assert.deepEqual(
			route("/recipes/tacos.md", { mode: "navigate" }),
			snapshot("/recipes/tacos.md"),
		);
		assert.deepEqual(
			route("/recipes/media/tacos.webp", { mode: "navigate" }),
			network,
		);
	});

	it("answers an unacceptable page request with 406, Vary: Accept and no body for HEAD", async () => {
		const { device } = setup();
		const worker = device.worker(A);
		for (const method of ["GET", "HEAD"]) {
			// biome-ignore lint/performance/noAwaitInLoops: one method at a time keeps failures readable.
			const response = await respond(worker, "/recipes/tacos/", {
				method,
				accept: "application/pdf",
			});
			assert.equal(response.status, 406);
			assert.equal(response.headers.get("vary"), "Accept");
			assert.equal(
				response.headers.get("content-type"),
				"text/plain; charset=utf-8",
			);
			assert.equal(
				await response.text(),
				method === "HEAD"
					? ""
					: "Not Acceptable. This resource is available as text/html or text/markdown.",
			);
		}
		assert.equal(worker.respond(event("/release.json")), null);
		assert.equal(worker.respond(event("/recipes/", { method: "POST" })), null);
	});
});

describe("recipe service worker shell lifecycle", () => {
	it("installs a verified shell that serves offline, downloaded credential-free with each representation's Accept", async () => {
		const harness = setup();
		const worker = await deploy(harness, A);
		assert.deepEqual(
			harness.network.log.toSorted((first, second) =>
				first.path.localeCompare(second.path),
			),
			[
				{ path: "/_astro/app.A.js", accept: "*/*" },
				{ path: "/recipes.md", accept: "text/markdown" },
				{ path: "/recipes/", accept: "text/html" },
				{ path: "/recipes/saved/", accept: "text/html" },
			].map((expected) => ({
				...expected,
				credentials: "omit",
				cache: "no-store",
			})),
			"only the shell downloads, and no saved-library tools while nothing is saved",
		);

		harness.network.setOnline(false);
		const landing = await navigate(worker, "/recipes/", "tab-1");
		assert.equal(await landing.text(), page("Keto recipes", "A"));
		const markdown = await respond(worker, "/recipes/", {
			accept: "text/markdown",
		});
		assert.equal(await markdown.text(), "# Keto recipes (A)\n");
		const head = await respond(worker, "/recipes/", { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.headers.get("content-type"), "text/html");
		assert.equal(await head.text(), "");
		assert.equal(
			await (await respond(worker, "/_astro/app.A.js")).text(),
			'export const app = "A";',
		);
		assert.deepEqual(harness.device.logged, []);
	});

	it("rejects a tampered download, keeping the previous shell and discarding the candidate", async () => {
		const harness = setup();
		const { network, device } = harness;
		const active = await deploy(harness, A);
		network.serve(B);
		network.tamper("/_astro/app.B.js", 'export const app = "X";');
		await assert.rejects(
			device.worker(B).install(),
			/Recipe snapshot integrity check failed: \/_astro\/app\.B\.js/u,
		);
		assert.deepEqual(await device.caches.keys(), [OWNERSHIP_CACHE, A.cache]);

		network.setOnline(false);
		const landing = await navigate(active, "/recipes/", "tab-1");
		assert.equal(await landing.text(), page("Keto recipes", "A"));
	});

	it("rejects a body of the wrong size, and a first installation that fails leaves nothing to serve", async () => {
		const harness = setup();
		const { network, device } = harness;
		network.tamper("/recipes/saved/", page("Saved recipes", "A").slice(1));
		const worker = device.worker(A);
		await assert.rejects(
			worker.install(),
			/Recipe snapshot size mismatch: \/recipes\/saved\//u,
		);
		network.serve(A);
		network.tamper("/recipes/saved/", `${page("Saved recipes", "A")} `);
		await assert.rejects(
			worker.install(),
			/Recipe snapshot exceeds expected size: \/recipes\/saved\//u,
		);
		assert.deepEqual(await device.caches.keys(), [OWNERSHIP_CACHE]);

		network.setOnline(false);
		const offline = await navigate(worker, "/recipes/", "tab-1");
		assert.equal(offline.status, 302);
		assert.equal(offline.headers.get("location"), `${ORIGIN}/recipes/saved/`);
	});

	it("times out a stalled shell download after fifteen seconds", async () => {
		const { network, device } = setup();
		const stall = network.stall("/_astro/app.A.js");
		let settled = false;
		const installing = device.worker(A).install();
		installing.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await stall.requested;
		await device.time.advance(14_999);
		assert.equal(settled, false);
		await device.time.advance(1);
		await assert.rejects(
			installing,
			/Recipe snapshot timed out: \/_astro\/app\.A\.js/u,
		);
		assert.deepEqual(await device.caches.keys(), [OWNERSHIP_CACHE]);
		assert.equal(device.time.pending, 0);
	});

	it("reinstalls an activated shell from its verified copies, and refuses one recorded for another release", async () => {
		const harness = setup();
		const { network, device } = harness;
		await deploy(harness, A);
		const downloads = network.log.length;
		network.setOnline(false);
		await device.worker(A).install();
		assert.equal(network.log.length, downloads, "reuse downloads nothing");

		const impostor = buildDeployment("B", { cache: A.cache });
		await assert.rejects(
			device.worker(impostor).install(),
			/Recipe cache identity mismatch/u,
		);
	});

	it("lets a newer installation supersede one still downloading", async () => {
		const harness = setup();
		const { network, device } = harness;
		const stall = network.stall("/_astro/app.A.js");
		const first = device.worker(A).install();
		await stall.requested;
		network.serve(B);
		const newer = device.worker(B);
		await newer.install();
		stall.release();
		await assert.rejects(first, /Recipe installation was superseded/u);

		await newer.activate();
		assert.deepEqual(await device.caches.keys(), [OWNERSHIP_CACHE, B.cache]);
	});

	it("keeps each open recipe document on the shell it loaded until it reports the new release", async () => {
		const harness = setup();
		const { network, device } = harness;
		await deploy(harness, A);
		const stays = device.open("tab-1", "/recipes/");
		const reloads = device.open("tab-2", "/recipes/tacos/");
		device.open("about", "/about/");
		const updated = await deploy(harness, B);

		network.setOnline(false);
		const landing = (client: string) =>
			respond(updated, "/recipes/", { client, accept: "text/html" });
		assert.equal(
			await (await landing("tab-1")).text(),
			page("Keto recipes", "A"),
		);
		assert.equal(
			await (
				await respond(updated, "/_astro/app.A.js", { client: "tab-2" })
			).text(),
			'export const app = "A";',
		);
		assert.equal(
			await (await navigate(updated, "/recipes/", "tab-3")).text(),
			page("Keto recipes", "B"),
		);

		assert.deepEqual(
			await message(
				updated,
				{ type: "RECIPE_CLIENT_READY", release: B.release },
				reloads,
			),
			[],
		);
		assert.deepEqual(
			await message(
				updated,
				{ type: "RECIPE_CLIENT_READY", release: A.release },
				stays,
			),
			[],
		);
		assert.equal(
			await (await landing("tab-2")).text(),
			page("Keto recipes", "B"),
		);
		assert.equal(
			await (await landing("tab-1")).text(),
			page("Keto recipes", "A"),
		);
		assert.equal(
			await (await landing("about")).text(),
			page("Keto recipes", "B"),
		);
	});

	it("keeps a document no shell recorded on the newest earlier shell by activation order, not cache name", async () => {
		const harness = setup();
		const { network, device } = harness;
		await deploy(harness, B);
		await deploy(harness, A);
		device.open("tab-1", "/recipes/");
		const latest = await deploy(harness, C);

		network.setOnline(false);
		const landing = await respond(latest, "/recipes/", {
			client: "tab-1",
			accept: "text/html",
		});
		assert.equal(await landing.text(), page("Keto recipes", "A"));
	});

	it("answers version requests, activates only for the release a page asks for, and ignores other senders", async () => {
		const { device } = setup();
		const worker = device.worker(A);
		const tab = device.open("tab-1", "/recipes/");
		assert.deepEqual(await message(worker, { type: "RECIPE_VERSION" }, tab), [
			{ release: A.release },
		]);
		await message(
			worker,
			{ type: "ACTIVATE_RECIPE_UPDATE", release: B.release },
			tab,
		);
		assert.deepEqual(device.skipped, []);
		await message(
			worker,
			{ type: "ACTIVATE_RECIPE_UPDATE", release: A.release },
			tab,
		);
		assert.deepEqual(device.skipped, ["A"]);

		const outside = device.open("blog", "/blog/");
		assert.deepEqual(
			await message(worker, { type: "RECIPE_VERSION" }, outside),
			[],
		);
		assert.deepEqual(
			await message(worker, { type: "RECIPE_VERSION" }, null),
			[],
		);
		assert.deepEqual(
			await message(
				worker,
				{ type: "RECIPE_VERSION" },
				{
					id: "elsewhere",
					url: "https://example.com/recipes/",
				},
			),
			[],
		);
		assert.deepEqual(device.logged, []);

		const unknown = { type: "PURGE_EVERYTHING" };
		assert.deepEqual(await message(worker, unknown, tab), []);
		assert.deepEqual(
			await message(
				worker,
				{ type: "RECIPE_CLIENT_READY", release: "v2" },
				tab,
			),
			[],
		);
		assert.deepEqual(device.logged, [
			["error", "Recipe worker ignored an unrecognized message.", unknown],
			[
				"error",
				"Recipe worker ignored an unrecognized message.",
				{ type: "RECIPE_CLIENT_READY", release: "v2" },
			],
		]);
	});
});

describe("recipe service worker saved recipes", () => {
	it("saves a recipe atomically and serves its page, runtime, pack and illustration offline", async () => {
		const harness = setup();
		const { network, device } = harness;
		const worker = await deploy(harness, A);
		const tab = device.open("tab-1", "/recipes/tacos/");
		assert.deepEqual(
			parseSaveReply(await save(worker, tab, A.release), {
				id: "tacos",
				release: A.release,
			}),
			{ id: "tacos", release: A.release },
		);
		assert.deepEqual(await listSaved(worker, tab), [
			{
				schemaVersion: 1,
				id: "tacos",
				release: A.release,
				savedAt: SAVED_AT,
				recipe: { id: "tacos", title: "Tacos" },
			},
		]);
		const downloads = network.log.length;
		await save(worker, tab, A.release);
		assert.equal(
			network.log.length,
			downloads,
			"a complete save is not repeated",
		);

		network.setOnline(false);
		const opened = await navigate(worker, "/recipes/tacos/", "doc-1");
		assert.equal(await opened.text(), page("Tacos", "A"));
		device.open("doc-1", "/recipes/tacos/");
		const from = (path: string, options: Fetch = {}) =>
			respond(worker, path, { client: "doc-1", ...options });
		assert.equal(
			await (await from("/_astro/recipe-runtime.A.js")).text(),
			'export const runtime = "A";',
		);
		assert.deepEqual(
			await (
				await from("/recipes/data/packs/tacos.json", { release: A.release })
			).json(),
			{
				schemaVersion: 1,
				releaseId: A.release,
				recipe: { id: "tacos", title: "Tacos" },
			},
		);
		assert.equal(
			await (await from("/recipes/media/tacos-small.webp")).text(),
			"tacos illustration A",
			"every illustration request uses the one saved illustration",
		);
		const markdown = await respond(worker, "/recipes/tacos.md", {
			mode: "navigate",
			resulting: "doc-2",
		});
		assert.equal(await markdown.text(), "# Tacos (A)\n");
		await assert.rejects(
			from("/recipes/data/packs/tacos.json", { release: B.release }),
			/Failed to fetch/u,
			"a pack request for another release never reads this bundle",
		);
		assert.deepEqual(device.logged, []);
	});

	it("refuses saves for another release, an unpublished recipe or a manifest naming another recipe, leaving nothing visible", async () => {
		const harness = setup();
		const { device } = harness;
		const mislabeled = buildDeployment("A", { manifestId: "nachos" });
		const worker = await deploy(harness, mislabeled);
		const tab = device.open("tab-1", "/recipes/tacos/");
		for (const [release, id, cause] of [
			[
				B.release,
				"tacos",
				"Reload this recipe before saving its updated version.",
			],
			[
				A.release,
				"nachos",
				"Reload this recipe before saving its updated version.",
			],
			[A.release, "tacos", "Recipe manifest identity changed during saving."],
		] as const) {
			device.logged.length = 0;
			// biome-ignore lint/performance/noAwaitInLoops: saves of one recipe are serialized anyway.
			const refused = await save(worker, tab, release, id);
			assert.deepEqual(refused, { saved: false, error: SAVE_FAILED });
			assert.throws(() => parseSaveReply(refused, { id, release }), {
				message: SAVE_FAILED,
			});
			const [[level, logged, error] = []] = device.logged;
			assert.equal(level, "error");
			assert.equal(logged, "Recipe save failed in service worker.");
			assert.ok(error instanceof Error);
			assert.equal(error.message, cause);
		}
		assert.deepEqual(await listSaved(worker, tab), []);
		assert.deepEqual(await bundleCaches(device), []);
	});

	it("never lets an interrupted save replace the complete earlier save", async () => {
		const harness = setup();
		const { network, device } = harness;
		const first = await deploy(harness, A);
		const tab = device.open("tab-1", "/recipes/tacos/");
		await save(first, tab, A.release);
		const [savedA] = await bundleCaches(device);

		const updated = await deploy(harness, B);
		const stall = network.stall("/_astro/recipe-runtime.B.js");
		let answered = false;
		const saving = save(updated, tab, B.release).finally(() => {
			answered = true;
		});
		await stall.requested;
		await device.time.advance(14_999);
		assert.equal(answered, false);
		await device.time.advance(1);
		assert.deepEqual(await saving, { saved: false, error: SAVE_FAILED });
		const [[, , error] = []] = device.logged;
		assert.ok(error instanceof Error);
		assert.equal(
			error.message,
			"Recipe snapshot timed out: /_astro/recipe-runtime.B.js",
		);
		assert.deepEqual(await bundleCaches(device), [savedA]);
		assert.deepEqual(
			(await listSaved(updated, tab)).map(({ release }) => release),
			[A.release],
		);

		network.setOnline(false);
		const older = await (
			await navigate(updated, "/recipes/tacos/", "doc-1")
		).text();
		assert.ok(older.includes("Tacos (A)"));
		assert.ok(older.includes(OLDER_VERSION_NOTICE), "an older save says so");
		assert.equal(
			await (
				await respond(updated, "/recipes/tacos.md", {
					mode: "navigate",
					resulting: "doc-2",
				})
			).text(),
			"> This is a saved recipe from an earlier version. Its ingredients and nutrition may differ from the current keto collection. Reconnect and reopen the recipe to check the current version.\n\n# Tacos (A)\n",
		);
	});

	it("after a restart, recovers a saved document's bundle from the registry or its canonical URL", async () => {
		const harness = setup();
		const { network, device } = harness;
		const before = await deploy(harness, A);
		const tab = device.open("tab-1", "/recipes/tacos/");
		await save(before, tab, A.release);
		network.setOnline(false);
		await navigate(before, "/recipes/tacos/", "doc-1");
		device.open("doc-1", "/recipes/tacos/");

		const restarted = device.worker(A);
		for (const client of ["doc-1", "tab-1"]) {
			// biome-ignore lint/performance/noAwaitInLoops: one document at a time keeps failures readable.
			const runtime = await respond(restarted, "/_astro/recipe-runtime.A.js", {
				client,
			});
			assert.equal(await runtime.text(), 'export const runtime = "A";', client);
		}
		// A current shell's document borrows the saved release's deferred tools.
		device.open("tab-2", "/recipes/");
		assert.equal(
			await (
				await respond(restarted, "/_astro/recipe-runtime.A.js", {
					client: "tab-2",
				})
			).text(),
			'export const runtime = "A";',
		);
	});

	it("verifies the saved-library tools on update once recipes are saved, and serves them offline", async () => {
		const harness = setup();
		const { network, device } = harness;
		const first = await deploy(harness, A);
		await save(first, device.open("tab-1", "/recipes/tacos/"), A.release);
		const downloads = network.log.length;
		const updated = await deploy(harness, B);
		assert.deepEqual(
			network.log
				.slice(downloads)
				.map(({ path }) => path)
				.toSorted(),
			[
				"/_astro/app.B.js",
				"/_astro/saved-tools.B.js",
				"/recipes.md",
				"/recipes/",
				"/recipes/data/offline/_saved-view.json",
				"/recipes/saved/",
			],
			"the update downloads its shell and tools, and refreshes no saved recipe",
		);

		network.setOnline(false);
		device.open("tab-2", "/recipes/saved/");
		const tools = await respond(updated, "/_astro/saved-tools.B.js", {
			client: "tab-2",
		});
		assert.equal(await tools.text(), 'export const tools = "B";');
	});

	it("sends unsaved offline recipe navigations to the saved library and placeholders the default blog image", async () => {
		const harness = setup();
		const { network } = harness;
		const worker = await deploy(harness, A);
		network.setOnline(false);
		const redirect = await navigate(worker, "/recipes/meals/", "doc-1");
		assert.equal(redirect.status, 302);
		assert.equal(redirect.headers.get("location"), `${ORIGIN}/recipes/saved/`);
		const image = await respond(worker, "/blog/media/default.webp");
		assert.equal(image.headers.get("content-type"), "image/svg+xml");
		assert.equal(
			await image.text(),
			'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
		);
		const head = await respond(worker, "/blog/media/default.webp", {
			method: "HEAD",
		});
		assert.equal(await head.text(), "");
		await assert.rejects(respond(worker, "/_astro/unknown.js"), {
			name: "TypeError",
			message: "Failed to fetch",
		});
	});
});

describe("recipe service worker download verification and configuration", () => {
	const expected = (text: string) => {
		const bytes = new TextEncoder().encode(text);
		return { sha256: sha256(bytes), size: bytes.byteLength };
	};
	const verify = (response: Response | undefined, digest = expected("bytes")) =>
		verifyResponse(
			response,
			"/file.js",
			digest,
			new AbortController().signal,
			subtleSha256(webcrypto.subtle),
		);

	it("returns a verified response with its body unread, and names the file it rejects", async () => {
		const verified = await verify(new Response("bytes"));
		assert.equal(await verified.text(), "bytes");
		for (const [response, rejection] of [
			[undefined, "Recipe snapshot response unavailable: /file.js"],
			[
				new Response("bytes", { status: 404 }),
				"Recipe snapshot response unavailable: /file.js",
			],
			[new Response(null), "Recipe snapshot response unavailable: /file.js"],
			[new Response("byte"), "Recipe snapshot size mismatch: /file.js"],
			[
				new Response("bytes!"),
				"Recipe snapshot exceeds expected size: /file.js",
			],
			[
				new Response("BYTES"),
				"Recipe snapshot integrity check failed: /file.js",
			],
		] as const) {
			// biome-ignore lint/performance/noAwaitInLoops: one response at a time keeps failures readable.
			await assert.rejects(verify(response), { message: rejection });
		}
	});

	it("stops reading as soon as the download is aborted", async () => {
		const controller = new AbortController();
		const stopped = new Error("Recipe snapshot timed out: /file.js");
		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				stream.enqueue(new TextEncoder().encode("by"));
			},
		});
		const reading = verifyResponse(
			new Response(body),
			"/file.js",
			expected("bytes"),
			controller.signal,
			subtleSha256(webcrypto.subtle),
		);
		controller.abort(stopped);
		await assert.rejects(reading, (error) => error === stopped);
	});

	it("revives the build's configuration and rejects any value the build cannot write", () => {
		const config = parseWorkerConfig(A.config);
		assert.equal(config.cache, A.cache);
		assert.equal(config.release, A.release);
		assert.deepEqual(
			[...config.assets.keys()],
			["/recipes/", "/recipes/saved/", "/recipes.md", "/_astro/app.A.js"],
		);
		const valid = A.config;
		const digest = { sha256: "0".repeat(64), size: 1 };
		for (const [change, rejection] of [
			[{ cache: OWNERSHIP_CACHE }, /names no shell cache/u],
			[{ cache: "recipe-saved-registry-v1" }, /names no shell cache/u],
			[{ release: "main" }, /names no release/u],
			[
				{ assets: [["/a.js", { ...digest, sha256: "XYZ" }]] },
				/malformed digest for "\/a\.js"/u,
			],
			[
				{
					assets: [
						["/a.js", digest],
						["/a.js", digest],
					],
				},
				/malformed digest for "\/a\.js"/u,
			],
			[{ assets: [["a.js", digest]] }, /malformed digest for "a\.js"/u],
			[{ assets: { "/a.js": digest } }, /lists no \[path, digest\] pairs/u],
			[{ recipeManifests: { tacos: digest } }, /malformed recipe manifest/u],
			[{ savedView: undefined }, /no saved-view manifest/u],
		] as const) {
			assert.throws(
				() => parseWorkerConfig({ ...valid, ...change }),
				rejection,
			);
		}
		assert.throws(() => parseWorkerConfig(null), /names no shell cache/u);
	});
});
