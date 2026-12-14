// The reader's records in browser storage: where they are kept, how a stored
// record is read back, and where a failure to read or write one is reported.

import { isRecord } from "../../lib/guards.js";
import type { KeyValueStore } from "../../lib/ports.js";
import { browserFailureReport, type ReportFailure } from "./recipe-failures.js";

export interface StoragePorts {
	readonly storage: KeyValueStore;
	readonly reportFailure: ReportFailure;
}

/** A stored record that is not a JSON object, so it cannot be read. */
export class StoredRecordError extends Error {
	override readonly name = "StoredRecordError";
}

/**
 * The JSON object stored under `key`, or an empty record when none is stored.
 * Throws StoredRecordError for a value that is not a JSON object, and the
 * store's own error when it refuses to be read.
 */
export function readStoredRecord(
	storage: KeyValueStore,
	key: string,
): Readonly<Record<string, unknown>> {
	const raw = storage.getItem(key);
	if (raw === null) return {};
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (cause) {
		throw new StoredRecordError(`${key} is not JSON`, { cause });
	}
	if (!isRecord(value))
		throw new StoredRecordError(`${key} is not a JSON object`);
	return value;
}

/**
 * Binds one of a window's storage areas. Reading `localStorage` or
 * `sessionStorage` throws where the browser blocks storage, so each call
 * resolves the area and the caller reports what it refuses.
 */
export function browserStoragePorts(
	window: Window & typeof globalThis,
	area: "localStorage" | "sessionStorage",
): StoragePorts {
	return {
		storage: {
			getItem: (key) => window[area].getItem(key),
			setItem: (key, value) => window[area].setItem(key, value),
			removeItem: (key) => window[area].removeItem(key),
		},
		reportFailure: browserFailureReport(window.console),
	};
}
