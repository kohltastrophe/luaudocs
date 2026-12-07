/**
 * Property-based tests for Family F8: path normalization, cross-platform API
 * slug safety (INV-04), and stateful `syncDir` convergence (B46, B50, B63, B64).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalizeDocsDir, toPosix } from "../../src/config";
import { buildPages, filesUnder, syncDir } from "../../src/pages";
import { makeTempDirFactory, modelJson, testConfig, testMod } from "../helpers";
import { parseDocModel } from "../../src/docmodel";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);
const tempDir = makeTempDirFactory("luaudocs-pbt-paths-");

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const pathSegArb = fc.constantFrom("docs", ".luaudocs", "a", "b", "sub", "..", ".", "nested-dir");

describe("F8: normalizeDocsDir containment (POSIX + win32)", () => {
	it("accepts POSIX paths iff resolved target is strictly inside root", () => {
		const root = "/repo/project";
		const inputArb = fc.oneof(
			fc.array(pathSegArb, { minLength: 1, maxLength: 5 }).map((segs) => segs.join("/")),
			fc.array(pathSegArb, { minLength: 1, maxLength: 5 }).map((segs) => segs.join("\\")),
			fc.constantFrom(
				"/repo/project/docs",
				"/repo/project",
				"/etc/passwd",
				"C:\\docs",
				"C:docs",
				"./docs/sub/",
			),
		);

		fc.assert(
			fc.property(inputArb, (raw) => {
				const cfg = testConfig({ docs: { dir: raw } });
				const posixRaw = toPosix(raw);
				const resolved = posix.resolve(root, posixRaw);
				const rel = toPosix(posix.relative(root, resolved));
				const shouldAccept =
					!/^[A-Za-z]:/.test(posixRaw) &&
					!/^[A-Za-z]:/.test(rel) &&
					rel !== "" &&
					rel !== ".." &&
					!rel.startsWith("../") &&
					!posix.isAbsolute(rel);

				if (shouldAccept) {
					const out = normalizeDocsDir(cfg, root, posix);
					expect(out.docs.dir).toBe(rel);
					expect(out.docs.dir.startsWith("..")).toBe(false);
					expect(out.docs.dir.startsWith("/")).toBe(false);
				} else {
					expect(() => normalizeDocsDir(cfg, root, posix)).toThrow();
				}
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("accepts win32 paths iff resolved target is strictly inside root on the same drive", () => {
		const root = "C:\\repo\\project";
		const winInputArb = fc.oneof(
			fc.array(pathSegArb, { minLength: 1, maxLength: 4 }).map((segs) => segs.join("\\")),
			fc.constantFrom(
				"C:\\repo\\project\\docs",
				"C:\\repo\\project\\docs\\nested\\",
				"C:\\repo\\project",
				"C:\\repo\\outside",
				"D:\\repo\\project\\docs",
				"C:docs",
				"..\\outside",
			),
		);

		fc.assert(
			fc.property(winInputArb, (raw) => {
				const cfg = testConfig({ docs: { dir: raw } });
				const posixRaw = toPosix(raw);
				const resolved = win32.resolve(root, posixRaw);
				const rel = toPosix(win32.relative(root, resolved));
				const shouldAccept =
					!/^[A-Za-z]:(?![/])/.test(posixRaw) &&
					!/^[A-Za-z]:/.test(rel) &&
					rel !== "" &&
					rel !== ".." &&
					!rel.startsWith("../") &&
					!win32.isAbsolute(rel);

				if (shouldAccept) {
					const out = normalizeDocsDir(cfg, root, win32);
					expect(out.docs.dir).toBe(rel);
					expect(out.docs.dir).not.toContain("\\");
				} else {
					expect(() => normalizeDocsDir(cfg, root, win32)).toThrow();
				}
			}),
			{ numRuns: NUM_RUNS },
		);
	});
});

describe("F8: claimSlug cross-platform filename safety (INV-04)", () => {
	it("never emits traversal segments or Windows reserved device filenames", () => {
		const reservedArb = fc.constantFrom(
			"CON",
			"con",
			"PRN",
			"AUX",
			"NUL",
			"COM1",
			"COM9",
			"LPT1",
			"LPT9",
			"nul.extra",
		);
		const traversalArb = fc.constantFrom(
			"../secret",
			"..\\..\\evil",
			"..",
			".",
			"///",
			"foo/bar\\baz",
		);
		const nameArb = fc.oneof(
			reservedArb,
			traversalArb,
			fc.string({ minLength: 1, maxLength: 20 }),
		);

		fc.assert(
			fc.property(fc.array(nameArb, { minLength: 1, maxLength: 5 }), (names) => {
				const mods = names.map((name, i) =>
					testMod(`src/m${i}.luau`, name, { instancePath: [name], doc: "Module docs." }),
				);
				const model = parseDocModel(modelJson(mods));
				const built = buildPages(model, testConfig());
				expect(built.pages).toHaveLength(names.length);
				const lowerSlugs = new Set<string>();

				for (const page of built.pages) {
					expect(page.slug).not.toBe("");
					expect(page.slug).not.toBe(".");
					expect(page.slug).not.toBe("..");
					expect(page.slug).not.toMatch(/[/\\]/);
					expect(lowerSlugs.has(page.slug.toLowerCase())).toBe(false);
					lowerSlugs.add(page.slug.toLowerCase());

					// INV-04: Windows NTFS rejects CON.md, PRN.md, AUX.md, NUL.md, COM1..9.md, LPT1..9.md.
					expect(WINDOWS_RESERVED_RE.test(page.slug)).toBe(false);
				}
			}),
			{ numRuns: NUM_RUNS },
		);
	});
});

describe("F8: stateful syncDir model (B46, B64)", () => {
	interface SyncModel {
		managed: Map<string, string>;
		foreign: Map<string, string>;
		caseInsensitive: boolean;
	}
	interface SyncReal {
		dir: string;
	}

	const probeCaseInsensitive = (dir: string): boolean => {
		const probe = join(dir, ".case-probe-a");
		writeFileSync(probe, "");
		const insensitive = existsSync(join(dir, ".case-probe-A"));
		rmSync(probe, { force: true });
		return insensitive;
	};

	const resolveCaseInsensitiveKey = (existing: Iterable<string>, relPath: string): string => {
		const parts = relPath.split("/");
		const existingDirs = new Map<string, string>();
		const existingFiles = new Map<string, string>();
		for (const p of existing) {
			existingFiles.set(p.toLowerCase(), p);
			for (let s = p.indexOf("/"); s !== -1; s = p.indexOf("/", s + 1)) {
				const dir = p.slice(0, s);
				existingDirs.set(dir.toLowerCase(), dir);
			}
		}
		const exactFile = existingFiles.get(relPath.toLowerCase());
		if (exactFile !== undefined) return exactFile;
		const resolved: string[] = [];
		for (let i = 0; i < parts.length - 1; i++) {
			const seg = parts[i]!;
			const candidate = [...resolved, seg].join("/");
			const matchedDir = existingDirs.get(candidate.toLowerCase());
			if (matchedDir !== undefined) {
				resolved.splice(0, resolved.length, ...matchedDir.split("/"));
			} else {
				resolved.push(seg);
			}
		}
		resolved.push(parts[parts.length - 1]!);
		return resolved.join("/");
	};

	const keepForeign = (rel: string): boolean => rel === "foreign" || rel.startsWith("foreign/");

	const snapshotDisk = (dir: string): Map<string, string> => {
		const map = new Map<string, string>();
		for (const f of filesUnder(dir)) {
			map.set(f.rel, readFileSync(f.abs, "utf8"));
		}
		return map;
	};

	const assertMatches = (m: SyncModel, r: SyncReal) => {
		const expected = new Map<string, string>([...m.managed, ...m.foreign]);
		const actual = snapshotDisk(r.dir);
		expect([...actual.entries()].sort()).toEqual([...expected.entries()].sort());
	};

	const managedPathArb = fc.oneof(
		fc.constantFrom(
			"Alpha.md",
			"alpha.md",
			"Beta.md",
			"sub/Leaf.md",
			"Sub/leaf.md",
			"deep/inner/Page.md",
			"Deep/Inner/Page.md",
		),
	);

	// Build a set of paths with no case-insensitive duplicates (matching claimSlug's invariant).
	const uniqueCaseFilesArb = fc
		.array(fc.tuple(managedPathArb, fc.string({ minLength: 1, maxLength: 12 })), {
			minLength: 0,
			maxLength: 5,
		})
		.map((entries) => {
			const seenLower = new Set<string>();
			const out = new Map<string, string>();
			for (const [p, content] of entries) {
				const lower = p.toLowerCase();
				if (!seenLower.has(lower)) {
					seenLower.add(lower);
					out.set(p, content);
				}
			}
			return out;
		});

	class SyncFullCmd implements fc.Command<SyncModel, SyncReal> {
		constructor(readonly files: Map<string, string>) {}
		check = () => true;
		run(m: SyncModel, r: SyncReal) {
			syncDir(r.dir, this.files, true, keepForeign);
			m.managed = new Map(this.files);
			assertMatches(m, r);
		}
		toString = () => `SyncFull(${[...this.files.keys()].join(",")})`;
	}

	class SyncNoDeleteCmd implements fc.Command<SyncModel, SyncReal> {
		constructor(readonly files: Map<string, string>) {}
		check = () => true;
		run(m: SyncModel, r: SyncReal) {
			// When deleteStale=false (error builds), existing managed files stay on disk
			// unless overwritten at the same path. On case-insensitive filesystems (NTFS,
			// default APFS), writing a case variant preserves the existing on-disk casing.
			syncDir(r.dir, this.files, false, keepForeign);
			for (const [k, v] of this.files) {
				const key = m.caseInsensitive
					? resolveCaseInsensitiveKey([...m.managed.keys(), ...m.foreign.keys()], k)
					: k;
				m.managed.set(key, v);
			}
			assertMatches(m, r);
		}
		toString = () => `SyncNoDelete(${[...this.files.keys()].join(",")})`;
	}

	class AddForeignCmd implements fc.Command<SyncModel, SyncReal> {
		constructor(
			readonly name: string,
			readonly content: string,
		) {}
		check = () => true;
		run(m: SyncModel, r: SyncReal) {
			const rel = `foreign/${this.name}`;
			const abs = join(r.dir, rel);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, this.content);
			m.foreign.set(rel, this.content);
			assertMatches(m, r);
		}
		toString = () => `AddForeign(${this.name})`;
	}

	it("converges to exact {managed} U {foreign} across case flips and deleteStale=false", () => {
		const cmdArb = fc.commands(
			[
				uniqueCaseFilesArb.map((files) => new SyncFullCmd(files)),
				uniqueCaseFilesArb.map((files) => new SyncNoDeleteCmd(files)),
				fc
					.tuple(
						fc.constantFrom("cache.txt", "nested/keep.json"),
						fc.string({ minLength: 1, maxLength: 10 }),
					)
					.map(([n, c]) => new AddForeignCmd(n, c)),
			],
			{ maxCommands: 10 },
		);

		fc.assert(
			fc.property(cmdArb, (cmds) => {
				const dir = tempDir();
				const caseInsensitive = probeCaseInsensitive(dir);
				const setup = () => ({
					model: {
						managed: new Map<string, string>(),
						foreign: new Map<string, string>(),
						caseInsensitive,
					},
					real: { dir },
				});
				fc.modelRun(setup, cmds);
			}),
			{ numRuns: Math.min(NUM_RUNS, 30) },
		);
	});
});
