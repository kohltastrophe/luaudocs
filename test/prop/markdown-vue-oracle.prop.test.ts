/**
 * Property-based tests for Families F1 & F7: real VitePress + `@vue/compiler-sfc`
 * differential oracle for emitted docs, markup rewrites, whitespace handling,
 * code spans, anchor parity, XSS safety, and linear escaping performance
 * (INV-02, INV-06, INV-21, INV-22, INV-24).
 */
import MarkdownIt from "markdown-it";
import { createMarkdownRenderer } from "vitepress";
import { compileTemplate } from "vue/compiler-sfc";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { emitDocsFromJson } from "../../src/render";
import { escapeProseGenerics, stripFrontmatter } from "../../src/markdown";
import { inlineHighlightPlugin } from "../../templates/runtime/inline-highlight";
import {
	codeSpan,
	installMarkupRule,
	isSafeHref,
	rewriteMarkup,
	splitFences,
} from "../../templates/runtime/markup";
import { relayLinks } from "../../templates/runtime/signature-links";
import { whitespacePlugin } from "../../templates/runtime/whitespace";
import { makeTempDirFactory, modelJson, testConfig, testMod, testProp } from "../helpers";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);
const tempDir = makeTempDirFactory("luaudocs-pbt-vue-");

let renderVitepress: (markdown: string) => Promise<{ html: string; links: string[] }>;

beforeAll(async () => {
	const md = await createMarkdownRenderer(tempDir(), {}, "/repo/");
	installMarkupRule(md, {});
	inlineHighlightPlugin(md, () => undefined);
	whitespacePlugin(md);
	relayLinks(md);
	renderVitepress = async (markdown: string) => {
		const env: { links?: string[] } & Record<string, unknown> = {
			path: "/api/Mod.md",
			relativePath: "api/Mod.md",
			cleanUrls: true,
		};
		const html = await md.renderAsync(stripFrontmatter(markdown), env);
		return { html, links: env.links ?? [] };
	};
});

function compileVue(html: string): { errors: string[]; code: string } {
	const result = compileTemplate({
		source: `<div>${html}</div>`,
		filename: "Mod.md",
		id: "pbt-mod",
	});
	return { errors: result.errors.map(String), code: result.code };
}

function extractHeadingIds(html: string): string[] {
	return [...html.matchAll(/<h[1-6]\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]!);
}

function extractHrefs(html: string): string[] {
	return [...html.matchAll(/\bhref="([^"]*)"/gi)].map((m) => m[1]!);
}

