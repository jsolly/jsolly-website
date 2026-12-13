// App-shell snapshots: each release installs into its own cache, and complete
// earlier shells stay read-only while a document that loaded them is still
// open. Installed workers in the wild read and write these names and record
// shapes, so they are a contract across releases: never rename them.
//
// Every function here decides from plain records; the worker runtime reads
// and writes them under the ownership Web Lock.
import {
	fieldsOf,
	isArrayOf,
	isBoolean,
	isInteger,
	isRecordOf,
	isString,
} from "../../../src/components/recipes/guards.ts";

/** Every release shell cache starts with this prefix. */
export const SHELL_PREFIX = "recipe-pages-pwa-";
/** The cache holding the ownership record; it is never a shell. */
export const OWNERSHIP_CACHE = `${SHELL_PREFIX}ownership`;
/** The Web Lock serializing installation, activation and client handoffs. */
export const OWNERSHIP_LOCK = `${SHELL_PREFIX}snapshot-ownership`;
/** Request paths of the records a shell cache and the ownership cache hold. */
export const RECORD_PATHS = {
	identity: "/recipes/__snapshot_identity__",
	retained: "/recipes/__previous_snapshot_clients__",
	ownership: "/recipes/__snapshot_owners__",
} as const;

/** Whether `name` names a release shell (and not the ownership cache). */
export const isShellCache = (name: string): boolean =>
	name.startsWith(SHELL_PREFIX) && name !== OWNERSHIP_CACHE;

/** An installation in progress: its shell cache and the token naming that attempt. */
interface PendingInstall {
	readonly cache: string;
	readonly token: string;
}

/** Which shell serves new documents, and which installation may replace it. */
export interface Ownership {
	readonly active: string | null;
	readonly pending: PendingInstall | null;
}

export const NO_OWNERSHIP: Ownership = { active: null, pending: null };

/** What a shell cache records about itself. */
export interface SnapshotIdentity {
	readonly release: string;
	/** Whether the shell completed activation; only active shells serve retained documents. */
	readonly active: boolean;
	/** The installation attempt that wrote the shell. */
	readonly token?: string;
	/** Activation order, carried across rollbacks; absent before the first activation. */
	readonly generation?: number;
}

/** An activated shell, ordered by the generation it activated in. */
export interface SnapshotRecord {
	readonly name: string;
	readonly release: string;
	readonly generation: number;
}

/** Documents still open on earlier shells: client id → shell cache, and the shells kept for them. */
export interface Retained {
	readonly clients: Readonly<Record<string, string>>;
	readonly caches: readonly string[];
}

export const NOTHING_RETAINED: Retained = { clients: {}, caches: [] };

const malformed = (record: string) =>
	new TypeError(`The recipe worker's ${record} record is malformed.`);

const isPendingInstall = (value: unknown): value is PendingInstall => {
	const { cache, token } = fieldsOf(value);
	return isString(cache) && isString(token);
};

export function parseOwnership(value: unknown): Ownership {
	const { active, pending } = fieldsOf(value);
	if (
		!(active === null || isString(active)) ||
		!(pending === null || isPendingInstall(pending))
	)
		throw malformed("snapshot ownership");
	return { active, pending };
}

export function parseIdentity(value: unknown): SnapshotIdentity {
	const { release, active, token, generation } = fieldsOf(value);
	if (
		!isString(release) ||
		!isBoolean(active) ||
		!(token === undefined || isString(token)) ||
		!(generation === undefined || isInteger(generation))
	)
		throw malformed("snapshot identity");
	return {
		release,
		active,
		...(token === undefined ? {} : { token }),
		...(generation === undefined ? {} : { generation }),
	};
}

export function parseRetained(value: unknown): Retained {
	const { clients, caches } = fieldsOf(value);
	if (!isRecordOf(clients, isString) || !isArrayOf(caches, isString))
		throw malformed("retained clients");
	return { clients, caches };
}

/** The shell `name` as an activation-ordered record, or null while it has not activated. */
export const activatedSnapshot = (
	name: string,
	identity: SnapshotIdentity | undefined,
): SnapshotRecord | null =>
	identity?.active === true
		? { name, release: identity.release, generation: identity.generation ?? 0 }
		: null;

/** `records` in activation order, oldest first. */
export const inActivationOrder = (
	records: readonly SnapshotRecord[],
): readonly SnapshotRecord[] =>
	records.toSorted((first, second) => first.generation - second.generation);

