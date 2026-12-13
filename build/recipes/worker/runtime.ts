// The recipe worker's imperative shell. Every effect it has goes through the
// `WorkerPorts` it is handed: the service-worker entry binds them to its global
// scope, and tests bind in-memory stores. The decisions themselves live in the
// pure modules beside it.
import { fieldsOf, isInteger } from "../../../src/components/recipes/guards.ts";
import { savedVersionResponse } from "../../../src/components/recipes/saved-version-notice.ts";
import type { Clock, Logger, Timers } from "../../../src/lib/ports.ts";
import {
	type AssetDigest,
	type AssetDigests,
	parseRecipeManifest,
	parseSavedViewManifest,
	type RecipeWorkerConfig,
} from "./config.ts";
import {
	parseWorkerMessage,
	type ReplyPort,
	type SavedListing,
} from "./messages.ts";
import { offlineFallback, routeRequest } from "./routing.ts";
import {
	bundleCache,
	bundleOwner,
	EMPTY_REGISTRY,
	parseRegistry,
	REGISTRY_CACHE,
	REGISTRY_LOCK,
	REGISTRY_PATH,
	recipePageId,
	type SavedEntry,
	type SavedRegistry,
	savedRecipe,
	savedToolsCache,
	saveLock,
	sharedBundleReads,
	withDocumentOwner,
	withSavedRecipe,
} from "./saved-registry.ts";
import {
	abandonInstall,
	activatedSnapshot,
	activateSnapshots,
	inActivationOrder,
	isShellCache,
	NO_OWNERSHIP,
	NOTHING_RETAINED,
	OWNERSHIP_CACHE,
	OWNERSHIP_LOCK,
	type Ownership,
	parseIdentity,
	parseOwnership,
	parseRetained,
	planInstall,
	RECORD_PATHS,
	type Retained,
	retainClient,
	type SnapshotRecord,
} from "./snapshots.ts";
import { type Sha256, verifyResponse } from "./verify.ts";

/** How long one file download may take before its snapshot or save fails. */
const DOWNLOAD_TIMEOUT_MS = 15_000;
/** How many files a snapshot downloads at once. */
const DOWNLOAD_LANES = 8;

/** The cache operations the worker uses; `Cache` satisfies it. */
export interface SnapshotStore {
	match(request: RequestInfo | URL): Promise<Response | undefined>;
	put(request: RequestInfo | URL, response: Response): Promise<void>;
	delete(request: RequestInfo | URL): Promise<boolean>;
}

/** Named stores; a worker's `caches` (`CacheStorage`) satisfies it. */
export interface SnapshotStorage {
	open(name: string): Promise<SnapshotStore>;
	has(name: string): Promise<boolean>;
	delete(name: string): Promise<boolean>;
	keys(): Promise<readonly string[]>;
}

/** Exclusive Web Locks by name, as `navigator.locks` grants them. */
export interface Locks {
	request<Result>(
		name: string,
		run: () => Promise<Result>,
	): Promise<Awaited<Result>>;
}

/** A window client: a document the worker may control. */
export interface ClientRef {
	readonly id: string;
	readonly url: string;
}

/** The worker's view of its clients. */
interface WorkerClients {
	/** Every same-origin window client, controlled or not. */
	matchAll(): Promise<readonly ClientRef[]>;
	get(id: string): Promise<ClientRef | undefined>;
	/** Become the controller of every client in scope. */
	claim(): Promise<void>;
}

/** The parts of a page's request the worker reads; a `Request` has them all. */
export interface PageRequest {
	readonly method: string;
	readonly url: string;
	readonly mode: RequestMode;
	readonly headers: Pick<Headers, "get">;
}

