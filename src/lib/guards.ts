// Type guards for decoded JSON. Each checks the whole shape it names, so a
// narrowed value is safe to read without a cast. This module imports nothing,
// so browser, worker, Edge and Node-run code can all depend on it.

type Guard<T> = (value: unknown) => value is T;

/** A JSON object: not null and not an array. */
export const isRecord = (
	value: unknown,
): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON object's fields, or none when the value is not an object. */
export const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
	isRecord(value) ? value : {};

export const isString = (value: unknown): value is string =>
	typeof value === "string";

export const isBoolean = (value: unknown): value is boolean =>
	typeof value === "boolean";

export const isFiniteNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

export const isInteger = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value);

export const isArrayOf = <T>(
	value: unknown,
	guard: Guard<T>,
): value is readonly T[] =>
	Array.isArray(value) && value.every((item: unknown) => guard(item));

export const isRecordOf = <T>(
	value: unknown,
	guard: Guard<T>,
): value is Readonly<Record<string, T>> =>
	isRecord(value) && Object.values(value).every(guard);
