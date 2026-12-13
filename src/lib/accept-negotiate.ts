/**
 * RFC 9110 Accept negotiation for HTML vs Markdown (acceptmarkdown.com).
 * Edge-safe: no Node APIs.
 */

const PRODUCES = ["text/html", "text/markdown"] as const;
type ProducedType = (typeof PRODUCES)[number];

interface AcceptEntry {
	readonly type: string;
	readonly q: number;
	readonly specificity: number;
}

function parseAccept(header: string): AcceptEntry[] {
	return header.split(",").map((raw) => {
		const parts = raw
			.trim()
			.split(";")
			.map((s) => s.trim());
		const type = (parts[0] ?? "").toLowerCase();
		let q = 1;
		for (const param of parts.slice(1)) {
			const [name, value] = param.split("=").map((s) => s.trim());
			if (name === "q") {
				const parsed = Number(value);
				if (!Number.isNaN(parsed)) q = Math.max(0, Math.min(1, parsed));
			}
		}
		const specificity = type === "*/*" ? 0 : type.endsWith("/*") ? 1 : 2;
		return { type, q, specificity };
	});
}

function matches(entry: AcceptEntry, candidate: string): boolean {
	if (entry.type === "*/*") return true;
	if (entry.type.endsWith("/*")) {
		return candidate.startsWith(entry.type.slice(0, -1));
	}
	return entry.type === candidate;
}

/** Best produced type, or null when every candidate is rejected / unmatched. */
export function preferredType(header: string | null): ProducedType | null {
	if (header === null || header.trim() === "") return PRODUCES[0];
	const entries = parseAccept(header);

	let best: ProducedType | null = null;
	let bestQ = -1;
	let bestPosition = Number.POSITIVE_INFINITY;

	for (const candidate of PRODUCES) {
		let matched: AcceptEntry | null = null;
		let matchedPosition = Number.POSITIVE_INFINITY;
		for (const [position, entry] of entries.entries()) {
			if (!matches(entry, candidate)) continue;
			if (
				matched === null ||
				entry.specificity > matched.specificity ||
				(entry.specificity === matched.specificity &&
					position < matchedPosition)
			) {
				matched = entry;
				matchedPosition = position;
			}
		}
		if (matched === null || matched.q <= 0) continue;
		if (
			matched.q > bestQ ||
			(matched.q === bestQ && matchedPosition < bestPosition)
		) {
			bestQ = matched.q;
			bestPosition = matchedPosition;
			best = candidate;
		}
	}

	return best;
}

const MARKDOWN_EXT_RE = /\.md$/iu;
// A file extension in the last path segment. Every file other than a `.md`
// sibling is static: the middleware never negotiates or 406s it.
const FILE_EXT_RE = /\.[^./]+$/u;
const TRAILING_SLASHES_RE = /\/+$/u;
const MARKDOWN_SIBLING_RE = /\.md(?:\/+)?$/iu;

const STATIC_DATA_PREFIX = "/recipes/data/";
function routeKey(pathname: string): string {
	return pathname.replace(TRAILING_SLASHES_RE, "") || "/";
}

/**
 * Request paths arrive percent-encoded (`/blog/caf%C3%A9/`, `/blog/c%2B%2B/`),
 * while the route manifest lists the decoded paths Astro built. Each segment is
 * decoded fully, reserved characters included; a malformed escape stays raw.
 */
function decodedPath(pathname: string): string {
	try {
		return pathname
			.split("/")
			.map((segment) => {
				const decoded = decodeURIComponent(segment);
				return decoded.includes("/") || decoded.includes("\\")
					? segment
					: decoded;
			})
			.join("/");
	} catch {
		return pathname;
	}
}

/**
 * A file under /recipes/data/, served as it is even when it ends in `.md`.
 * An extensionless path there is not a file and keeps the Markdown 404.
 */
function isStaticDataPath(pathname: string): boolean {
	const path = routeKey(pathname);
	return path.startsWith(STATIC_DATA_PREFIX) && FILE_EXT_RE.test(path);
}

/**
 * Whether a request is one of a page URL's negotiated variants: a GET or HEAD
 * (methods are case-sensitive, RFC 9110 section 9.1, and `Request` already
 * upper-cases the standard ones) of a page path or an explicit `.md` sibling.
 */
export function shouldNegotiate(pathname: string, method: string): boolean {
	if (method !== "GET" && method !== "HEAD") return false;
	if (
		pathname.startsWith("/api/") ||
		pathname.startsWith("/_astro/") ||
		pathname.startsWith("/favicons/") ||
		pathname.startsWith("/images/") ||
		pathname.startsWith("/scripts/") ||
		isStaticDataPath(pathname)
	) {
		return false;
	}
	if (MARKDOWN_EXT_RE.test(pathname)) return true;
	if (FILE_EXT_RE.test(pathname)) return false;
	return true;
}

/** An explicit `.md` sibling request (any case, trailing slashes allowed): always Markdown, whatever `Accept` says. */
export function isMarkdownSiblingPath(pathname: string): boolean {
	return MARKDOWN_SIBLING_RE.test(pathname);
}

/** Decoded, case-sensitive page key without a trailing slash or Markdown suffix. */
export function normalizePagePath(pathname: string): string {
	const isMarkdownSibling = isMarkdownSiblingPath(pathname);
	let path = routeKey(decodedPath(pathname));
	if (MARKDOWN_EXT_RE.test(path)) {
		path = routeKey(path.replace(MARKDOWN_EXT_RE, ""));
	}
	return isMarkdownSibling && path === "/index" ? "/" : path;
}

export function markdownSiblingPath(pathname: string): string {
	const key = normalizePagePath(pathname);
	return key === "/" ? "/index.md" : `${key}.md`;
}
