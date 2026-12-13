// All participating tabs finish their browse responses before an outgoing
// worker is retired. A new browse request waits until activation is verified.
const RECIPE_BROWSE_LOCK = "recipe-browse-activation";

/** The Web Locks a tab coordinates through: its window's `navigator.locks`. */
export type Locks = Pick<LockManager, "request">;

/** Runs a browse `operation` alongside other browses, never during an activation. */
export const withRecipeBrowse = <Result>(
	locks: Locks,
	signal: AbortSignal,
	operation: () => Promise<Result>,
): Promise<Result> =>
	locks.request(RECIPE_BROWSE_LOCK, { mode: "shared", signal }, operation);

/** Runs an activation `operation` once every tab's browse has finished. */
export const withRecipeActivation = <Result>(
	locks: Locks,
	operation: () => Promise<Result>,
): Promise<Result> => locks.request(RECIPE_BROWSE_LOCK, operation);
