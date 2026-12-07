/**
 * Cross-project dependency model loading and resolution (`src/dependencies.ts` and `src/render.ts`).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateConfig } from "../src/config";
import { loadDependencies } from "../src/dependencies";
import { parseDocModel } from "../src/docmodel";
import { buildDependencyLinks, emitDocsFromJson } from "../src/render";
import {
	makeTempDirFactory,
	memberBlock,
	modelJson,
	signatureLinks,
	testConfig,
	testFn,
	testMod,
	testType,
} from "./helpers";

const tempDir = makeTempDirFactory("luaudocs-deps-");

const dependencyJson = modelJson([
	testMod("src/init.luau", "Dep", {
		doc: "The dependency's entry.",
		members: [testFn("src/init.luau#fn.Dep.new", "new", "Dep.new")],
		classes: [
			{
				id: "src/init.luau#class.Dep",
				name: "Dep",
				tags: { custom: [] },
				constructors: [],
				members: [],
				source: { file: "src/init.luau", line: 1 },
			},
		],
		reexports: [
			{
				id: "src/init.luau#reexport.Response",
				name: "Response",
				targetModule: "src/net/client.luau",
				targetId: "src/net/client.luau#type.Response",
			},
		],
	}),
	testMod("src/net/client.luau", "client", {
		instancePath: ["Dep", "net", "client"],
		types: [
			testType("src/net/client.luau#type.Response", "Response", [["{ status: number }"]], {
				source: { file: "src/net/client.luau", line: 3 },
			}),
			testType("src/net/client.luau#type.Widen", "Widen", [["type function Widen(t)"]], {
				kind: "typefunction",
				source: { file: "src/net/client.luau", line: 4 },
			}),
			testType("src/net/client.luau#type.Private", "Private", [["number"]], {
				exported: false,
				source: { file: "src/net/client.luau", line: 5 },
			}),
		],
	}),
]);
const dependency = parseDocModel(dependencyJson);

describe("buildDependencyLinks and external resolution", () => {
	const links = buildDependencyLinks([
		{ alias: "dep", url: "https://dep.test/docs/", model: dependency },
	]);

	it("resolves modules, exported types, classes, and falls back to module pages for unknown/private names", () => {
		expect(links.resolve({ alias: "dep", path: "net/client" })).toBe(
			"https://dep.test/docs/api/client",
		);
		expect(links.resolve({ alias: "dep", path: "" })).toBe("https://dep.test/docs/api/Dep");
		expect(links.resolve({ alias: "dep", path: "net/client", name: "Response" })).toBe(
			"https://dep.test/docs/api/client#response",
		);
		expect(links.resolve({ alias: "dep", path: "net/client", name: "Widen" })).toBe(
			"https://dep.test/docs/api/client#widen",
		);
		// Re-exported type on the entry module resolves to its canonical target anchor.
		expect(links.resolve({ alias: "dep", path: "", name: "Response" })).toBe(
			"https://dep.test/docs/api/client#response",
		);
		expect(links.resolve({ alias: "dep", path: "", name: "Dep" })).toBe(
			"https://dep.test/docs/api/Dep",
		);
		expect(links.resolve({ alias: "other", path: "net/client" })).toBeUndefined();
		expect(links.resolve({ alias: "dep", path: "net/server" })).toBeUndefined();
		for (const name of ["Missing", "Private"]) {
			expect(links.resolve({ alias: "dep", path: "net/client", name })).toBe(
				"https://dep.test/docs/api/client",
			);
		}
	});

	it("links external signature references through a loaded model or falls back to the base URL", () => {
		const fn = (name: string, ref: string, line: number) =>
			testFn(`src/init.luau#fn.App.${name}`, name, `App.${name}`, ["(): ", { text: ref }], {
				signature: {
					callee: `App.${name}`,
					segs: ["(): ", { text: ref }],
					params: [],
					returns: [{ type: [{ text: ref }] }],
				},
				source: { file: "src/init.luau", line },
			});
		const consumer = JSON.stringify({
			...JSON.parse(
				modelJson([
					testMod("src/init.luau", "App", {
						members: [
							fn("fetch", "client.Response", 4),
							fn("other", "client.Options", 8),
						],
					}),
				]),
			),
			externals: {
				"client.Response": {
					url: "https://dep.test/docs/net/client",
					alias: "dep",
					path: "net/client",
					name: "Response",
				},
				"client.Options": {
					url: "https://dep.test/docs/net/client",
					alias: "dep",
					path: "net/client",
					name: "Options",
				},
			},
		});

		const withModel = emitDocsFromJson(consumer, testConfig(), links).pages.get("App.md")!;
		expect(signatureLinks(memberBlock(withModel, "fetch"))).toEqual([
			"https://dep.test/docs/api/client#response",
		]);
		expect(signatureLinks(memberBlock(withModel, "other"))).toEqual([
			"https://dep.test/docs/api/client",
		]);

		const withoutModel = emitDocsFromJson(consumer, testConfig()).pages.get("App.md")!;
		expect(signatureLinks(memberBlock(withoutModel, "fetch"))).toEqual([
			"https://dep.test/docs/net/client",
		]);
	});

	it("follows aliasOf passthrough entry modules and links runtime-alias module badges", () => {
		const passthroughDep = parseDocModel(
			modelJson([
				{
					id: "src/init.luau",
					instancePath: ["Dep"],
					name: "Dep",
					aliasOf: "src/Impl.luau",
					source: { file: "src/init.luau", line: 1 },
				},
				{
					id: "src/Impl.luau",
					instancePath: ["Dep", "Impl"],
					name: "Dep",
					types: [
						{
							id: "src/Impl.luau#type.Handle",
							name: "Handle",
							kind: "alias",
							exported: true,
							visibility: "public",
							tags: { custom: [] },
							generics: [],
							definition: [["number"]],
							source: { file: "src/Impl.luau", line: 1 },
						},
					],
					source: { file: "src/Impl.luau", line: 1 },
				},
			]),
		);
		const links = buildDependencyLinks([
			{ alias: "dep", url: "https://dep.test/docs", model: passthroughDep },
		]);
		expect(links.resolve({ alias: "dep", path: "", name: "Handle" })).toBe(
			"https://dep.test/docs/api/Dep#handle",
		);
		const consumer = JSON.stringify({
			...JSON.parse(
				modelJson([
					{
						id: "src/init.luau",
						instancePath: ["App"],
						name: "App",
						source: { file: "src/init.luau", line: 1 },
						reexports: [
							{
								id: "src/init.luau#reexport.dep",
								name: "dep",
								targetModule: "@dep",
								url: "https://dep.test/docs",
							},
						],
					},
				]),
			),
			externals: { "@dep": { url: "https://dep.test/docs", alias: "dep", path: "" } },
		});
		const rendered = emitDocsFromJson(consumer, testConfig(), links).pages.get("App.md")!;
		expect(rendered).toContain(
			'[<Badge type="info" text="Module" />](https://dep.test/docs/api/Dep){.badge-link .ignore-header}',
		);
	});

	it("normalizes .d.luau and init.d.luau module paths when resolving dependency links", () => {
		const dluauDep = parseDocModel(
			modelJson([
				{
					id: "src/init.d.luau",
					instancePath: ["Dep"],
					name: "Dep",
					doc: "The dependency's .d.luau entry.",
					source: { file: "src/init.d.luau", line: 1 },
				},
				{
					id: "src/net/types.d.luau",
					instancePath: ["Dep", "net", "types"],
					name: "types",
					types: [
						{
							id: "src/net/types.d.luau#type.Packet",
							name: "Packet",
							kind: "alias",
							exported: true,
							visibility: "public",
							tags: { custom: [] },
							generics: [],
							definition: [["string"]],
							source: { file: "src/net/types.d.luau", line: 1 },
						},
					],
					source: { file: "src/net/types.d.luau", line: 1 },
				},
			]),
		);
		const links = buildDependencyLinks([
			{ alias: "dep", url: "https://dep.test/docs", model: dluauDep },
		]);
		expect(links.resolve({ alias: "dep", path: "" })).toBe("https://dep.test/docs/api/Dep");
		expect(links.resolve({ alias: "dep", path: "net/types", name: "Packet" })).toBe(
			"https://dep.test/docs/api/types#packet",
		);
	});

	it("records indexing warnings for malformed dependency models while still resolving valid ones", () => {
		const brokenModel = {
			...dependency,
			modules: [{ id: "src/broken.luau" } as unknown as (typeof dependency.modules)[number]],
		};
		const warnings: string[] = [];
		const links = buildDependencyLinks(
			[
				{ alias: "broken", url: "https://broken.test/docs", model: brokenModel },
				{ alias: "dep", url: "https://dep.test/docs/", model: dependency },
			],
			warnings,
		);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("[source] aliases.broken: could not index its doc model (");
		expect(links.resolve({ alias: "broken", path: "net/client" })).toBeUndefined();
		expect(links.resolve({ alias: "dep", path: "net/client", name: "Response" })).toBe(
			"https://dep.test/docs/api/client#response",
		);
	});

	it("honors docmodel.options.includePrivate when computing dependency anchors (INV-15)", () => {
		const privDep = parseDocModel(
			JSON.stringify({
				...JSON.parse(
					modelJson([
						testMod("src/init.luau", "Dep", {
							types: [
								testType("src/init.luau#type.foo", "foo", [["string"]], {
									visibility: "private",
									source: { file: "src/init.luau", line: 1 },
								}),
								testType("src/init.luau#type.Foo", "Foo", [["number"]], {
									visibility: "public",
									source: { file: "src/init.luau", line: 2 },
								}),
							],
						}),
					]),
				),
				options: { includePrivate: true },
			}),
		);
		const links = buildDependencyLinks([
			{ alias: "dep", url: "https://dep.test", model: privDep },
		]);
		expect(links.resolve({ alias: "dep", path: "", name: "Foo" })).toBe(
			"https://dep.test/api/Dep#foo-1",
		);
	});
});

describe("loadDependencies", () => {
	let cache: string;
	beforeEach(() => {
		cache = tempDir();
		vi.stubEnv("XDG_CACHE_HOME", cache);
		vi.stubEnv("HOME", cache);
		vi.stubEnv("LOCALAPPDATA", cache);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	const cached = (url: string): string =>
		join(
			process.platform === "darwin" ? join(cache, "Library", "Caches") : cache,
			"luaudocs",
			"models",
			`${createHash("sha256").update(url).digest("hex")}.json`,
		);

	function stubFetch(...answers: Array<Response | Error>) {
		const fetch = vi.fn(async () => {
			const next = answers.shift();
			if (next === undefined || next instanceof Error) {
				throw next ?? new Error("unexpected fetch");
			}
			return next;
		});
		vi.stubGlobal("fetch", fetch);
		return fetch;
	}

	const loadUrl = (url: string) =>
		loadDependencies(
			validateConfig({
				title: "X",
				source: { aliases: { dep: { url: "https://dep.test", model: url } } },
			}),
			tempDir(),
		);

	it("loads local models and warns on missing or malformed files", async () => {
		const root = tempDir();
		mkdirSync(join(root, "deps"), { recursive: true });
		writeFileSync(join(root, "deps", "dep.json"), dependencyJson);
		writeFileSync(join(root, "bad.json"), "{}");

		const ok = await loadDependencies(
			validateConfig({
				title: "X",
				source: { aliases: { dep: { url: "https://dep.test", model: "deps/dep.json" } } },
			}),
			root,
		);
		expect(ok.warnings).toEqual([]);
		expect(ok.loaded.map((d) => [d.alias, d.url, d.model.modules.length])).toEqual([
			["dep", "https://dep.test", 2],
		]);

		const bad = await loadDependencies(
			validateConfig({
				title: "X",
				source: {
					aliases: {
						gone: { url: "https://gone.test", model: "missing.json" },
						bad: { url: "https://bad.test", model: "bad.json" },
					},
				},
			}),
			root,
		);
		expect(bad.loaded).toEqual([]);
		expect(bad.warnings[0]).toMatch(
			/aliases\.bad: could not load .*bad\.json \(.*schemaVersion/,
		);
		expect(bad.warnings[1]).toMatch(/aliases\.gone: could not load .*missing\.json/);
	});

	it("fetches, caches, memoizes valid models, and falls back to cache on network/parse failures", async () => {
		const okUrl = "https://dep.test/ok/docmodel.json";
		const fetchOk = stubFetch(new Response(dependencyJson));
		const first = await loadUrl(okUrl);
		expect(first.warnings).toEqual([]);
		expect(first.loaded[0]?.model.modules).toHaveLength(2);
		expect(readFileSync(cached(okUrl), "utf8")).toBe(dependencyJson);
		expect((await loadUrl(okUrl)).loaded).toHaveLength(1);
		expect(fetchOk).toHaveBeenCalledTimes(1);

		const url404 = "https://dep.test/404/docmodel.json";
		stubFetch(new Response("not found", { status: 404 }));
		const res404 = await loadUrl(url404);
		expect(res404.loaded).toEqual([]);
		expect(res404.warnings[0]).toMatch(/aliases\.dep: could not load .*\(HTTP 404\)/);
		expect(existsSync(cached(url404))).toBe(false);

		for (const [slug, response] of [
			["offline", new TypeError("fetch failed")],
			["junk", new Response("<html>captive portal</html>")],
		] as const) {
			const url = `https://dep.test/${slug}/docmodel.json`;
			mkdirSync(join(cached(url), ".."), { recursive: true });
			writeFileSync(cached(url), dependencyJson);
			stubFetch(response);
			const res = await loadUrl(url);
			expect(res.loaded[0]?.model.modules).toHaveLength(2);
			expect(readFileSync(cached(url), "utf8")).toBe(dependencyJson);
		}

		const flakyUrl = "https://dep.test/flaky/docmodel.json";
		const fetchFlaky = stubFetch(new TypeError("fetch failed"), new Response(dependencyJson));
		expect((await loadUrl(flakyUrl)).loaded).toEqual([]);
		expect((await loadUrl(flakyUrl)).loaded).toHaveLength(1);
		expect(fetchFlaky).toHaveBeenCalledTimes(2);

		// Corrupt fallback cache is pruned instead of poisoning future runs, and
		// offline fallback does not permanently memoize over a later online fetch.
		const corruptUrl = "https://dep.test/corrupt/docmodel.json";
		mkdirSync(join(cached(corruptUrl), ".."), { recursive: true });
		writeFileSync(cached(corruptUrl), "{not-valid-json");
		stubFetch(new TypeError("offline"), new Response(dependencyJson));
		const failedCorrupt = await loadUrl(corruptUrl);
		expect(failedCorrupt.loaded).toEqual([]);
		expect(existsSync(cached(corruptUrl))).toBe(false);
		expect((await loadUrl(corruptUrl)).loaded).toHaveLength(1);

		// Enforces 32 MB response size cap on remote doc models (INV-03).
		const hugeUrl = "https://dep.test/huge/docmodel.json";
		stubFetch(
			new Response("{}", {
				headers: { "content-length": String(33 * 1024 * 1024) },
			}),
		);
		const huge = await loadUrl(hugeUrl);
		expect(huge.loaded).toEqual([]);
		expect(huge.warnings[0]).toContain("32 MB size limit");

		// Streaming response exceeding 32 MB without Content-Length cancels reader and rejects.
		const streamHugeUrl = "https://dep.test/huge-stream/docmodel.json";
		let cancelled = false;
		const bigStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(12 * 1024 * 1024));
			},
			cancel() {
				cancelled = true;
			},
		});
		stubFetch(new Response(bigStream));
		const hugeStream = await loadUrl(streamHugeUrl);
		expect(hugeStream.loaded).toEqual([]);
		expect(hugeStream.warnings[0]).toContain("32 MB size limit");
		expect(cancelled).toBe(true);

		// Null-body responses fall back to `response.text()` and still enforce the 32 MB limit.
		const nullBodyUrl = "https://dep.test/null-body/docmodel.json";
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce({
				ok: true,
				status: 200,
				headers: new Headers(),
				body: null,
				text: async () => dependencyJson,
			}),
		);
		const nullOk = await loadUrl(nullBodyUrl);
		expect(nullOk.warnings).toEqual([]);
		expect(nullOk.loaded).toHaveLength(1);

		const nullHugeUrl = "https://dep.test/null-huge/docmodel.json";
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce({
				ok: true,
				status: 200,
				headers: new Headers(),
				body: null,
				text: async () => "x".repeat(32 * 1024 * 1024 + 1),
			}),
		);
		const nullHuge = await loadUrl(nullHugeUrl);
		expect(nullHuge.loaded).toEqual([]);
		expect(nullHuge.warnings[0]).toContain("32 MB size limit");

		// Unwritable cache directory does not fail a live fetch.
		const blocker = join(tempDir(), "cache-file");
		writeFileSync(blocker, "not-a-dir");
		vi.stubEnv("XDG_CACHE_HOME", blocker);
		vi.stubEnv("LOCALAPPDATA", blocker);
		const unwritableUrl = "https://dep.test/unwritable/docmodel.json";
		stubFetch(new Response(dependencyJson));
		const liveRes = await loadUrl(unwritableUrl);
		expect(liveRes.warnings).toEqual([]);
		expect(liveRes.loaded).toHaveLength(1);
	});
});
