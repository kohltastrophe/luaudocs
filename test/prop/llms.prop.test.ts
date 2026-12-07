/**
 * Property-based tests for Family F6: `syncLlms` & `renderLocalLlms`
 * determinism across module order permutations, zero leaked HTML comments or
 * signature link metadata, balanced backticks on summary lines, zero volatile
 * `#L` line links, and deduplicated re-exports (B54).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseDocModel } from "../../src/docmodel";
import { renderLocalLlms, syncLlms } from "../../src/llms";
import { emitDocs } from "../../src/render";
import {
	makeTempDirFactory,
	modelJson,
	testConfig,
	testContext,
	testFn,
	testMod,
	testProp,
} from "../helpers";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);
const tempDir = makeTempDirFactory("luaudocs-pbt-llms-");

function hasBalancedBackticks(line: string): boolean {
	// Count single-backtick code span runs cleanly: every opening run of k backticks
	// must be closed by an identical run of k backticks on the same summary line.
	let i = 0;
	let openLen = 0;
	while (i < line.length) {
		if (line[i] === "`") {
			let j = i;
			while (j < line.length && line[j] === "`") {
				j += 1;
			}
			const run = j - i;
			if (openLen === 0) {
				openLen = run;
			} else if (openLen === run) {
				openLen = 0;
			}
			i = j;
		} else {
			i += 1;
		}
	}
	return openLen === 0;
}

describe("F6: llms.txt & llms-full.txt invariants (B54)", () => {
	const docArb = fc.constantFrom(
		"Simple summary.",
		"Returns `a. b` always.\n\nMore details.",
		"Computes `x.y.z` value. Second sentence.",
		"See [Guide](https://example.com/a_(b)) for details.",
		"Line one\nline two.\n\n```luau\nlocal x = 1\n```",
	);

	const modSpecArb = fc.array(
		fc.record({
			suffix: fc.constantFrom("Alpha", "Beta", "Gamma", "Delta", "Util"),
			doc: docArb,
			fnDoc: docArb,
		}),
		{ minLength: 2, maxLength: 4 },
	);

	it("produces byte-identical llms.txt & llms-full.txt across module input permutations, with balanced backticks and zero leaked metadata", () => {
		fc.assert(
			fc.property(modSpecArb, (specs) => {
				// Deduplicate suffixes to keep valid distinct modules.
				const unique = specs.filter(
					(s, idx) => specs.findIndex((o) => o.suffix === s.suffix) === idx,
				);
				if (unique.length < 2) {
					return;
				}

				const makeModules = (list: typeof unique) => {
					const entry = testMod("src/init.luau", "Root", {
						doc: list[0]!.doc,
						reexports: list.slice(1).map((s) => ({
							id: `src/init.luau#reexport.${s.suffix}`,
							name: s.suffix,
							targetModule: `src/${s.suffix}.luau`,
						})),
					});
					const children = list.slice(1).map((s) =>
						testMod(`src/${s.suffix}.luau`, s.suffix, {
							instancePath: ["Root", s.suffix],
							doc: s.doc,
							members: [
								testFn(
									`src/${s.suffix}.luau#fn.${s.suffix}.run`,
									"run",
									`${s.suffix}.run`,
									["(): number"],
									{ doc: s.fnDoc },
								),
								testProp(`src/${s.suffix}.luau#prop.${s.suffix}.val`, "val", [
									"number",
								]),
							],
						}),
					);
					return [entry, ...children];
				};

				const modsFwd = makeModules(unique);
				// Reverse non-entry modules to permute module ordering.
				const modsPerm = [modsFwd[0]!, ...modsFwd.slice(1).reverse()];

				const cfg = testConfig({ docs: { url: "https://lib.example" } });
				const dmFwd = parseDocModel(modelJson(modsFwd));
				const dmPerm = parseDocModel(modelJson(modsPerm));

				const resFwd = emitDocs(dmFwd, cfg);
				const resPerm = emitDocs(dmPerm, cfg);

				const rootA = tempDir();
				const rootB = tempDir();
				const ctxA = testContext(rootA, { docs: { url: "https://lib.example" } });
				const ctxB = testContext(rootB, { docs: { url: "https://lib.example" } });

				syncLlms(ctxA, [], resFwd);
				syncLlms(ctxB, [], resPerm);

				const llmsA = readFileSync(join(ctxA.docsDir, "public", "llms.txt"), "utf8");
				const llmsB = readFileSync(join(ctxB.docsDir, "public", "llms.txt"), "utf8");
				const fullA = readFileSync(join(ctxA.docsDir, "public", "llms-full.txt"), "utf8");
				const fullB = readFileSync(join(ctxB.docsDir, "public", "llms-full.txt"), "utf8");

				// Byte-determinism across module order permutations.
				expect(llmsA).toBe(llmsB);
				expect(fullA).toBe(fullB);

				// Zero leaked HTML comments, source-link anchors, or signature link metadata.
				for (const text of [llmsA, fullA]) {
					expect(text).not.toContain("<!--");
					expect(text).not.toContain("source-link");
					expect(text).not.toContain("luaudocs-links=");
				}

				// Every summary bullet line in llms.txt must have balanced backticks (catches firstSentence mid-code-span bug!).
				for (const line of llmsA.split("\n")) {
					if (line.startsWith("- [")) {
						expect(hasBalancedBackticks(line)).toBe(true);
					}
				}
			}),
			{ numRuns: Math.min(NUM_RUNS, 25) },
		);
	});

	it("emits deterministic local llms.txt with zero volatile #L line links", () => {
		fc.assert(
			fc.property(modSpecArb, (specs) => {
				const unique = specs.filter(
					(s, idx) => specs.findIndex((o) => o.suffix === s.suffix) === idx,
				);
				if (unique.length < 2) {
					return;
				}
				const entry = testMod("src/init.luau", "Root", {
					doc: unique[0]!.doc,
					reexports: unique.slice(1).map((s) => ({
						id: `src/init.luau#reexport.${s.suffix}`,
						name: s.suffix,
						targetModule: `src/${s.suffix}.luau`,
					})),
				});
				const children = unique.slice(1).map((s) =>
					testMod(`src/${s.suffix}.luau`, s.suffix, {
						instancePath: ["Root", s.suffix],
						doc: s.doc,
						members: [
							testFn(
								`src/${s.suffix}.luau#fn.${s.suffix}.run`,
								"run",
								`${s.suffix}.run`,
								["(): number"],
								{ doc: s.fnDoc },
							),
						],
					}),
				);
				const modsFwd = [entry, ...children];
				const modsPerm = [entry, ...children.reverse()];

				const cfg = testConfig({ docs: { url: "https://lib.example" } });
				const resFwd = emitDocs(parseDocModel(modelJson(modsFwd)), cfg);
				const resPerm = emitDocs(parseDocModel(modelJson(modsPerm)), cfg);
				const rootA = tempDir();
				const rootB = tempDir();
				const ctxA = testContext(rootA, { docs: { url: "https://lib.example" } });
				const ctxB = testContext(rootB, { docs: { url: "https://lib.example" } });

				const localA = renderLocalLlms(ctxA, [], resFwd, join(rootA, "llms.txt"));
				const localB = renderLocalLlms(ctxB, [], resPerm, join(rootB, "llms.txt"));
				expect(localA).toBe(localB);
				expect(localA).not.toMatch(/#L\d+/);
			}),
			{ numRuns: Math.min(NUM_RUNS, 25) },
		);
	});
});
