// App-shell snapshots: each release installs into its own cache, and complete
// earlier shells stay read-only while a document that loaded them is still
// open. Installed workers in the wild read and write these names and record
// shapes, so they are a contract across releases: never rename them.
//
// The worker runtime reads and writes these records under the ownership Web
// Lock.
import {
	fieldsOf,
	isArrayOf,
	isBoolean,
	isInteger,
	isRecordOf,
	isString,
} from "../../../src/lib/guards.ts";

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
