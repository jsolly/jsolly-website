const SAVED_VERSION_NOTICE =
	"This is a saved recipe from an earlier version. Its ingredients and nutrition may differ from the current keto collection. Reconnect and reopen the recipe to check the current version.";
const MAIN_OPEN = /<main\b[^>]*>/iu;

/**
 * The copy of saved `response` (at snapshot `path`, saved from `release`) a
 * reader on `currentRelease` sees: an older saved page or Markdown document
 * gains a notice, while the stored bytes and every other response pass through.
 */
export async function savedVersionResponse(
	response: Response,
	release: string,
	currentRelease: string,
	path: string,
): Promise<Response> {
	if (release === currentRelease || !response.ok) return response;
	const markdown = path.endsWith(".md");
	const html = path.endsWith("/");
	if (!markdown && !html) return response;
	const original = await response.clone().text();
	const body = markdown
		? `> ${SAVED_VERSION_NOTICE}\n\n${original}`
		: original.replace(
				MAIN_OPEN,
				(match) =>
					`${match}<aside role="status" data-saved-recipe-version="older"><p>${SAVED_VERSION_NOTICE}</p></aside>`,
			);
	if (body === original) return response;
	const headers = new Headers(response.headers);
	for (const header of ["content-length", "content-encoding", "etag"])
		headers.delete(header);
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
