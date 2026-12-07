/**
 * Property-based tests for Families F2 & F7: generic alias resolution vs
 * specializations (B47), `relayLinks` -> `parseLinks` -> `signatureLinks`
 * round-trips with space/tab delimiters (INV-22), non-overlapping bounds,
 * and XSS/protocol-relative base-prefix safety (B52).
 */
import MarkdownIt from "markdown-it";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { emitDocsFromJson } from "../../src/render";
import {
	LINKS_TOKEN,
	parseLinks,
	relayLinks,
	signatureLinks,
} from "../../templates/runtime/signature-links";
import { modelJson, testConfig, testMod, testType } from "../helpers";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);

describe("F2: generic type aliases vs specializations (B47)", () => {
	it("does not redirect a specialized alias to the unspecialized target type", () => {
		const specArgArb = fc.constantFrom(
			"string",
			"number",
			"Box<() -> ()>",
			"{ a: number }",
			"typeof([[>]])",
		);

		fc.assert(
			fc.property(specArgArb, (arg) => {
				const emitted = emitDocsFromJson(
					modelJson([
						testMod("src/init.luau", "Main", {
							doc: "See [Specialized].",
							types: [
								testType("src/init.luau#type.Specialized", "Specialized", [
									[
										{ text: "Sub.State", id: "src/sub.luau#type.State" },
										`<${arg}>`,
									],
								]),
							],
						}),
						testMod("src/sub.luau", "Sub", {
							types: [
								testType("src/sub.luau#type.State", "State", [["{ value: T }"]], {
									generics: [{ name: "T", isPack: false }],
								}),
							],
						}),
					]),
					testConfig(),
				);
				const mainPage = emitted.pages.get("Main.md")!;
				// Specialized alias `export type Specialized = Sub.State<string>` has its own semantics
				// and must link to Main's `#specialized` entry, NOT redirect to `/api/Sub#state`.
				expect(mainPage).toContain("See [`Specialized`](/api/Main#specialized).");
			}),
			{ numRuns: Math.min(NUM_RUNS, 20) },
		);
	});
});

describe("F7: relayLinks -> parseLinks -> signatureLinks round-trip & safety (INV-22, B52)", () => {
	const safeUrlArb = fc.oneof(
		fc.constantFrom("/api/Mod#foo", "/api/Sub/Item#bar", "https://example.com/docs#baz"),
		fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/).map((slug) => `/api/${slug}`),
	);

	const spansArb = fc
		.array(fc.tuple(fc.integer({ min: 1, max: 6 }), safeUrlArb), { minLength: 1, maxLength: 6 })
		.map((items) => {
			// Build strictly non-overlapping, sorted spans within a single line of code.
			const out: Array<[number, number, string]> = [];
			let cursor = 0;
			for (const [len, url] of items) {
				out.push([cursor, cursor + len, url]);
				cursor += len + 2;
			}
			return { spans: out, codeLen: cursor };
		});

	it("round-trips non-overlapping spans through relayLinks and parseLinks across space and tab delimiters (INV-22)", () => {
		let capturedInfo = "";
		const md = new MarkdownIt();
		md.renderer.rules.fence = (tokens, idx) => {
			capturedInfo = tokens[idx]!.info;
			return "";
		};
		relayLinks(md);

		fc.assert(
			fc.property(
				spansArb,
				fc.constantFrom(" ", "\t"),
				fc.constantFrom("", "{1}", "[sig]"),
				({ spans, codeLen }, delim, trailing) => {
					const payload = `${LINKS_TOKEN}${JSON.stringify(spans)}`;
					const info = trailing
						? `luau ${payload}${delim}${trailing}`
						: `luau ${payload}`;

					// Direct parseLinks must succeed for both space and tab delimiters (INV-22).
					const direct = parseLinks(info);
					expect(direct).toEqual(spans);

					// Relay through MarkdownIt fence renderer (as VitePress runs it).
					capturedInfo = "";
					const fence = `\`\`\`${info}\n${"x".repeat(codeLen)}\n\`\`\`\n`;
					md.render(fence, {});
					const relayed = parseLinks(capturedInfo);
					expect(relayed).toEqual(spans);

					// Verify every span is in-bounds and strictly non-overlapping.
					for (let i = 0; i < relayed!.length; i++) {
						const [s, e] = relayed![i]!;
						expect(s).toBeGreaterThanOrEqual(0);
						expect(e).toBeGreaterThan(s);
						expect(e).toBeLessThanOrEqual(codeLen);
						if (i > 0) {
							expect(s).toBeGreaterThanOrEqual(relayed![i - 1]![1]);
						}
					}
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});

	it("rejects unsafe schemes, skips overlapping/out-of-bounds spans, and never base-prefixes //evil.com (B52)", () => {
		const unsafeUrlArb = fc.constantFrom(
			"javascript:alert(1)",
			"JAVASCRIPT:void(0)",
			"\tjava\tscript:alert(1)",
			"java\nscript:alert(1)",
			"vbscript:msgbox(1)",
			"data:text/html,<script>alert(1)</script>",
		);

		fc.assert(
			fc.property(unsafeUrlArb, fc.constantFrom("/", "/repo/"), (badUrl, base) => {
				const code = "bad evil ok! tail";
				const meta = `luau ${LINKS_TOKEN}${JSON.stringify([
					[0, 3, badUrl],
					[4, 8, "//evil.example/x"],
					[9, 12, "/api/Safe"],
					[10, 14, "/api/Overlap"],
					[15, 999, "/api/OutOfBounds"],
				])}`;
				const transformer = signatureLinks(base);
				const fakeCtx = { options: { meta: { __raw: meta } } };
				const options: {
					decorations?: Array<{
						start: number;
						end: number;
						tagName: string;
						properties: { href: string; class: string };
					}>;
				} = {};

				(transformer.preprocess as (c: string, o: typeof options) => void).call(
					fakeCtx as never,
					code,
					options,
				);
				const decs = options.decorations ?? [];

				// Unsafe URL, overlapping span, and out-of-bounds span must all be excluded.
				expect(decs.some((d) => d.start === 0)).toBe(false);
				expect(decs.some((d) => d.properties.href.includes("Overlap"))).toBe(false);
				expect(decs.some((d) => d.properties.href.includes("OutOfBounds"))).toBe(false);

				// Protocol-relative `//evil.example/x` must NEVER get prefixed with `/repo/`.
				const evilDec = decs.find((d) => d.start === 4);
				if (evilDec !== undefined) {
					expect(evilDec.properties.href).toBe("//evil.example/x");
				}

				// Safe internal `/api/Safe` gets base-prefixed cleanly.
				const safeDec = decs.find((d) => d.start === 9);
				expect(safeDec?.properties.href).toBe(
					base === "/repo/" ? "/repo/api/Safe" : "/api/Safe",
				);

				// Every emitted decoration is strictly in-bounds and non-overlapping.
				for (let i = 0; i < decs.length; i++) {
					const d = decs[i]!;
					expect(d.start).toBeGreaterThanOrEqual(0);
					expect(d.end).toBeGreaterThan(d.start);
					expect(d.end).toBeLessThanOrEqual(code.length);
					if (i > 0) {
						expect(d.start).toBeGreaterThanOrEqual(decs[i - 1]!.end);
					}
				}
			}),
			{ numRuns: Math.min(NUM_RUNS, 30) },
		);
	});
});
