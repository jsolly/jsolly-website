// The recipe service worker's entry. The build bundles a generated module
// that calls `startRecipeWorker(self, <config>)`; this binds the worker's
// ports to its global scope and wires its events, and nothing else.
import { parseWorkerConfig } from "./worker/config.ts";
import { NETWORK_ONLY_PREFIXES } from "./worker/routing.ts";
import { type ClientRef, createRecipeWorker } from "./worker/runtime.ts";
import { subtleSha256 } from "./worker/verify.ts";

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

const windowRef = ({ id, url }: Client): ClientRef => ({ id, url });

/** Starts the worker in `scope` for the build's serialized `config`; throws for a malformed config. */
export function startRecipeWorker(
	scope: ServiceWorkerGlobalScope,
	config: unknown,
): void {
	const origin = scope.location.origin;
	const worker = createRecipeWorker(parseWorkerConfig(config), {
		origin,
		caches: scope.caches,
		fetch: (request, init) => scope.fetch(request, init),
		locks: { request: (name, run) => scope.navigator.locks.request(name, run) },
		clients: {
			matchAll: async () =>
				(
					await scope.clients.matchAll({
						type: "window",
						includeUncontrolled: true,
					})
				).map(windowRef),
			get: async (id) => {
				const client = await scope.clients.get(id);
				return client && windowRef(client);
			},
			claim: () => scope.clients.claim(),
		},
		skipWaiting: () => scope.skipWaiting(),
		clock: { now: () => Date.now() },
		uuid: () => scope.crypto.randomUUID(),
		timers: {
			after(delayMs, callback) {
				const timer = scope.setTimeout(callback, delayMs);
				return () => scope.clearTimeout(timer);
			},
		},
		sha256: subtleSha256(scope.crypto.subtle),
		diagnostics: console,
	});

	scope.addEventListener("install", (event) => {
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
				await worker.install();
			})(),
		);
	});
	scope.addEventListener("activate", (event) => {
		event.waitUntil(worker.activate());
	});
	scope.addEventListener("message", (event) => {
		const { source } = event;
		const client =
			source instanceof Client && source.type === "window"
				? windowRef(source)
				: null;
		const data: unknown = event.data;
		const settled = worker.message(data, client, event.ports[0]);
		if (settled !== undefined) event.waitUntil(settled);
	});
	scope.addEventListener("fetch", (event) => {
		const response = worker.respond(event);
		if (response !== null) event.respondWith(response);
	});
}
