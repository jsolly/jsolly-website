import { createServer } from "node:http";

// Two documents whose axe outcome is known from the WCAG rules themselves: a
// complete landmark page, and the same page with an <img> that has no text
// alternative (axe's image-alt rule, WCAG 1.1.1).
const page = (title: string, body: string) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const DOCUMENTS: ReadonlyMap<string, string> = new Map([
	["/clean/", page("Clean", "<p>Every image here has a text alternative.</p>")],
	["/missing-alt/", page("Missing alt", '<img src="/pixel.png">')],
]);

/** The audit documents being served: where, and how to stop serving them. */
export interface ServedDocuments {
	readonly origin: string;
	readonly close: () => Promise<void>;
}

/** Serves the audit documents at `/clean/` and `/missing-alt/` on a free loopback port. */
export async function serveAuditDocuments(): Promise<ServedDocuments> {
	const server = createServer((request, response) => {
		const html = DOCUMENTS.get(request.url ?? "");
		if (html === undefined) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		response.end(html);
	});
	await new Promise<void>((listening) => {
		server.listen(0, "127.0.0.1", listening);
	});
	const address = server.address();
	if (address === null || typeof address === "string")
		throw new Error("The audit fixture did not bind a TCP port");
	return {
		origin: `http://127.0.0.1:${address.port}`,
		close: () =>
			new Promise<void>((closed, failed) => {
				server.close((error) => (error ? failed(error) : closed()));
			}),
	};
}
