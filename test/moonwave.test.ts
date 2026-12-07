/**
 * Unit tests for `convertMdxPage` and `convertInfimaCss` (`src/moonwave.ts`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	collectMoonwavePages,
	convertInfimaCss,
	convertMdxPage,
	convertMoonwave,
	readMoonwave,
} from "../src/moonwave";
import { makeTempDirFactory } from "./helpers";

const mwTempDir = makeTempDirFactory("luaudocs-mw-");

describe("convertMdxPage", () => {
	it.each([
		[
			"drops ESM import/export blocks",
			'import Tabs from "@theme/Tabs";\n\nexport const a = {\n\tv: 1,\n};\n\nProse stays.\n',
			"\n\nProse stays.\n",
		],
		[
			"keeps mid-paragraph line starting with import",
			"The tool can\nimport settings from disk.\n",
			"The tool can\nimport settings from disk.\n",
		],
		[
			"leaves fenced import verbatim",
			'```js\nimport Tabs from "@theme/Tabs";\n```\n',
			'```js\nimport Tabs from "@theme/Tabs";\n```\n',
		],
		[
			"drops import immediately after frontmatter",
			'---\nsidebar_position: 1\n---\nimport Tabs from "@theme/Tabs";\n\n# Title\n',
			"---\nsidebar_position: 1\n---\n\n# Title\n",
		],
		[
			"drops multi-line export spanning a blank line",
			"export const cards = [\n\t{ position: 1 },\n\n\t{ position: 2 },\n];\n\nProse.\n",
			"\nProse.\n",
		],
		[
			"ignores unbalanced brackets inside string literals and JS comments in stripEsm",
			'export const ICON = ":("; // trailing [ (\nexport const BOX = "{" /* { ( */;\n\nProse stays.\n',
			"\nProse stays.\n",
		],
		[
			"rewrites MDX comments (including code spans and -- pairs)",
			"a {/* hidden `foo` */} b\n{/* A --> B */}\n",
			"a <!-- hidden `foo` --> b\n<!-- A - -> B -->\n",
		],
		[
			"rewrites JSX whitespace expressions outside code spans",
			'clicking{" "}\n[here](/docs/setup) or `{" "}`.\n',
			'clicking \n[here](/guide/setup) or `{" "}`.\n',
		],
		[
			"moves /docs/ links to /guide/, renames .mdx targets, and leaves external URLs untouched",
			[
				'Inline [setup](/docs/setup), [next](./advanced.mdx#top), and [t](./s.mdx "Title").',
				'<a href="/docs/intro">intro</a> <img src="/docs/assets/x.png">',
				"[ext](https://example.com/docs/setup.mdx) [cdn](//cdn.example.com/.moonwave/static/logo.png) [mail](mailto:hi@example.com)",
				'<img src="https://cdn.example.com/.moonwave/static/logo.png">',
				"",
				"[ref]: /docs/deep/page",
				"[sibling]: other.mdx",
				"",
			].join("\n"),
			[
				'Inline [setup](/guide/setup), [next](./advanced.md#top), and [t](./s.md "Title").',
				'<a href="/guide/intro">intro</a> <img src="/guide/assets/x.png">',
				"[ext](https://example.com/docs/setup.mdx) [cdn](//cdn.example.com/.moonwave/static/logo.png) [mail](mailto:hi@example.com)",
				'<img src="https://cdn.example.com/.moonwave/static/logo.png">',
				"",
				"[ref]: /guide/deep/page",
				"[sibling]: other.md",
				"",
			].join("\n"),
		],
		[
			"re-roots .moonwave/static/ targets while leaving prose and code mentions intact",
			[
				"![banner](../.moonwave/static/img/banner.png)",
				'<img src="../../.moonwave/static/logo.png">',
				"A `.moonwave/static/` mention stays in .moonwave/static/.",
				"",
			].join("\n"),
			[
				"![banner](/img/banner.png)",
				'<img src="/logo.png">',
				"A `.moonwave/static/` mention stays in .moonwave/static/.",
				"",
			].join("\n"),
		],
		[
			"leaves /docs/ links inside fences verbatim",
			"```md\n[setup](/docs/setup)\n```\n",
			"```md\n[setup](/docs/setup)\n```\n",
		],
		[
			"respells Docusaurus fence attributes on opener lines only",
			'```lua title="init.lua" showLineNumbers {2}\ntitle="x" showLineNumbers\n```\n```lua showLineNumbers={3}\nx\n```\n',
			'```lua:line-numbers [init.lua] {2}\ntitle="x" showLineNumbers\n```\n```lua:line-numbers=3\nx\n```\n',
		],
	])("%s", (_label, input, expected) => {
		expect(convertMdxPage(input).content).toBe(expected);
	});

	it("reports leftover JSX components while ignoring known tags, fences, spans, and comments", () => {
		const { components } = convertMdxPage(
			[
				'<Tabs><TabItem value="a"><TOCInline toc={toc} /></TabItem></Tabs>',
				"A `<BrowserWindow>` span and a <details> tag.",
				"{/* <Hidden /> */}",
				'```jsx\n<Highlight color="red" />\n```',
				"<Columns><TOCInline /></Columns>",
				"",
			].join("\n"),
		);
		expect(components).toEqual(["Columns", "TOCInline"]);
	});
});

