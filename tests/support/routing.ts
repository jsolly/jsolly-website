// Reading the router's decisions as a client would see them.
import type { Routing } from "../../src/lib/edge-routing.ts";
import type { DeploymentEnv } from "../../src/lib/site-router.ts";

/** A production deployment that is not in maintenance. */
export const PRODUCTION: DeploymentEnv = {
	VERCEL_ENV: "production",
	MAINTENANCE_MODE: "false",
};

/** The headers the client receives from the router, whichever way the request goes. */
export function sentHeaders(routing: Routing): Headers {
	return routing.kind === "respond"
		? routing.response.headers
		: new Headers(routing.headers);
}

/** The router's own response; a continuation or rewrite fails, naming what the router decided. */
export function ownResponse(routing: Routing): Response {
	if (routing.kind !== "respond") {
		throw new Error(
			`The router decided to ${routing.kind} instead of answering itself.`,
		);
	}
	return routing.response;
}