/** A worker's effects. `Page` is the request type its fetch events carry: `Request` in a browser. */
export interface WorkerPorts<Page extends PageRequest = Request> {
	/** The worker's own origin. */
	readonly origin: string;
	readonly caches: SnapshotStorage;
	/** The network: the worker's own snapshot downloads, and page requests it cannot answer. */
	readonly fetch: (
		request: Request | Page,
		init?: RequestInit,
	) => Promise<Response>;
	readonly locks: Locks;
	readonly clients: WorkerClients;
	/** Activate this worker once it is waiting. */
	readonly skipWaiting: () => Promise<void>;
	readonly clock: Clock;
	/** A fresh unique id, as `crypto.randomUUID()` returns. */
	readonly uuid: () => string;
	readonly timers: Timers;
	readonly sha256: Sha256;
	readonly diagnostics: Pick<Logger, "error">;
}

/** The parts of a fetch event the worker answers from. */
interface FetchInput<Page extends PageRequest = Request> {
	readonly request: Page;
	/** The requesting document's client id; empty for a navigation. */
	readonly clientId: string;
	/** The client id a navigation's document will have; empty otherwise. */
	readonly resultingClientId: string;
}

export interface RecipeWorker<Page extends PageRequest = Request> {
	/** Downloads and verifies this release's shell; rejects, leaving the active shell untouched, when it cannot. */
	install(): Promise<void>;
	/** Makes this release's shell the owner, retaining earlier shells for open documents, then claims clients. */
	activate(): Promise<void>;
	/** Handles a page's message; the promise (if any) settles once the worker has acted on it. */
	message(
		data: unknown,
		source: ClientRef | null,
		reply: ReplyPort | undefined,
	): Promise<void> | undefined;
	/** The response to a fetch, or null to leave it to the browser. */
	respond(input: FetchInput<Page>): Promise<Response> | null;
}

const SAVE_FAILED =
	"This recipe could not be saved offline. Reconnect and reopen it to retry.";
const NOT_ACCEPTABLE =
	"Not Acceptable. This resource is available as text/html or text/markdown.";
const PLACEHOLDER_IMAGE =
	'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
const SAVED_LIBRARY = "/recipes/saved/";

/** A snapshot file's request: credential-free, with the Accept its representation needs. */
function snapshotRequest(origin: string, path: string): Request {
	const accept = path.endsWith("/")
		? "text/html"
		: path.endsWith(".md")
			? "text/markdown"
			: "*/*";
	return new Request(new URL(path, origin), {
		credentials: "omit",
		headers: { accept },
	});
}

/** The same response without its body, for a HEAD request. */
const headOf = (response: Response): Response =>
	new Response(null, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});

