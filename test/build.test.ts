/**
 * Tests for `syncDir`, `filterModel`, and `runBuild` (`src/build.ts`).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	createContext,
	ensureVitepress,
	runBuild,
	spawnVitepress,
	unshallowGit,
	type BuildContext,
	type RenderedModel,
} from "../src/build";
import pkg from "../package.json";
import { parseDocModel, type DocModel } from "../src/docmodel";
import { SITE_DEPENDENCIES, syncDir } from "../src/pages";
import { emitDocs, filterModel } from "../src/render";
import { makeTempDirFactory, modelJson, readFixture, seed } from "./helpers";

const tempDir = makeTempDirFactory("luaudocs-sync-");

describe("syncDir", () => {
	it("writes new/changed files, sweeps stale files/dirs, and skips unchanged files", () => {
		const dir = tempDir();
		seed(dir, { "stale.md": "old\n", "keep.md": "old\n", "sub/gone.md": "old\n" });

		expect(
			syncDir(
				dir,
				new Map([
					["keep.md", "new\n"],
					["added.md", "fresh\n"],
				]),
			),
		).toEqual({ written: 2, deleted: 2, unchanged: 0 });
		expect(readFileSync(join(dir, "keep.md"), "utf8")).toBe("new\n");
		expect(readFileSync(join(dir, "added.md"), "utf8")).toBe("fresh\n");
		expect(existsSync(join(dir, "stale.md"))).toBe(false);
		expect(existsSync(join(dir, "sub"))).toBe(false);

		expect(
			syncDir(
				dir,
				new Map([
					["keep.md", "new\n"],
					["added.md", "fresh\n"],
				]),
			),
		).toEqual({ written: 0, deleted: 0, unchanged: 2 });
	});

	it("respects deleteStale = false, keepForeign exemptions, case-flips, and empty missing dirs", () => {
		const noSweep = tempDir();
		seed(noSweep, { "stale.md": "old\n" });
		expect(syncDir(noSweep, new Map([["page.md", "new\n"]]), false).deleted).toBe(0);
		expect(existsSync(join(noSweep, "stale.md"))).toBe(true);

		const foreign = tempDir();
		seed(foreign, {
			"dist/index.html": "built\n",
			"cache/deps/x.json": "cached\n",
			"config.mts.timestamp-123.mjs": "transient\n",
			"generated/stale.ts": "old\n",
		});
		syncDir(
			foreign,
			new Map([["config.mts", "baked\n"]]),
			true,
			(rel) =>
				rel === "dist" ||
				rel.startsWith("dist/") ||
				rel === "cache" ||
				rel.startsWith("cache/") ||
				rel.includes(".timestamp-"),
		);
		expect(readFileSync(join(foreign, "dist/index.html"), "utf8")).toBe("built\n");
		expect(readFileSync(join(foreign, "cache/deps/x.json"), "utf8")).toBe("cached\n");
		expect(existsSync(join(foreign, "config.mts.timestamp-123.mjs"))).toBe(true);
		expect(existsSync(join(foreign, "generated/stale.ts"))).toBe(false);

		const recased = tempDir();
		seed(recased, {
			"widget.md": "old\n",
			"sub/leaf.md": "old\n",
			"deep/inner/same.md": "kept\n",
			"replaced/gone.md": "stale\n",
		});
		expect(
			syncDir(
				recased,
				new Map([
					["Widget.md", "new\n"],
					["Sub/Leaf.md", "nested\n"],
					["Deep/Inner/same.md", "kept\n"],
					["Replaced/Fresh.md", "fresh\n"],
				]),
			),
		).toEqual({ written: 3, deleted: 1, unchanged: 1 });
		expect(readFileSync(join(recased, "Widget.md"), "utf8")).toBe("new\n");
		expect(readFileSync(join(recased, "Sub/Leaf.md"), "utf8")).toBe("nested\n");
		expect(readFileSync(join(recased, "Deep/Inner/same.md"), "utf8")).toBe("kept\n");
		expect(readFileSync(join(recased, "Replaced/Fresh.md"), "utf8")).toBe("fresh\n");
		expect(readdirSync(recased).sort()).toEqual(["Deep", "Replaced", "Sub", "Widget.md"]);
		expect(readdirSync(join(recased, "Sub"))).toEqual(["Leaf.md"]);
		expect(readdirSync(join(recased, "Deep"))).toEqual(["Inner"]);
		expect(readdirSync(join(recased, "Deep", "Inner"))).toEqual(["same.md"]);
		expect(readdirSync(join(recased, "Replaced"))).toEqual(["Fresh.md"]);

		if (!existsSync(join(recased, "widget.md"))) {
			const splitCase = tempDir();
			seed(splitCase, { "sub/leaf.md": "kept\n", "Sub/existing.md": "stay\n" });
			expect(
				syncDir(
					splitCase,
					new Map([
						["Sub/Leaf.md", "kept\n"],
						["Sub/existing.md", "stay\n"],
					]),
				),
			).toEqual({ written: 0, deleted: 0, unchanged: 2 });
			expect(readdirSync(splitCase)).toEqual(["Sub"]);
			expect(readdirSync(join(splitCase, "Sub")).sort()).toEqual(["Leaf.md", "existing.md"]);
		}

		const emptied = tempDir();
		seed(emptied, { "stale.md": "old\n" });
		expect(syncDir(emptied, new Map())).toEqual({ written: 0, deleted: 1, unchanged: 0 });
		expect(existsSync(emptied)).toBe(false);

		const never = join(tempDir(), "never");
		syncDir(never, new Map());
		expect(existsSync(never)).toBe(false);
	});
});

describe("parseDocModel structural validation", () => {
	const base = () => ({
		schemaVersion: 1,
		project: { entryPoints: ["src/init.luau"] },
		modules: [
			{
				id: "src/init.luau",
				name: "Init",
				instancePath: ["Init"],
				source: { file: "src/init.luau", line: 1 },
				classes: [],
				members: [],
				types: [],
				reexports: [],
			},
		],
		diagnostics: [],
	});

	it("rejects malformed project.entryPoints, modules spine fields, diagnostics, and externals", () => {
		expect(() => parseDocModel(JSON.stringify({ ...base(), project: null }))).toThrow(
			/project\.entryPoints/,
		);
		expect(() =>
			parseDocModel(JSON.stringify({ ...base(), project: { entryPoints: [123] } })),
		).toThrow(/project\.entryPoints/);

		expect(() => parseDocModel(JSON.stringify({ ...base(), modules: "nope" }))).toThrow(
			/malformed modules/,
		);
		for (const badField of [
			{ id: 42 },
			{ name: undefined },
			{ instancePath: [1] },
			{ source: null },
			{ classes: {} },
			{ members: null },
			{ types: "bad" },
			{ reexports: 0 },
		]) {
			const broken = base();
			broken.modules = [{ ...broken.modules[0]!, ...badField } as never];
			expect(() => parseDocModel(JSON.stringify(broken))).toThrow(/malformed modules/);
		}

		expect(() => parseDocModel(JSON.stringify({ ...base(), diagnostics: {} }))).toThrow(
			/missing diagnostics array/,
		);
		expect(() =>
			parseDocModel(JSON.stringify({ ...base(), externals: ["not-a-record"] })),
		).toThrow(/externals must be a JSON object/);
		expect(() => parseDocModel(JSON.stringify({ ...base(), externals: null }))).toThrow(
			/externals must be a JSON object/,
		);

		const valid = parseDocModel(
			JSON.stringify({ ...base(), externals: { Promise: "https://example.com" } }),
		);
		expect(valid.externals).toEqual({ Promise: "https://example.com" });
	});
});

describe("filterModel ([source] include/exclude)", () => {
	function filterable(ids: string[], files: Array<string | undefined>): DocModel {
		const model = parseDocModel(modelJson(ids.map((id) => ({ id }))));
		model.diagnostics = files.map((file) => ({
			severity: "error",
			code: "parse-error",
			message: "x",
			...(file === undefined ? {} : { file }),
		}));
		return model;
	}
	const ids = (model: DocModel): string[] => model.modules.map((m) => m.id);

	it("filters modules and file-scoped diagnostics across globs, dot-dirs, and Windows paths", () => {
		const passthrough = filterable(["src/a.luau"], ["src/a.luau"]);
		expect(filterModel(passthrough, undefined, undefined)).toBe(passthrough);
		expect(filterModel(passthrough, undefined, [])).toBe(passthrough);

		expect(ids(filterModel(filterable(["src/a.luau"], []), [], undefined))).toEqual([]);
		expect(
			ids(
				filterModel(
					filterable(["src/.hidden/a.luau", "src/b.luau"], []),
					["src/.hidden/**"],
					undefined,
				),
			),
		).toEqual(["src/.hidden/a.luau"]);

		const win = filterModel(
			filterable(["src\\gen\\a.luau", "src\\b.luau"], ["src\\gen\\a.luau"]),
			undefined,
			["src/gen/**"],
		);
		expect(ids(win)).toEqual(["src\\b.luau"]);
		expect(win.diagnostics).toEqual([]);

		const diag = filterModel(
			filterable(
				["src/a.luau", "src/gen/b.luau"],
				["src/gen/b.luau", "src/a.luau", undefined],
			),
			undefined,
			["src/gen/**"],
		);
		expect(ids(diag)).toEqual(["src/a.luau"]);
		expect(diag.diagnostics.map((d) => d.file)).toEqual(["src/a.luau", undefined]);
	});
});

describe("runBuild", () => {
	const rendered = (context: BuildContext, model: DocModel): RenderedModel => ({
		model,
		result: emitDocs(model, context.config),
	});

	it("validates guides before writing and toggles public/docmodel.json with [docs] model", async () => {
		const badDir = tempDir();
		seed(badDir, {
			"luaudocs.toml": "[source]\nentries = []\n",
			".luaudocs/api/stale.md": "old\n",
			".luaudocs/guide/reference/_category_.json": '{ "label": "Reference", }\n',
			".luaudocs/guide/reference/cli.md": "# CLI\n",
		});
		await expect(runBuild(createContext(badDir))).rejects.toThrow(/_category_\.json/);
		expect(existsSync(join(badDir, ".luaudocs", "api", "stale.md"))).toBe(true);

		const dir = tempDir();
		seed(dir, { "luaudocs.toml": "[source]\nentries = []\n" });
		await runBuild(createContext(dir));
		const published = join(dir, ".luaudocs", "public", "docmodel.json");
		expect(JSON.parse(readFileSync(published, "utf8")).schemaVersion).toBe(1);

		seed(dir, { "luaudocs.toml": "[source]\nentries = []\n[docs]\nmodel = false\n" });
		await runBuild(createContext(dir));
		expect(existsSync(published)).toBe(false);
	});

	it("preserves previously generated pages and navigation on an error build", async () => {
		const dir = tempDir();
		seed(dir, {
			"luaudocs.toml": '[docs]\nmodel = true\nurl = "https://docs.example.com"\n',
			"CHANGELOG.md": "# Changelog\n\n- first\n",
		});
		const docs = join(dir, ".luaudocs");
		const good = parseDocModel(readFixture("docmodel-sample.json"));
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await runBuild(createContext(dir), { rendered: rendered(createContext(dir), good) });
			const watched = [
				"public/docmodel.json",
				"public/llms.txt",
				"public/llms-full.txt",
				"changelog.md",
				"api/index.md",
				".vitepress/generated/api-nav.ts",
			];
			const before = new Map(
				watched.map((rel) => [rel, readFileSync(join(docs, rel), "utf8")]),
			);
			const pagesBefore = readdirSync(join(docs, "api")).sort();
			expect(pagesBefore.length).toBeGreaterThan(2);

			const broken = parseDocModel(readFixture("docmodel-sample.json"));
			broken.modules = broken.modules.slice(0, 1);
			broken.diagnostics = [
				{ severity: "error", code: "parse-error", message: "boom", file: "src/State.luau" },
			];
			seed(dir, { "CHANGELOG.md": "# Changelog\n\n- second\n" });
			const outcome = await runBuild(createContext(dir), {
				rendered: rendered(createContext(dir), broken),
			});

			expect(outcome.counts.errors).toBe(1);
			expect(outcome.summary.deleted).toBe(0);
			expect(readdirSync(join(docs, "api")).sort()).toEqual(pagesBefore);
			for (const [rel, text] of before) {
				expect(readFileSync(join(docs, rel), "utf8"), rel).toBe(text);
			}
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("unshallows shallow Git clones and no-ops on full clones or non-repositories", async () => {
		const nonRepo = tempDir();
		await expect(unshallowGit(nonRepo)).resolves.toBeUndefined();

		const origin = tempDir();
		const gitEnv = {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		};
		execFileSync("git", ["init", "--initial-branch=main"], { cwd: origin, env: gitEnv });
		seed(origin, { "a.txt": "1\n" });
		execFileSync("git", ["add", "a.txt"], { cwd: origin, env: gitEnv });
		execFileSync("git", ["commit", "-m", "first"], { cwd: origin, env: gitEnv });
		seed(origin, { "a.txt": "2\n" });
		execFileSync("git", ["commit", "-am", "second"], { cwd: origin, env: gitEnv });

		const shallow = join(tempDir(), "shallow");
		execFileSync(
			"git",
			["clone", "--quiet", "--depth=1", pathToFileURL(origin).href, shallow],
			{ env: gitEnv },
		);
		expect(
			execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
				cwd: shallow,
				encoding: "utf8",
			}).trim(),
		).toBe("true");

		await unshallowGit(shallow);
		expect(
			execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
				cwd: shallow,
				encoding: "utf8",
			}).trim(),
		).toBe("false");
		expect(
			execFileSync("git", ["rev-list", "--count", "HEAD"], {
				cwd: shallow,
				encoding: "utf8",
			}).trim(),
		).toBe("2");

		// Second call on an already-full clone is a fast no-op.
		await expect(unshallowGit(shallow)).resolves.toBeUndefined();
	});

	it("resolves local/exports-restricted site deps and spawns the local VitePress CLI", async () => {
		const emptyDocs = tempDir();
		// Missing `package.json` returns early rather than walking up to a parent project,
		// and `spawnVitepress` reports the missing install clearly.
		await expect(ensureVitepress(emptyDocs)).resolves.toBeUndefined();
		expect(() => spawnVitepress(emptyDocs, "build")).toThrow(/vitepress is not installed/);

		const docsDir = tempDir();
		const files: Record<string, string> = {
			"package.json": JSON.stringify({ name: "docs", private: true }),
		};
		for (const dep of SITE_DEPENDENCIES) {
			if (dep === "vitepress") {
				files[`node_modules/${dep}/package.json`] = JSON.stringify({
					name: dep,
					version: pkg.devDependencies.vitepress,
					bin: "bin/cli.mjs",
				});
				files[`node_modules/${dep}/bin/cli.mjs`] = [
					"const args = process.argv.slice(2);",
					'if (args.includes("--fail")) process.exit(2);',
					'if (args.includes("--kill")) process.kill(process.pid, "SIGTERM");',
					"process.exit(0);",
				].join("\n");
			} else {
				// `exports: { ".": "./index.js" }` omits `./package.json`, exercising
				// `resolveFromDocs`'s `ERR_PACKAGE_PATH_NOT_EXPORTED` directory walk.
				files[`node_modules/${dep}/package.json`] = JSON.stringify({
					name: dep,
					version: "1.0.0",
					exports: { ".": "./index.js" },
				});
				files[`node_modules/${dep}/index.js`] = "export {};\n";
			}
		}
		seed(docsDir, files);

		await expect(ensureVitepress(docsDir)).resolves.toBeUndefined();
		await expect(spawnVitepress(docsDir, "build").done).resolves.toBeUndefined();
		await expect(spawnVitepress(docsDir, "dev", ["--fail"]).done).rejects.toThrow(
			/vitepress dev failed \(exit 2\)/,
		);
		if (process.platform !== "win32") {
			await expect(spawnVitepress(docsDir, "dev", ["--kill"]).done).rejects.toThrow(
				/vitepress dev was killed by SIGTERM/,
			);
		}

		// When `package.json` exists without `vitepress` installed, `ensureVitepress` invokes `npm install`.
		const installDocs = tempDir();
		writeFileSync(join(installDocs, "package.json"), JSON.stringify({ name: "docs" }));
		const binDir = tempDir();
		const marker = join(installDocs, ".npm-ran");
		if (process.platform === "win32") {
			writeFileSync(
				join(binDir, "npm.cmd"),
				`@echo off\r\necho %* > "${marker}"\r\nif "%NPM_STUB_FAIL%"=="1" exit /b 1\r\nexit /b 0\r\n`,
			);
		} else {
			const stub = join(binDir, "npm");
			writeFileSync(
				stub,
				`#!/bin/sh\necho "$@" > "${marker}"\nif [ "$NPM_STUB_FAIL" = "1" ]; then exit 1; fi\nexit 0\n`,
			);
			chmodSync(stub, 0o755);
		}
		const prevPath = process.env.PATH ?? "";
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.stubEnv("PATH", `${binDir}${delimiter}${prevPath}`);
		try {
			await expect(ensureVitepress(installDocs)).resolves.toBeUndefined();
			expect(readFileSync(marker, "utf8")).toContain("install --no-fund --no-audit");

			vi.stubEnv("NPM_STUB_FAIL", "1");
			await expect(ensureVitepress(installDocs)).rejects.toThrow(/npm install in .* failed/);
		} finally {
			vi.unstubAllEnvs();
			logSpy.mockRestore();
		}
	});
});
