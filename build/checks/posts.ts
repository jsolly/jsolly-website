// The blog's posts as their files declare them: slug, draft switch and
// updated time, read with the same PagesCMS parser the site uses.
import { postFrontmatter } from "../../src/lib/blog/post-loader.ts";
import { postSchema } from "../../src/lib/blog/schemas.ts";
import { ROOT } from "./built-site.ts";

const facts = postSchema.pick({ slug: true, draft: true, updated: true });

export interface PostFacts {
	readonly slug: string;
	readonly draft: boolean;
	readonly updated: Date;
}

export async function readPosts(): Promise<readonly PostFacts[]> {
	return (await postFrontmatter(ROOT)).map(({ file, data }) => {
		const parsed = facts.safeParse(data);
		if (!parsed.success) throw new Error(`${file}: ${parsed.error.message}`);
		return parsed.data;
	});
}