export function createRecipeWorker<Page extends PageRequest = Request>(
	config: RecipeWorkerConfig,
	ports: WorkerPorts<Page>,
): RecipeWorker<Page> {
	const { caches, locks, clients, timers, diagnostics, origin } = ports;
	const request = (path: string) => snapshotRequest(origin, path);
	const recordKey = (path: string) => new URL(path, origin).href;
	const keys = {
		identity: recordKey(RECORD_PATHS.identity),
		retained: recordKey(RECORD_PATHS.retained),
		ownership: recordKey(RECORD_PATHS.ownership),
		registry: recordKey(REGISTRY_PATH),
	};
	// The bundle each saved document this worker instance served loaded. The
	// registry persists the same ownership for after a restart.
	const servedBundles = new Map<string, SavedEntry>();

	async function readRecord<Value>(
		store: SnapshotStore,
		key: string,
		parse: (value: unknown) => Value,
	): Promise<Value | undefined> {
		const response = await store.match(key);
		if (!response) return undefined;
		const value: unknown = await response.json();
		return parse(value);
	}

	const writeRecord = async (
		store: SnapshotStore,
		key: string,
		value: object,
	) => store.put(key, Response.json(value));

	const inScope = (client: ClientRef) => {
		const url = new URL(client.url);
		return url.origin === origin && url.pathname.startsWith("/recipes/");
	};

	const liveClients = async () =>
		new Set((await clients.matchAll()).map(({ id }) => id));

	/** Runs `run` with a signal that aborts with `timeout` once a download has taken too long. */
	async function withDeadline<Result>(
		timeout: string,
		run: (signal: AbortSignal) => Promise<Result>,
	): Promise<Result> {
		const controller = new AbortController();
		const cancel = timers.after(DOWNLOAD_TIMEOUT_MS, () =>
			controller.abort(new Error(timeout)),
		);
		try {
			return await run(controller.signal);
		} finally {
			cancel();
		}
	}

	// Ownership and shell records.

	const ownership = async (): Promise<Ownership> =>
		(await readRecord(
			await caches.open(OWNERSHIP_CACHE),
			keys.ownership,
			parseOwnership,
		)) ?? NO_OWNERSHIP;

	const saveOwnership = async (value: Ownership) =>
		writeRecord(await caches.open(OWNERSHIP_CACHE), keys.ownership, value);

	const identityOf = (store: SnapshotStore) =>
		readRecord(store, keys.identity, parseIdentity);

	const retainedIn = async (shell: string): Promise<Retained> =>
		(await readRecord(
			await caches.open(shell),
			keys.retained,
			parseRetained,
		)) ?? NOTHING_RETAINED;

	/** Shell caches other than this release's and `except`. */
	const otherShells = async (except?: string) =>
		(await caches.keys()).filter(
			(name) => isShellCache(name) && name !== config.cache && name !== except,
		);

	/** Earlier activated shells, oldest first. */
	async function snapshots(): Promise<readonly SnapshotRecord[]> {
		const records = await Promise.all(
			(await otherShells()).map(async (name) =>
				activatedSnapshot(name, await identityOf(await caches.open(name))),
			),
		);
		return inActivationOrder(records.filter((record) => record !== null));
	}

	const withOwnership = <Result>(run: () => Promise<Result>) =>
		locks.request(OWNERSHIP_LOCK, run);

	// Downloads.

	/**
	 * Downloads every file in `digests` into `store`, or with `reuse` verifies
	 * the copies `store` already holds. The first failure aborts the rest; every
	 * download settles before the failure is thrown, so a caller can delete or
	 * retry the store safely.
	 */
	async function populate(
		store: SnapshotStore,
		reuse: boolean,
		digests: AssetDigests,
	): Promise<void> {
		const queue = [...digests];
		const batch = new AbortController();
		const failures: unknown[] = [];

		async function download(path: string, expected: AssetDigest) {
			const controller = new AbortController();
			const abort = () => controller.abort(failures[0]);
			batch.signal.addEventListener("abort", abort, { once: true });
			const cancel = timers.after(DOWNLOAD_TIMEOUT_MS, () =>
				controller.abort(new Error(`Recipe snapshot timed out: ${path}`)),
			);
			let response: Response | undefined;
			try {
				const snapshot = request(path);
				response = reuse
					? await store.match(snapshot)
					: await ports.fetch(snapshot, {
							signal: controller.signal,
							cache: "no-store",
						});
				const verified = await verifyResponse(
					response,
					path,
					expected,
					controller.signal,
					ports.sha256,
				);
				controller.signal.throwIfAborted();
				if (!reuse) await store.put(snapshot, verified);
			} catch (error) {
				failures.push(error);
				batch.abort();
				controller.abort(error);
				void response?.body?.cancel().catch(() => {
					/* Cancellation can race an already closed stream. */
				});
				throw error;
			} finally {
				cancel();
				batch.signal.removeEventListener("abort", abort);
			}
		}

		async function lane(): Promise<void> {
			for (
				let next = queue.shift();
				next !== undefined && !batch.signal.aborted;
				next = queue.shift()
			) {
				// biome-ignore lint/performance/noAwaitInLoops: each lane downloads its files in turn; the lanes bound concurrency.
				await download(...next);
			}
		}

		await Promise.allSettled(
			Array.from({ length: Math.min(DOWNLOAD_LANES, queue.length) }, lane),
		);
		if (failures.length > 0) throw failures[0];
	}

	/** The manifest at `descriptor`, fetched with the deadline and verified; resolves to its response and parsed JSON. */
	const downloadManifest = (
		descriptor: { readonly path: string } & AssetDigest,
		timeout: string,
		cached: Response | undefined,
	) =>
		withDeadline(timeout, async (signal) => {
			const key = request(descriptor.path);
			const response = await verifyResponse(
				cached ?? (await ports.fetch(key, { cache: "no-store", signal })),
				descriptor.path,
				descriptor,
				signal,
				ports.sha256,
			);
			const value: unknown = await response.clone().json();
			return { key, response, value };
		});

	// Saved recipes.

	async function registry(): Promise<SavedRegistry> {
		if (!(await caches.has(REGISTRY_CACHE))) return EMPTY_REGISTRY;
		return (
			(await readRecord(
				await caches.open(REGISTRY_CACHE),
				keys.registry,
				parseRegistry,
			)) ?? EMPTY_REGISTRY
		);
	}

	const updateRegistry = (change: (value: SavedRegistry) => SavedRegistry) =>
		locks.request(REGISTRY_LOCK, async () => {
			const next = change(await registry());
			await writeRecord(await caches.open(REGISTRY_CACHE), keys.registry, next);
		});

	/** Whether `entry`'s bundle still holds every file it saved. */
	async function complete(entry: SavedEntry): Promise<boolean> {
		if (!(await caches.has(entry.cache))) return false;
		const store = await caches.open(entry.cache);
		const found = await Promise.all(
			entry.paths.map(
				async (path) => (await store.match(request(path))) !== undefined,
			),
		);
		return found.every(Boolean);
	}

	/** The fields of recipe `id`'s detail pack in `store`, if it holds one. */
	async function readPack(store: SnapshotStore, id: string) {
		const response = await store.match(
			request(`/recipes/data/packs/${id}.json`),
		);
		if (!response) return;
		const value: unknown = await response.json();
		return fieldsOf(value);
	}

	async function saveRecipe(id: string, release: string): Promise<SavedEntry> {
		const existing = savedRecipe(await registry(), id);
		if (existing?.release === release && (await complete(existing)))
			return existing;
		const descriptor = Object.hasOwn(config.recipeManifests, id)
			? config.recipeManifests[id]
			: undefined;
		if (release !== config.release || descriptor === undefined)
			throw new Error("Reload this recipe before saving its updated version.");
		const name = bundleCache(release, id, ports.uuid());
		try {
			const store = await caches.open(name);
			const { key, response, value } = await downloadManifest(
				descriptor,
				"Recipe manifest download timed out",
				undefined,
			);
			const manifest = parseRecipeManifest(value);
			if (manifest.id !== id || manifest.release !== config.release)
				throw new Error("Recipe manifest identity changed during saving.");
			await store.put(key, response);
			await populate(store, false, manifest.assets);
			const { releaseId, recipe } = (await readPack(store, id)) ?? {};
			const { id: packed } = fieldsOf(recipe);
			if (releaseId !== config.release || packed !== id)
				throw new Error(
					"Recipe data changed during saving. Reconnect and reopen it.",
				);
			const entry: SavedEntry = {
				id,
				release,
				cache: name,
				savedAt: ports.clock.now(),
				...(manifest.image === undefined ? {} : { image: manifest.image }),
				imagePaths: manifest.imagePaths,
				paths: [descriptor.path, ...manifest.assets.keys()],
			};
			await updateRegistry((saved) => withSavedRecipe(saved, entry));
			return entry;
		} catch (error) {
			await caches.delete(name);
			throw error;
		}
	}

	async function listSaved(): Promise<readonly SavedListing[]> {
		const listings = await Promise.all(
			Object.values((await registry()).recipes).map(async (entry) => {
				if (!(await complete(entry))) return null;
				const store = await caches.open(entry.cache);
				const [html, markdown, pack] = await Promise.all([
					store.match(request(`/recipes/${entry.id}/`)),
					store.match(request(`/recipes/${entry.id}.md`)),
					readPack(store, entry.id),
				]);
				if (!html || !markdown || !pack) return null;
				const { schemaVersion, recipe } = pack;
				if (!isInteger(schemaVersion))
					throw new TypeError(
						`Saved recipe ${entry.id} has a pack without a schema version.`,
					);
				const listing: SavedListing = {
					schemaVersion,
					id: entry.id,
					release: entry.release,
					savedAt: entry.savedAt,
					recipe,
				};
				return listing;
			}),
		);
		return listings.filter((listing) => listing !== null);
	}

	// Once recipes are saved, an update verifies its own deferred saved-library
	// tools without refreshing any recipe. The manifest is written last, so an
	// interrupted tools download is never readable.
	async function prepareSavedView(): Promise<void> {
		if ((await listSaved()).length === 0) return;
		const name = savedToolsCache(config.cache);
		await locks.request(name, async () => {
			const store = await caches.open(name);
			const previous = await store.match(request(config.savedView.path));
			try {
				const { key, response, value } = await downloadManifest(
					config.savedView,
					"Saved view download timed out",
					previous,
				);
				const manifest = parseSavedViewManifest(value);
				if (manifest.release !== config.release)
					throw new Error("Saved view belongs to another release.");
				await populate(store, previous !== undefined, manifest.assets);
				if (!previous) await store.put(key, response);
			} catch (error) {
				if (!previous) await caches.delete(name);
				throw error;
			}
		});
	}

	async function savedViewResponse(shell: string, key: string) {
		const name = savedToolsCache(shell);
		if (!(await caches.has(name))) return;
		const store = await caches.open(name);
		if (!(await store.match(request(config.savedView.path)))) return;
		return store.match(request(key));
	}

	/** The release of the shell document `client` loaded. */
	async function documentRelease(client: string): Promise<string> {
		const { clients: shells } = await retainedIn(config.cache);
		const shell = Object.hasOwn(shells, client) ? shells[client] : undefined;
		const identity =
			shell === undefined
				? undefined
				: await identityOf(await caches.open(shell));
		return identity?.release ?? config.release;
	}

	/** Where a saved document's subresource or an offline navigation reads `key`, if any saved bundle holds it. */
	async function savedResponse(
		input: FetchInput<Page>,
		key: string,
	): Promise<Response | undefined> {
		const saved = await registry();
		const navigation = input.request.mode === "navigate";
		let owner = bundleOwner({
			registry: saved,
			key,
			navigation,
			client: input.clientId,
			served: servedBundles.get(input.clientId),
		});
		if (!owner && !navigation && input.clientId) {
			// Storage can be full while a saved document is still readable. Its
			// canonical URL recovers ownership after a worker restart; hashed
			// runtime paths and the pack's release header prevent cross-release data.
			const client = await clients.get(input.clientId);
			owner =
				client &&
				savedRecipe(saved, recipePageId(new URL(client.url).pathname));
		}
		if (!owner) {
			// A current shell can load a saved recipe's deferred cooking tools,
			// only from bundles of its own release; older recipes open their own page.
			const reads = sharedBundleReads(
				saved,
				key,
				await documentRelease(input.clientId),
			);
			for (const { cache, path } of reads) {
				// biome-ignore lint/performance/noAwaitInLoops: stop at the first bundle that holds the file.
				const response = await (await caches.open(cache)).match(request(path));
				if (response) return response;
			}
			return undefined;
		}
		if (navigation && !(await complete(owner))) return undefined;
		const expected = input.request.headers.get("X-Recipe-Release");
		if (expected && expected !== owner.release) return undefined;
		const store = await caches.open(owner.cache);
		const response =
			(await store.match(request(key))) ??
			(key.startsWith("/recipes/media/") && owner.image !== undefined
				? await store.match(request(owner.image))
				: undefined);
		if (!response) return undefined;
		if (navigation && input.resultingClientId)
			await recordDocumentOwner(input.resultingClientId, owner);
		return savedVersionResponse(response, owner.release, config.release, key);
	}

	async function recordDocumentOwner(client: string, owner: SavedEntry) {
		servedBundles.set(client, owner);
		try {
			const live = await liveClients();
			live.add(client);
			await updateRegistry((value) =>
				withDocumentOwner(value, client, owner, live),
			);
		} catch (error) {
			// A full disk must not make a complete saved recipe unreadable:
			// canonical-URL recovery needs no storage write.
			diagnostics.error(
				"Could not persist saved recipe client ownership.",
				error,
			);
		}
	}

	// Lifecycle.

	async function install(): Promise<void> {
		const token = ports.uuid();
		const reuse = await withOwnership(async () => {
			const current = await ownership();
			const store = await caches.open(config.cache);
			const plan = planInstall({
				ownership: current,
				identity: await identityOf(store),
				latest:
					current.active === null
						? ((await snapshots()).at(-1)?.name ?? null)
						: null,
				cache: config.cache,
				release: config.release,
				token,
			});
			await saveOwnership(plan.ownership);
			await writeRecord(store, keys.identity, plan.identity);
			return plan.reuse;
		});
		try {
			await populate(await caches.open(config.cache), reuse, config.assets);
			await prepareSavedView();
			await withOwnership(async () => {
				if ((await ownership()).pending?.token !== token)
					throw new Error("Recipe installation was superseded");
			});
		} catch (error) {
			await withOwnership(async () => {
				const abandoned = abandonInstall(await ownership(), {
					token,
					cache: config.cache,
					reuse,
				});
				if (!abandoned) return;
				await saveOwnership(abandoned.ownership);
				if (abandoned.discard) await caches.delete(config.cache);
			});
			throw error;
		}
	}

	async function activate(): Promise<void> {
		await withOwnership(async () => {
			const owners = await ownership();
			const store = await caches.open(config.cache);
			const current = await identityOf(store);
			if (!current)
				throw new Error("Recipe shell has no identity to activate.");
			// Installing candidates own their cache until they activate, whatever
			// documents are open; any other unactivated shell is abandoned.
			await Promise.all(
				(await otherShells(owners.pending?.cache)).map(async (name) => {
					const identity = await identityOf(await caches.open(name));
					if (identity?.active !== true) await caches.delete(name);
				}),
			);
			const previous = await snapshots();
			const open = (await clients.matchAll()).filter(inScope);
			// Activation generations carry ownership forward even through rollbacks.
			const mappings = new Map<string, string>();
			for (const { name } of previous) {
				// biome-ignore lint/performance/noAwaitInLoops: later shells' records override earlier ones.
				const retained = await retainedIn(name);
				for (const [client, shell] of Object.entries(retained.clients))
					mappings.set(client, shell);
			}
			const plan = activateSnapshots({
				ownership: owners,
				current,
				previous,
				mappings,
				clients: open.map(({ id }) => id),
				cache: config.cache,
				release: config.release,
			});
			await writeRecord(store, keys.identity, plan.identity);
			if (plan.retained) await writeRecord(store, keys.retained, plan.retained);
			await saveOwnership(plan.ownership);
		});
		await clients.claim();
	}

	/** Records that `client` loaded `release`'s shell, releasing earlier shells nobody needs. */
	const clientReady = (client: ClientRef, release: string) =>
		withOwnership(async () => {
			const owners = await ownership();
			// A queued message in the previous worker cannot retire the new worker.
			if (owners.active !== config.cache) return;
			const next = retainClient({
				retained: await retainedIn(config.cache),
				client: client.id,
				release,
				current: config.release,
				snapshots: release === config.release ? [] : await snapshots(),
				live: await liveClients(),
				pending: owners.pending?.cache ?? null,
			});
			const store = await caches.open(config.cache);
			if (next.caches.length > 0) await writeRecord(store, keys.retained, next);
			else await store.delete(keys.retained);
		});

	function message(
		data: unknown,
		source: ClientRef | null,
		reply: ReplyPort | undefined,
	): Promise<void> | undefined {
		if (!source || !inScope(source)) return undefined;
		const parsed = parseWorkerMessage(data);
		if (!parsed) {
			diagnostics.error("Recipe worker ignored an unrecognized message.", data);
			return undefined;
		}
		switch (parsed.type) {
			case "SAVE_RECIPE":
				return locks
					.request(saveLock(parsed.id), () =>
						saveRecipe(parsed.id, parsed.release),
					)
					.then(
						(entry) => {
							reply?.postMessage({
								saved: true,
								id: entry.id,
								release: entry.release,
							});
						},
						(error: unknown) => {
							diagnostics.error("Recipe save failed in service worker.", error);
							reply?.postMessage({ saved: false, error: SAVE_FAILED });
						},
					);
			case "LIST_SAVED_RECIPES":
				return listSaved().then(
					(recipes) => {
						reply?.postMessage({ recipes });
					},
					(error: unknown) => {
						diagnostics.error(
							"Saved recipes read failed in service worker.",
							error,
						);
						reply?.postMessage({ error: "Saved recipes could not be read." });
					},
				);
			case "RECIPE_VERSION":
				reply?.postMessage({ release: config.release });
				return undefined;
			case "ACTIVATE_RECIPE_UPDATE":
				// A page that loaded another release asks for a different update.
				return parsed.release === config.release
					? ports.skipWaiting()
					: undefined;
			case "RECIPE_CLIENT_READY":
				return clientReady(source, parsed.release);
			default:
				return parsed satisfies never;
		}
	}

	async function serve(
		input: FetchInput<Page>,
		key: string,
	): Promise<Response> {
		const navigation = input.request.mode === "navigate";
		let response = navigation ? undefined : await savedResponse(input, key);
		if (!response) {
			const { clients: shells } = await retainedIn(config.cache);
			const retained =
				!navigation && Object.hasOwn(shells, input.clientId)
					? shells[input.clientId]
					: undefined;
			const shell = retained ?? config.cache;
			if (retained !== undefined || config.assets.has(key))
				response = await (await caches.open(shell)).match(request(key));
			if (!response && !navigation)
				response = await savedViewResponse(shell, key);
		}
		if (!response) {
			try {
				response = await ports.fetch(input.request);
			} catch (error) {
				response = await savedResponse(input, key);
				if (!response) {
					const fallback = offlineFallback(key, navigation);
					if (fallback === "saved-library")
						return Response.redirect(new URL(SAVED_LIBRARY, origin), 302);
					if (fallback === "placeholder-image")
						response = new Response(PLACEHOLDER_IMAGE, {
							headers: { "content-type": "image/svg+xml" },
						});
					else throw error;
				}
			}
		}
		return input.request.method === "HEAD" ? headOf(response) : response;
	}

	function respond(input: FetchInput<Page>): Promise<Response> | null {
		const { request: fetched } = input;
		const route = routeRequest(
			{
				method: fetched.method,
				url: new URL(fetched.url),
				mode: fetched.mode,
				accept: fetched.headers.get("accept"),
			},
			{ origin, assets: config.assets },
		);
		switch (route.kind) {
			case "network":
				return null;
			case "not-acceptable":
				return Promise.resolve(
					new Response(fetched.method === "HEAD" ? null : NOT_ACCEPTABLE, {
						status: 406,
						headers: {
							"content-type": "text/plain; charset=utf-8",
							vary: "Accept",
						},
					}),
				);
			case "snapshot":
				return serve(input, route.key);
			default:
				return route satisfies never;
		}
	}

	return { install, activate, message, respond };
}
