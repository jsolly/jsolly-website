// The recipe service worker. The build bundles a generated module whose one
// call, `startRecipeWorker(<config>)`, starts it for that build's snapshot;
// its routing, persisted records and messages live in the modules under worker/.
import { savedVersionResponse } from "../../src/components/recipes/saved-version-notice.ts";
import { fieldsOf, isInteger } from "../../src/lib/guards.ts";
import {
	type AssetDigest,
	type AssetDigests,
	parseRecipeManifest,
	parseSavedViewManifest,
	parseWorkerConfig,
} from "./worker/config.ts";
import {
	parseWorkerMessage,
	type SavedListing,
	type WorkerReply,
} from "./worker/messages.ts";
import {
	NETWORK_ONLY_PREFIXES,
	offlineFallback,
	routeRequest,
} from "./worker/routing.ts";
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
} from "./worker/saved-registry.ts";
import {
	activatedSnapshot,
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
	RECORD_PATHS,
	type Retained,
	type SnapshotRecord,
} from "./worker/snapshots.ts";
import { verifyResponse } from "./worker/verify.ts";

declare const self: ServiceWorkerGlobalScope;

/** One static routing rule (Chromium's `InstallEvent.addRoutes`). */
interface RouterRule {
	readonly condition: { readonly urlPattern: URLPattern };
	readonly source: "network";
}

declare global {
	interface ExtendableEvent {
		/** Static routing, where the browser has it: routes matching requests before the worker starts. */
		readonly addRoutes?: (rules: readonly RouterRule[]) => Promise<void>;
	}
}

/** How long one file download may take before its snapshot or save fails. */
const DOWNLOAD_TIMEOUT_MS = 15_000;
/** How many files a snapshot downloads at once. */
const DOWNLOAD_LANES = 8;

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

/** Answers a page's request on the `MessagePort` it transferred, if any. */
const answer = (port: MessagePort | undefined, reply: WorkerReply) => {
	port?.postMessage(reply);
};

