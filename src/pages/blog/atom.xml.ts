import type { APIRoute } from "astro";
import { urlMapOf } from "../../../build/blogthedata-redirects.js";
import urlMap from "../../../legacy/blogthedata/url-map.json" with {
	type: "json",
};
import { FEEDS } from "../../lib/blog/constants.js";
import { blogContent } from "../../lib/blog/content.js";
import { atomFeed, legacyFeedIds } from "../../lib/blog/feeds.js";

// The static build drops this Content-Type (vercel.ts sends it in
// production); astro dev needs it, or it serves the feed as text/plain.
export const GET: APIRoute = async ({ site }) => {
	if (!site) {
		throw new Error("blog/atom.xml: set `site` in astro.config.ts");
	}
	const { posts } = await blogContent();
	return new Response(
		atomFeed(posts, site, legacyFeedIds(urlMapOf(urlMap).rows)),
		{
			headers: { "Content-Type": `${FEEDS.atom.type}; charset=utf-8` },
		},
	);
};
