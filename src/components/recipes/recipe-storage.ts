// The reader's records in browser storage, and how a stored record is read
// back.

import { isRecord } from "../../lib/guards.js";

/** A stored record that is not a JSON object, so it cannot be read. */
export class StoredRecordError extends Error {
	override readonly name = "StoredRecordError";
}

/**
 * The JSON object stored in localStorage under `key`, or an empty record when
 * none is stored. Throws StoredRecordError for a value that is not a JSON
 * object, and the browser's own error where it blocks storage.
 */
export function readStoredRecord(
	key: string,
): Readonly<Record<string, unknown>> {
	const raw = localStorage.getItem(key);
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
