/**
 * Property-based tests for Families F9 & F10: `homeLayoutPage` YAML frontmatter
 * round-trip via real VitePress/gray-matter parser (B48, B57), `convertMdxPage`
 * JS string/comment/regex/fence/URL fidelity (B61), `unzipSingleFile` corrupt
 * buffer safety (B55), `validateConfig` default immutability (B50), and
 * `collectGuides` deterministic ordering across identical titles (INV-19).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMarkdownRenderer } from "vitepress";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_ALIASES, DEFAULT_ENTRIES, validateConfig } from "../../src/config";
import { unzipSingleFile } from "../../src/lute";
import { convertMdxPage } from "../../src/moonwave";
import { collectGuides, homeLayoutPage } from "../../src/site";
import { makeTempDirFactory } from "../helpers";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);
const tempDir = makeTempDirFactory("luaudocs-pbt-config-");

let parseFrontmatter: (page: string) => Record<string, unknown>;

beforeAll(async () => {
	// Use VitePress's real markdown renderer (gray-matter + js-yaml) as our YAML oracle.
	const md = await createMarkdownRenderer(tempDir(), {}, "/");
	parseFrontmatter = (page: string) => {
		const env: { frontmatter?: Record<string, unknown> } = {};
		md.render(page, env);
		return env.frontmatter ?? {};
	};
});

describe("F9: homeLayoutPage YAML round-trip (B48, B57)", () => {
	const trickyYamlStringArb = fc.oneof(
		fc.constantFrom(
			"true",
			"false",
			"null",
			"~",
			"yes",
			"no",
			"42",
			"3.14",
			"0x10",
			"1e5",
			"a: b",
			"#comment",
			"[1, 2]",
			"{a: 1}",
			"- leading",
			"? query",
			"  padded  ",
			"line1\nline2",
			"say \"hi\" & 'bye'",
			"100% @home | > *",
			"",
		),
		fc
			.string({ minLength: 0, maxLength: 30 })
			.filter((s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)),
	);

	it("round-trips every title, tagline, action, and feature string verbatim through VitePress YAML", () => {
		fc.assert(
			fc.property(
				trickyYamlStringArb,
				trickyYamlStringArb,
				trickyYamlStringArb,
				trickyYamlStringArb,
				(title, tagline, actionText, featureTitle) => {
					const page = homeLayoutPage({
						title,
						tagline,
						actions: [{ theme: "brand", text: actionText, link: "/guide/start" }],
						features: [{ title: featureTitle, details: tagline }],
					});
					const fm = parseFrontmatter(page) as {
						layout?: unknown;
						hero?: {
							name?: unknown;
							tagline?: unknown;
							actions?: Array<{ theme?: unknown; text?: unknown; link?: unknown }>;
						};
						features?: Array<{ title?: unknown; details?: unknown }>;
					};

					expect(fm.layout).toBe("home");
					expect(fm.hero?.name).toBe(title);
					expect(fm.hero?.tagline).toBe(tagline);
					expect(fm.hero?.actions?.[0]?.text).toBe(actionText);
					expect(fm.features?.[0]?.title).toBe(featureTitle);
					expect(fm.features?.[0]?.details).toBe(tagline);
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});
});

describe("F10: convertMdxPage JS strings/comments/regexes/fences/URLs (B61)", () => {
	it("preserves fenced code and external URLs verbatim, and preserves prose after ESM statements containing regexes/strings/comments", () => {
		const esmStmtArb = fc.constantFrom(
			'import Foo from "@site/src/Foo";',
			'export const msg = "has { and } inside";',
			"export const comment = 1; // trailing { brace",
			"export const re1 = /{/g;",
			"export const re2 = /[/]/;",
			'export const re3 = /"/;',
		);
		const urlArb = fc.constantFrom(
			"https://example.com/a/b",
			"http://localhost:3000/test",
			"//cdn.example.com/asset.png",
			"mailto:docs@example.com",
		);

		fc.assert(
			fc.property(esmStmtArb, urlArb, (esm, url) => {
				const fence = "```luau\n-- [Keep](/unchanged)\nlocal x = 1\n```";
				const mdx = `${esm}\n\nProse after ESM with [Ext](${url}).\n\n${fence}\n`;
				const { content } = convertMdxPage(mdx);

				// Fences and external URLs must stay byte-identical.
				expect(content).toContain(fence);
				expect(content).toContain(`[Ext](${url})`);
				// Prose after ESM statement must never be swallowed by regex/string bracket miscounting.
				expect(content).toContain("Prose after ESM");
			}),
			{ numRuns: Math.min(NUM_RUNS, 30) },
		);
	});
});

describe("F9: unzipSingleFile corrupt/arbitrary buffer safety (B55)", () => {
	it("never throws uncaught RangeError on arbitrary or truncated buffers", () => {
		const bufArb = fc.oneof(
			fc.uint8Array({ minLength: 0, maxLength: 128 }),
			// Craft buffers with real ZIP EOCD / central / local signatures + random garbage.
			fc.uint8Array({ minLength: 22, maxLength: 96 }).map((arr) => {
				const copy = new Uint8Array(arr);
				copy[copy.length - 22] = 0x50;
				copy[copy.length - 21] = 0x4b;
				copy[copy.length - 20] = 0x05;
				copy[copy.length - 19] = 0x06;
				return copy;
			}),
		);

		fc.assert(
			fc.property(bufArb, (bytes) => {
				try {
					unzipSingleFile(Buffer.from(bytes));
				} catch (err) {
					expect(err).toBeInstanceOf(Error);
					expect(err).not.toBeInstanceOf(RangeError);
				}
			}),
			{ numRuns: NUM_RUNS },
		);
	});
});

describe("F9: validateConfig default immutability (B50)", () => {
	it("never mutates DEFAULT_ENTRIES or DEFAULT_ALIASES even when returned configs are mutated", () => {
		const entriesSnap = [...DEFAULT_ENTRIES];
		const aliasesSnap = JSON.parse(JSON.stringify(DEFAULT_ALIASES));

		fc.assert(
			fc.property(
				fc.string({ minLength: 1, maxLength: 12 }),
				fc.string({ minLength: 1, maxLength: 12 }),
				(extraEntry, extraAlias) => {
					const cfg = validateConfig({ title: "Demo" });
					cfg.source.entries.push(extraEntry);
					cfg.source.aliases[extraAlias] = { url: "https://mutated.example" };
					if (cfg.source.aliases.lute) {
						cfg.source.aliases.lute.url = "https://tampered.example";
					}

					expect([...DEFAULT_ENTRIES]).toEqual(entriesSnap);
					expect(DEFAULT_ALIASES).toEqual(aliasesSnap);
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});
});

describe("F10: collectGuides deterministic tie-breaking across identical titles (INV-19)", () => {
	it("orders guides with identical titles deterministically by filename regardless of creation order", () => {
		const filePairsArb = fc.constantFrom(
			["alpha.md", "beta.md", "gamma.md"],
			["a-setup.md", "b-setup.md", "c-setup.md"],
			["01-intro.md", "02-intro.md", "03-intro.md"],
		);

		fc.assert(
			fc.property(filePairsArb, (names) => {
				const dirFwd = tempDir();
				const dirRev = tempDir();
				mkdirSync(join(dirFwd, "guide"), { recursive: true });
				mkdirSync(join(dirRev, "guide"), { recursive: true });
				for (const name of names) {
					writeFileSync(join(dirFwd, "guide", name), "# Setup\n\nSame title.\n");
				}
				for (const name of [...names].reverse()) {
					writeFileSync(join(dirRev, "guide", name), "# Setup\n\nSame title.\n");
				}

				const linksFwd = collectGuides(dirFwd).map((g) => g.link);
				const linksRev = collectGuides(dirRev).map((g) => g.link);
				const expectedSorted = [...names]
					.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
					.map((n) => `/guide/${n.replace(/\.md$/, "")}`);

				// INV-19: identical titles must sort deterministically by filename, never raw readdir order.
				expect(linksFwd).toEqual(expectedSorted);
				expect(linksRev).toEqual(expectedSorted);
			}),
			{ numRuns: Math.min(NUM_RUNS, 20) },
		);
	});
});
