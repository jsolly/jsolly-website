let reporter;
let failureReported = false;

/** Load the transport only when an error occurs; healthy visits send nothing. */
export async function reportError(category, cause) {
	try {
		reporter ??= import("./report-error-client.mjs");
		return (await reporter).reportError(category, cause);
	} catch {
		reporter = undefined;
		if (!failureReported) {
			failureReported = true;
			console.error(
				"Client error reporter could not load; monitoring is unavailable.",
			);
		}
	}
}

export function installErrorReporting(target = window, report = reportError) {
	const runtime = () => void report("client-runtime");
	const asynchronous = () => void report("client-async");
	target.addEventListener("error", runtime);
	target.addEventListener("astro:hydration-error", runtime);
	target.addEventListener("unhandledrejection", asynchronous);
	return () => {
		target.removeEventListener("error", runtime);
		target.removeEventListener("astro:hydration-error", runtime);
		target.removeEventListener("unhandledrejection", asynchronous);
	};
}