/** Starts the worker for the build's `serialized` config; throws for a malformed config. */
export function startRecipeWorker(serialized: unknown): void {
	const config = parseWorkerConfig(serialized);
	const { origin } = self.location;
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
		store: Cache,
		key: string,
		parse: (value: unknown) => Value,
	): Promise<Value | undefined> {
		const response = await store.match(key);
		if (!response) return undefined;
		const value: unknown = await response.json();
		return parse(value);
	}

	const writeRecord = async (store: Cache, key: string, value: object) =>
		store.put(key, Response.json(value));

	const inScope = (client: Client) => {
		const url = new URL(client.url);
		return url.origin === origin && url.pathname.startsWith("/recipes/");
	};

	/** Every same-origin window client, controlled or not. */
	const windows = () =>
		self.clients.matchAll({ type: "window", includeUncontrolled: true });

	const liveClients = async () =>
		new Set((await windows()).map(({ id }) => id));

	/** Runs `run` with a signal that aborts with `timeout` once a download has taken too long. */
	async function withDeadline<Result>(
		timeout: string,
		run: (signal: AbortSignal) => Promise<Result>,
	): Promise<Result> {
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(new Error(timeout)),
			DOWNLOAD_TIMEOUT_MS,
		);
		try {
			return await run(controller.signal);
		} finally {
			clearTimeout(timer);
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

	const identityOf = (store: Cache) =>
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
		navigator.locks.request(OWNERSHIP_LOCK, run);

	// Downloads.

	/**
	 * Downloads every file in `digests` into `store`, or with `reuse` verifies
	 * the copies `store` already holds. The first failure aborts the rest; every
	 * download settles before the failure is thrown, so a caller can delete or
	 * retry the store safely.
	 */
	async function populate(
		store: Cache,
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
			const timer = setTimeout(
				() => controller.abort(new Error(`Recipe snapshot timed out: ${path}`)),
				DOWNLOAD_TIMEOUT_MS,
			);
			let response: Response | undefined;
			try {
				const snapshot = request(path);
				response = reuse
					? await store.match(snapshot)
					: await fetch(snapshot, {
							signal: controller.signal,
							cache: "no-store",
						});
				const verified = await verifyResponse(
					response,
					path,
					expected,
					controller.signal,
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
				clearTimeout(timer);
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
				cached ?? (await fetch(key, { cache: "no-store", signal })),
				descriptor.path,
				descriptor,
				signal,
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
		navigator.locks.request(REGISTRY_LOCK, async () => {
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
	async function readPack(store: Cache, id: string) {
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
		const name = bundleCache(release, id, crypto.randomUUID());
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
				savedAt: Date.now(),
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
		await navigator.locks.request(name, async () => {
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
		input: FetchEvent,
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
			const client = await self.clients.get(input.clientId);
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
			console.error("Could not persist saved recipe client ownership.", error);
		}
	}

	// Lifecycle.

	async function install(): Promise<void> {
		const token = crypto.randomUUID();
		const reuse = await withOwnership(async () => {
			const current = await ownership();
			const store = await caches.open(config.cache);
			const identity = await identityOf(store);
			// A shell that already activated is reused as it is.
			const reused = identity?.active === true;
			if (reused && identity.release !== config.release)
				throw new Error("Recipe cache identity mismatch");
			// The newest activated shell owns new documents when none is recorded.
			const active = current.active ?? (await snapshots()).at(-1)?.name ?? null;
			await saveOwnership({
				active,
				pending: { cache: config.cache, token },
			});
			await writeRecord(store, keys.identity, {
				...identity,
				release: config.release,
				active: reused,
				token,
			});
			return reused;
		});
		try {
			await populate(await caches.open(config.cache), reuse, config.assets);
			await prepareSavedView();
			await withOwnership(async () => {
				if ((await ownership()).pending?.token !== token)
					throw new Error("Recipe installation was superseded");
			});
		} catch (error) {
			// Release the pending slot unless a later installation has taken it,
			// deleting only a fresh download no document owns.
			await withOwnership(async () => {
				const owners = await ownership();
				if (owners.pending?.token !== token) return;
				await saveOwnership({ ...owners, pending: null });
				if (!reuse && owners.active !== config.cache)
					await caches.delete(config.cache);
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
			const open = (await windows()).filter(inScope);
			// Activation generations carry ownership forward even through rollbacks.
			const mappings = new Map<string, string>();
			for (const { name } of previous) {
				// biome-ignore lint/performance/noAwaitInLoops: later shells' records override earlier ones.
				const retained = await retainedIn(name);
				for (const [client, shell] of Object.entries(retained.clients))
					mappings.set(client, shell);
			}
			// Each open recipe document keeps the shell it loaded: its earlier
			// mapping when one shell recorded it, otherwise the newest earlier shell.
			const fallback = previous.at(-1)?.name;
			const retained: Retained = {
				clients:
					fallback === undefined
						? {}
						: Object.fromEntries(
								open.map(({ id }) => [id, mappings.get(id) ?? fallback]),
							),
				caches: previous.map(({ name }) => name),
			};
			const generation =
				Math.max(
					current.generation ?? 0,
					...previous.map((snapshot) => snapshot.generation),
					0,
				) + 1;
			await writeRecord(store, keys.identity, {
				release: config.release,
				active: true,
				generation,
				...(current.token === undefined ? {} : { token: current.token }),
			});
			if (open.length > 0 && retained.caches.length > 0)
				await writeRecord(store, keys.retained, retained);
			await saveOwnership({
				active: config.cache,
				pending:
					owners.pending?.token === current.token ? null : owners.pending,
			});
		});
		await self.clients.claim();
	}

	/** Records that `client` loaded `release`'s shell, releasing earlier shells nobody needs. */
	const clientReady = (client: Client, release: string) =>
		withOwnership(async () => {
			const owners = await ownership();
			// A queued message in the previous worker cannot retire the new worker.
			if (owners.active !== config.cache) return;
			// The current release needs no earlier shell; an earlier one keeps its own.
			const retained = await retainedIn(config.cache);
			const clients = new Map(Object.entries(retained.clients));
			if (release === config.release) clients.delete(client.id);
			else {
				const owner = (await snapshots()).find(
					(snapshot) => snapshot.release === release,
				)?.name;
				if (owner !== undefined) clients.set(client.id, owner);
			}
			// Closed documents drop out, and shells no open document or pending
			// installation needs stop being retained.
			const live = await liveClients();
			const kept = [...clients].filter(([id]) => live.has(id));
			const needed = new Set(kept.map(([, shell]) => shell));
			if (owners.pending) needed.add(owners.pending.cache);
			const next: Retained = {
				clients: Object.fromEntries(kept),
				caches: retained.caches.filter((name) => needed.has(name)),
			};
			const store = await caches.open(config.cache);
			if (next.caches.length > 0) await writeRecord(store, keys.retained, next);
			else await store.delete(keys.retained);
		});

	function message(
		data: unknown,
		source: Client | null,
		reply: MessagePort | undefined,
	): Promise<void> | undefined {
		if (!source || !inScope(source)) return undefined;
		const parsed = parseWorkerMessage(data);
		if (!parsed) {
			console.error("Recipe worker ignored an unrecognized message.", data);
			return undefined;
		}
		switch (parsed.type) {
			case "SAVE_RECIPE":
				return navigator.locks
					.request(saveLock(parsed.id), () =>
						saveRecipe(parsed.id, parsed.release),
					)
					.then(
						(entry) => {
							answer(reply, {
								saved: true,
								id: entry.id,
								release: entry.release,
							});
						},
						(error: unknown) => {
							console.error("Recipe save failed in service worker.", error);
							answer(reply, { saved: false, error: SAVE_FAILED });
						},
					);
			case "LIST_SAVED_RECIPES":
				return listSaved().then(
					(recipes) => {
						answer(reply, { recipes });
					},
					(error: unknown) => {
						console.error(
							"Saved recipes read failed in service worker.",
							error,
						);
						answer(reply, { error: "Saved recipes could not be read." });
					},
				);
			case "RECIPE_VERSION":
				answer(reply, { release: config.release });
				return undefined;
			case "ACTIVATE_RECIPE_UPDATE":
				// A page that loaded another release asks for a different update.
				return parsed.release === config.release
					? self.skipWaiting()
					: undefined;
			case "RECIPE_CLIENT_READY":
				return clientReady(source, parsed.release);
			default:
				return parsed satisfies never;
		}
	}

	async function serve(input: FetchEvent, key: string): Promise<Response> {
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
				response = await fetch(input.request);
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

	function respond(input: FetchEvent): Promise<Response> | null {
		const { request: fetched } = input;
		const route = routeRequest(fetched, config.assets);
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

	self.addEventListener("install", (event) => {
		event.waitUntil(
			(async () => {
				// Returning from fetch still starts a stopped worker. Route the live
				// browse data directly to the network so it cannot restart a worker
				// being replaced.
				await event.addRoutes?.(
					NETWORK_ONLY_PREFIXES.map((prefix) => ({
						condition: {
							urlPattern: new URLPattern({
								pathname: `${prefix}*`,
								baseURL: origin,
							}),
						},
						source: "network",
					})),
				);
				await install();
			})(),
		);
	});
	self.addEventListener("activate", (event) => {
		event.waitUntil(activate());
	});
	self.addEventListener("message", (event) => {
		const { source } = event;
		const client =
			source instanceof Client && source.type === "window" ? source : null;
		const data: unknown = event.data;
		const settled = message(data, client, event.ports[0]);
		if (settled !== undefined) event.waitUntil(settled);
	});
	self.addEventListener("fetch", (event) => {
		const response = respond(event);
		if (response !== null) event.respondWith(response);
	});
}
