/** Whether `error` is Node's report that nothing exists at a file path. */
export const isMissingFile = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";
