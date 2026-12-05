import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getPostBySlug } from "~/lib/blog.server";
import { BlogMarkdown } from "../BlogMarkdown";

function anchorTags(html: string, hrefPrefix: string): string[] {
	return [...html.matchAll(/<a\s[^>]*>/g)]
		.map((match) => match[0])
		.filter((tag) => tag.includes(`href="${hrefPrefix}`));
}

describe("BlogMarkdown", () => {
	it("marks Supadata referral links as sponsored", () => {
		const html = renderToStaticMarkup(
			<BlogMarkdown content={"Powered by [Supadata](https://supadata.ai/r/CV6VH62R)."} />,
		);
		const tags = anchorTags(html, "https://supadata.ai/r/");
		expect(tags).toHaveLength(1);
		expect(tags[0]).toContain('href="https://supadata.ai/r/CV6VH62R"');
		expect(tags[0]).toMatch(/rel="[^"]*sponsored[^"]*"/);
		expect(tags[0]).toContain('target="_blank"');
	});

	it("does not mark ordinary links as sponsored", () => {
		const html = renderToStaticMarkup(
			<BlogMarkdown content={"See the [web app](https://ration.mayutic.com)."} />,
		);
		const tags = anchorTags(html, "https://ration.mayutic.com");
		expect(tags).toHaveLength(1);
		expect(tags[0]).not.toMatch(/rel="[^"]*sponsored[^"]*"/);
	});

	it("adds rel containing sponsored on every Supadata referral link in the import-recipe-from-video post", () => {
		const post = getPostBySlug("import-recipe-from-video");
		expect(post).not.toBeNull();
		const html = renderToStaticMarkup(<BlogMarkdown content={post?.content ?? ""} />);
		const tags = anchorTags(html, "https://supadata.ai/r/");
		expect(tags.length).toBeGreaterThanOrEqual(2);
		for (const tag of tags) {
			expect(tag).toMatch(/rel="[^"]*sponsored[^"]*"/);
		}
	});
});
