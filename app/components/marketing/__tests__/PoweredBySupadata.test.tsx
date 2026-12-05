import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PoweredBySupadata } from "../PoweredBySupadata";

describe("PoweredBySupadata", () => {
	it("server-renders the sponsored link and both theme badge sources", () => {
		const html = renderToStaticMarkup(<PoweredBySupadata />);
		expect(html).toContain('href="https://supadata.ai/r/CV6VH62R"');
		expect(html).toContain('rel="sponsored noopener"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain(
			"https://supadata.ai/badge/powered-by-supadata-light.svg",
		);
		expect(html).toContain(
			"https://supadata.ai/badge/powered-by-supadata-dark.svg",
		);
	});
});
