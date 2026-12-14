// Reading the router's decisions as a client would see them.
import type { Routing } from "../../src/lib/edge-routing.ts";

/** The router's own response; a continuation or rewrite fails, naming what the router decided. */
export function ownResponse(routing: Routing): Response {
	if (routing.kind !== "respond") {
		throw new Error(
			`The router decided to ${routing.kind} instead of answering itself.`,
		);
	}
	return routing.response;
}
