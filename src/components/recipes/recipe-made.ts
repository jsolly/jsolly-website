import { isString } from "../../lib/guards.js";
import { MADE_STORAGE_KEY } from "./constants.js";
import {
	readStoredRecord,
	type StoragePorts,
	StoredRecordError,
} from "./recipe-storage.js";

/**
 * Recipe id → the local calendar date (YYYY-MM-DD) the reader last made it,
 * kept only in this browser's localStorage.
 */
export type MadeRecipes = Readonly<Record<string, string>>;

const ISO_DATE = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u;
const MADE_DATE = new Intl.DateTimeFormat("en-US", {
	month: "short",
	day: "numeric",
	year: "numeric",
});

/** The record's date for `date`: its local calendar date as YYYY-MM-DD. */
export function madeDate(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local date `value` names, or null unless it is a real YYYY-MM-DD date. */
function calendarDate(value: string): Date | null {
	const groups = ISO_DATE.exec(value)?.groups;
	if (!groups) return null;
	const { year, month, day } = groups;
	const date = new Date(Number(year), Number(month) - 1, Number(day));
	// A date that does not exist, such as February 30, rolls over into another.
	// Years before 1000 never round-trip either: Date reads years 0-99 as
	// 1900-1999, and madeDate writes the year without leading zeros.
	return madeDate(date) === value ? date : null;
}

const isMadeDate = (value: unknown): value is string =>
	isString(value) && calendarDate(value) !== null;

/** The stored record's real dates; any other entry is reported and dropped. */
function madeEntries(
	record: Readonly<Record<string, unknown>>,
	{ reportFailure }: StoragePorts,
): [string, string][] {
	const entries = Object.entries(record);
	const made = entries.filter((entry): entry is [string, string] =>
		isMadeDate(entry[1]),
	);
	if (made.length < entries.length)
		reportFailure(
			"recipe-storage-read",
			"Made recipes held marks that are not real dates; those marks were dropped.",
			new StoredRecordError(
				`${MADE_STORAGE_KEY} holds ${entries.length - made.length} invalid dates`,
			),
		);
	return made;
}

/** "Oct 24, 2026" for a stored date, or "" for one that is not a real date. */
export function madeDateLabel(value: string): string {
	const date = calendarDate(value);
	return date ? MADE_DATE.format(date) : "";
}

/** One recipe's stored date, or "" (only the record's own entries count). */
export function madeDateFor(made: MadeRecipes, id: string): string {
	return Object.hasOwn(made, id) ? (made[id] ?? "") : "";
}

/**
 * The saved record. A record that cannot be read is reported and read as no
 * marks; entries that are not real dates are reported and dropped.
 */
export function readMadeRecipes(ports: StoragePorts): MadeRecipes {
	try {
		return Object.fromEntries(
			madeEntries(readStoredRecord(ports.storage, MADE_STORAGE_KEY), ports),
		);
	} catch (error) {
		ports.reportFailure(
			"recipe-storage-read",
			"Made recipes could not be restored; showing none as made.",
			error,
		);
		return {};
	}
}

/**
 * Marks one recipe made on `date`, or clears it when `date` is "", keeping
 * every other recipe's entry. Returns false, leaving storage untouched, for a
 * date that is not a real YYYY-MM-DD date. Returns false and reports a failed
 * save when the browser refuses to read the record (so other marks are never
 * overwritten) or to save it. A malformed record is reported and replaced.
 * Any id is kept as its own entry, even one named like an Object property.
 */
export function writeMadeRecipe(
	id: string,
	date: string,
	ports: StoragePorts,
): boolean {
	if (date !== "" && !isMadeDate(date)) return false;
	const { storage, reportFailure } = ports;
	let made: Map<string, string>;
	try {
		made = new Map(
			madeEntries(readStoredRecord(storage, MADE_STORAGE_KEY), ports),
		);
	} catch (error) {
		if (!(error instanceof StoredRecordError)) {
			reportFailure(
				"recipe-storage-write",
				"Made recipes could not be read, so the mark was not saved; it applies only to this visit.",
				error,
			);
			return false;
		}
		reportFailure(
			"recipe-storage-read",
			"Made recipes were not a JSON object; saving this mark replaced them.",
			error,
		);
		made = new Map();
	}
	if (date) made.set(id, date);
	else made.delete(id);
	try {
		storage.setItem(MADE_STORAGE_KEY, JSON.stringify(Object.fromEntries(made)));
		return true;
	} catch (error) {
		reportFailure(
			"recipe-storage-write",
			"A made recipe could not be saved; the mark applies only to this visit.",
			error,
		);
		return false;
	}
}

/** The page events after which the record may have changed in another tab. */
export interface MadeRecipesPage {
	readonly window: {
		addEventListener(
			type: "storage",
			listener: (event: StorageEvent) => void,
		): void;
		addEventListener(
			type: "pageshow",
			listener: (event: PageTransitionEvent) => void,
		): void;
		removeEventListener(
			type: "storage",
			listener: (event: StorageEvent) => void,
		): void;
		removeEventListener(
			type: "pageshow",
			listener: (event: PageTransitionEvent) => void,
		): void;
	};
	readonly document: {
		readonly visibilityState: DocumentVisibilityState;
		addEventListener(type: "visibilitychange", listener: () => void): void;
		removeEventListener(type: "visibilitychange", listener: () => void): void;
	};
}

/**
 * Calls `onChange` when the record may have changed outside this page: another
 * tab saved it, Back restored this page, or the tab became visible again
 * (possibly on a later day). Returns the cleanup that removes the listeners.
 */
export function watchMadeRecipes(
	onChange: () => void,
	{ window, document }: MadeRecipesPage,
): () => void {
	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key === MADE_STORAGE_KEY) onChange();
	};
	const onPageShow = (event: PageTransitionEvent) => {
		if (event.persisted) onChange();
	};
	const onVisibility = () => {
		if (document.visibilityState === "visible") onChange();
	};
	window.addEventListener("storage", onStorage);
	window.addEventListener("pageshow", onPageShow);
	document.addEventListener("visibilitychange", onVisibility);
	return () => {
		window.removeEventListener("storage", onStorage);
		window.removeEventListener("pageshow", onPageShow);
		document.removeEventListener("visibilitychange", onVisibility);
	};
}