/**
 * Claims the pending slot for installation `token` of shell `cache`. A shell
 * that already activated is reused as it is, and must belong to `release`;
 * `latest` (the newest activated shell) becomes the owner when none is recorded.
 */
export function planInstall({
	ownership,
	identity,
	latest,
	cache,
	release,
	token,
}: {
	readonly ownership: Ownership;
	readonly identity: SnapshotIdentity | undefined;
	readonly latest: string | null;
	readonly cache: string;
	readonly release: string;
	readonly token: string;
}): {
	readonly ownership: Ownership;
	readonly identity: SnapshotIdentity;
	readonly reuse: boolean;
} {
	const reuse = identity?.active === true;
	if (reuse && identity.release !== release)
		throw new Error("Recipe cache identity mismatch");
	return {
		ownership: {
			active: ownership.active ?? latest,
			pending: { cache, token },
		},
		identity: { ...identity, release, active: reuse, token },
		reuse,
	};
}

/**
 * Releases the pending slot after installation `token` failed, or null when a
 * later installation has already taken it. `discard` says whether the failed
 * shell cache must be deleted: only a fresh download no document owns.
 */
export function abandonInstall(
	ownership: Ownership,
	{
		token,
		cache,
		reuse,
	}: {
		readonly token: string;
		readonly cache: string;
		readonly reuse: boolean;
	},
): { readonly ownership: Ownership; readonly discard: boolean } | null {
	if (ownership.pending?.token !== token) return null;
	return {
		ownership: { ...ownership, pending: null },
		discard: !reuse && ownership.active !== cache,
	};
}

/**
 * Activates shell `cache`. Each open recipe document keeps the shell it
 * loaded: its earlier mapping when one shell recorded it, otherwise the newest
 * earlier shell. `retained` is null when nothing needs keeping.
 */
export function activateSnapshots({
	ownership,
	current,
	previous,
	mappings,
	clients,
	cache,
	release,
}: {
	readonly ownership: Ownership;
	readonly current: SnapshotIdentity;
	/** Earlier activated shells, oldest first. */
	readonly previous: readonly SnapshotRecord[];
	/** Client id → shell, merged from the earlier shells' records in activation order. */
	readonly mappings: ReadonlyMap<string, string>;
	/** Ids of the open recipe documents. */
	readonly clients: readonly string[];
	readonly cache: string;
	readonly release: string;
}): {
	readonly ownership: Ownership;
	readonly identity: SnapshotIdentity;
	readonly retained: Retained | null;
} {
	const fallback = previous.at(-1)?.name;
	const retained: Retained = {
		clients:
			fallback === undefined
				? {}
				: Object.fromEntries(
						clients.map((id) => [id, mappings.get(id) ?? fallback]),
					),
		caches: previous.map(({ name }) => name),
	};
	const generation =
		Math.max(
			current.generation ?? 0,
			...previous.map((snapshot) => snapshot.generation),
			0,
		) + 1;
	return {
		ownership: {
			active: cache,
			pending:
				ownership.pending?.token === current.token ? null : ownership.pending,
		},
		identity: {
			release,
			active: true,
			generation,
			...(current.token === undefined ? {} : { token: current.token }),
		},
		retained:
			clients.length > 0 && retained.caches.length > 0 ? retained : null,
	};
}

/**
 * The retained record once document `client` reports the release it loaded:
 * the current release needs no earlier shell, an earlier one keeps its shell.
 * Closed documents drop out, and shells no open document or pending
 * installation needs stop being retained. Empty `caches` means delete it.
 */
export function retainClient({
	retained,
	client,
	release,
	current,
	snapshots,
	live,
	pending,
}: {
	readonly retained: Retained;
	readonly client: string;
	readonly release: string;
	readonly current: string;
	readonly snapshots: readonly SnapshotRecord[];
	readonly live: ReadonlySet<string>;
	readonly pending: string | null;
}): Retained {
	const owner = snapshots.find(
		(snapshot) => snapshot.release === release,
	)?.name;
	const clients = new Map(Object.entries(retained.clients));
	if (release === current) clients.delete(client);
	else if (owner !== undefined) clients.set(client, owner);
	const kept = [...clients].filter(([id]) => live.has(id));
	const needed = new Set(kept.map(([, shell]) => shell));
	if (pending !== null) needed.add(pending);
	return {
		clients: Object.fromEntries(kept),
		caches: retained.caches.filter((name) => needed.has(name)),
	};
}