describe("convertInfimaCss", () => {
	it("renames known Infima variables and reports unknown ones", () => {
		const { content, leftover } = convertInfimaCss(
			[
				":root {",
				"\t--ifm-color-primary: #123;",
				"\t--ifm-color-primary-dark: #234;",
				"\t--ifm-color-primary-darker: #345;",
				"\t--ifm-color-primary-lightest: #456;",
				"\t--ifm-background-color: #fff;",
				"}",
				'html[data-theme="dark"] .banner { color: red; }',
			].join("\n"),
		);
		expect(content).toContain("--vp-c-brand-1: #123;");
		expect(content).toContain("--vp-c-brand-2: #234;");
		expect(content).toContain("--vp-c-brand-3: #345;");
		expect(content).toContain("--vp-c-bg: #fff;");
		expect(content).toContain("html.dark .banner { color: red; }");
		expect(content).toContain("--ifm-color-primary-lightest: #456;");
		expect(leftover).toEqual(["--ifm-color-primary-lightest"]);
	});

	it("handles JS regex literals, escaped quotes, and nested template expressions inside ESM blocks", () => {
		const mdx = [
			"export const re1 = /[/]/g;",
			"export const re2 = /{/g;",
			'export const re3 = /"/;',
			'export const esc = "a\\"b";',
			"export const tpl = `a ${ { nested: `inner ${1 + 2}` } } b`;",
			"",
			"Prose after ESM survives.",
		].join("\n");
		const { content } = convertMdxPage(mdx);
		expect(content.trim()).toBe("Prose after ESM survives.");
	});

	it("maps single-variant logo.src and skips pages/api while copying non-markdown assets", () => {
		const dir = mwTempDir();
		writeFileSync(
			join(dir, "moonwave.toml"),
			["[navbar.logo]", 'src = "img/logo.svg"', ""].join("\n"),
		);
		const converted = convertMoonwave(readMoonwave(join(dir, "moonwave.toml")));
		expect(converted.configToml).toContain('logo = "/img/logo.svg"');

		mkdirSync(join(dir, "pages", "api"), { recursive: true });
		writeFileSync(join(dir, "pages", "api", "skip.md"), "# Skip\n");
		writeFileSync(join(dir, "pages", "robots.txt"), "User-agent: *\n");
		const collected = collectMoonwavePages(dir);
		expect(collected.files).toContainEqual(expect.objectContaining({ destRel: "robots.txt" }));
		expect(collected.report).toContainEqual(expect.stringContaining("pages/api/skip.md"));
	});
});