describe("F1 & F7: real VitePress + Vue SFC differential oracle", () => {
	it("emitted docs with prose mustaches, unattached generics, void HTML tags, and Frame/Tabs labels compile with 0 Vue errors and 0 live {{}} evaluation (INV-02, INV-21)", async () => {
		const prosePieceArb = fc.constantFrom(
			"Plain prose sentence.",
			"Returns table {{ [string]: number }} safely.",
			"Mustache {{ 1 + 1 }} must not execute.",
			"Accepts <Key> or <T>(x: T) -> T generic callback.",
			"Array<input> and Map<string, Array<number>> types.",
			"Inline `{{ [string]: number }}` stays code.",
			"```luau\nlocal x: {{ [string]: number }} = {}\n```",
			'<Frame label="A -> B {{ 1 + 1 }}">\n\nInside frame.\n\n</Frame>',
			'<Frame label="Outer">\n\n<Frame label="Inner">\n\nNested body.\n\n</Frame>\n\n</Frame>',
			'<Tabs>\n<TabItem value="a" label="x > 0 {{ 2 + 2 }}">\n\nTab body.\n\n</TabItem>\n</Tabs>',
		);

		await fc.assert(
			fc.asyncProperty(
				fc.array(prosePieceArb, { minLength: 1, maxLength: 3 }),
				async (pieces) => {
					const doc = pieces.join("\n\n");
					const emitted = emitDocsFromJson(
						modelJson([
							testMod("src/init.luau", "Mod", {
								doc,
								members: [
									testProp("src/init.luau#prop.Mod.State", "State", ["number"]),
								],
							}),
						]),
						testConfig(),
					);
					const page = emitted.pages.get("Mod.md")!;
					const { html } = await renderVitepress(page);
					const { errors, code } = compileVue(html);

					// INV-02 & INV-21: zero Vue compiler errors and zero live `_toDisplayString(1 + 1)` / `_toDisplayString(2 + 2)`.
					expect(errors).toEqual([]);
					expect(code).not.toMatch(/_toDisplayString\s*\(\s*[12]\s*\+\s*[12]\s*\)/);
					// No live void `<input>` element injected from `Array<input>` (excluding VitePress `<Tabs>` radio inputs).
					expect(html).not.toMatch(/<input(?![^>]*type="radio")/i);
				},
			),
			{ numRuns: Math.min(NUM_RUNS, 25) },
		);
	});

	it("emitted page anchors match the exact <hN id> DOM produced by VitePress (INV-06)", async () => {
		const proseHeadingArb = fc.constantFrom(
			"## State:foo:bar",
			"## Overview",
			"## `Config` setup",
			"## Alpha:beta:gamma",
			"## foo![Alt](img.png)",
		);
		const propNameArb = fc.constantFrom(
			"Statebar",
			"Overview",
			"Config",
			"Alphagamma",
			"fooalt",
		);

		await fc.assert(
			fc.asyncProperty(proseHeadingArb, propNameArb, async (heading, propName) => {
				const propId = `src/init.luau#prop.Mod.${propName}`;
				const emitted = emitDocsFromJson(
					modelJson([
						testMod("src/init.luau", "Mod", {
							doc: `${heading}\n\nDetails.`,
							members: [testProp(propId, propName, ["number"])],
						}),
					]),
					testConfig(),
				);
				const page = emitted.pages.get("Mod.md")!;
				const predictedAnchor = emitted.pageModels[0]!.anchors[propId];
				expect(predictedAnchor).toBeDefined();

				const { html } = await renderVitepress(page);
				const actualIds = extractHeadingIds(html);
				// INV-06: every predicted anchor must exist verbatim in VitePress's rendered heading IDs.
				expect(actualIds).toContain(predictedAnchor);
			}),
			{ numRuns: Math.min(NUM_RUNS, 25) },
		);
	});

	it("rewriteMarkup preserves fenced code bytes verbatim and resists NUL sentinel collisions (INV-21)", () => {
		const fenceBodyArb = fc
			.string({ minLength: 0, maxLength: 30 })
			.filter((s) => !s.includes("```") && !s.includes("~~~"));
		const proseArb = fc.oneof(
			fc.constant("before \u000099\u0000 after"),
			fc.constant("before \u00000\u0000 after"),
			fc
				.string({ minLength: 0, maxLength: 20 })
				.filter((s) => !s.includes("<") && !s.includes("`") && !s.includes("~")),
		);

		fc.assert(
			fc.property(
				fc.constantFrom("```", "````", "~~~"),
				fenceBodyArb,
				proseArb,
				(fence, body, prose) => {
					const fenceBlock = `${fence}luau\n${body}\n${fence}`;
					const md = `<Frame label="Demo">\n\n${prose}\n\n${fenceBlock}\n\n</Frame>`;
					const out = rewriteMarkup(md);

					// Fenced code bytes must survive byte-for-byte.
					expect(out).toContain(fenceBlock);
					// NUL sentinel must never leak `"undefined"` or duplicate the fence into prose.
					if (prose.includes("\u000099\u0000")) {
						expect(out).not.toContain("before undefined after");
					}
					// splitFences invariant: rejoining chunks reconstructs the exact original string.
					expect(splitFences(md).join("")).toBe(md);
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("codeSpan round-trips through CommonMark without stripping intentional outer spaces on multiline input (B56)", () => {
		const md = new MarkdownIt();
		const textArb = fc.oneof(
			fc.constant(" a\nb\nc "),
			fc.constant(" `x` "),
			fc
				.string({ minLength: 1, maxLength: 20 })
				.filter((s) => !s.includes("\r") && !/\n\s*\n/.test(s)),
		);

		fc.assert(
			fc.property(textArb, (raw) => {
				const span = codeSpan(raw);
				const tokens = md.parseInline(span, {});
				const codeTok = tokens[0]?.children?.find((tok) => tok.type === "code_inline");
				expect(codeTok).toBeDefined();
				// CommonMark normalizes line endings to spaces in inline code; outer spaces must remain intact.
				const expected = raw.replace(/\n/g, " ");
				expect(codeTok!.content).toBe(expected);
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("whitespacePlugin preserves newlines inside nested <pre><textarea> tags (INV-22)", () => {
		const md = new MarkdownIt({ html: true });
		whitespacePlugin(md);

		fc.assert(
			fc.property(
				fc.constantFrom("alpha", "beta", "gamma"),
				fc.constantFrom("line2", "after", "tail"),
				(inner, line2) => {
					const html = md.render(`a <pre><textarea>${inner}</textarea>\n${line2}</pre>`);
					expect(html).toContain(`</textarea>\n${line2}</pre>`);
				},
			),
			{ numRuns: Math.min(NUM_RUNS, 20) },
		);
	});

	it("rejects javascript:/vbscript:/data: URLs even with ASCII control-char obfuscation (B52)", async () => {
		const schemeArb = fc.constantFrom("javascript:", "vbscript:", "data:", "JaVaScRiPt:");
		const ctrlArb = fc.array(fc.constantFrom("\t", "\n", "\r", "\u0000", "\u0007", " "), {
			minLength: 0,
			maxLength: 3,
		});

		await fc.assert(
			fc.asyncProperty(schemeArb, ctrlArb, async (scheme, ctrls) => {
				const obfuscated =
					ctrls.join("") +
					scheme.slice(0, 4) +
					ctrls.join("") +
					scheme.slice(4) +
					"alert(1)";
				expect(isSafeHref(obfuscated)).toBe(false);

				const md = `<Frame label="Click" link="${obfuscated.replace(/"/g, "")}">\n\nBody.\n\n</Frame>`;
				const { html } = await renderVitepress(md);
				for (const href of extractHrefs(html)) {
					expect(isSafeHref(href)).toBe(true);
				}
			}),
			{ numRuns: Math.min(NUM_RUNS, 30) },
		);
	});

	it("escapeProseGenerics scales linearly without quadratic blowup (INV-24)", () => {
		const sample = (n: number) => {
			const input = "x<a>".repeat(n);
			const t0 = performance.now();
			const out = escapeProseGenerics(input);
			return { ms: performance.now() - t0, out };
		};
		// Warm up JIT.
		sample(200);
		const big = sample(10000);
		expect(big.out).toContain("\\<a\\>");
		// Linear escaping of 40KB stays well under 250ms even on slow CI runners with coverage;
		// quadratic regex scanning takes seconds.
		expect(big.ms).toBeLessThan(250);
	});
});
