// The blog's posts as their files declare them: slug, title, draft switch
// and times, read with the same PagesCMS parser the site uses.
import { postFrontmatter } from "../../src/lib/blog/post-loader.ts";
import { postSchema } from "../../src/lib/blog/schemas.ts";
import { ROOT } from "./built-site.ts";

const facts = postSchema.pick({
	slug: true,
	title: true,
	draft: true,
	published: true,
	updated: true,
});

export interface PostFacts {
	readonly slug: string;
	readonly title: string;
	readonly draft: boolean;
	readonly published: Date;
	readonly updated: Date;
}

export async function readPosts(): Promise<readonly PostFacts[]> {
	return (await postFrontmatter(ROOT)).map(({ file, data }) => {
		const parsed = facts.safeParse(data);
		if (!parsed.success) throw new Error(`${file}: ${parsed.error.message}`);
		return parsed.data;
	});
}
