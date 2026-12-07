/**
 * Property-based tests for Family F9: untrusted `parseDocModel` boundary
 * validation (INV-03), cross-site dependency anchor parity (INV-15), and
 * stateful `loadDependencies` cache/network recovery model (B51).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateConfig } from "../../src/config";
import { loadDependencies } from "../../src/dependencies";
import { parseDocModel } from "../../src/docmodel";
import { cacheHome } from "../../src/lute";
import { buildDependencyLinks, emitDocs } from "../../src/render";
import { makeTempDirFactory, modelJson, testConfig, testFn, testMod, testType } from "../helpers";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);
const tempDir = makeTempDirFactory("luaudocs-pbt-docmodel-");

describe("F9: parseDocModel untrusted input boundary (INV-03)", () => {
	it("either rejects malformed JSON cleanly or produces a model safe for emitDocs + buildDependencyLinks", () => {
		const brokenMemberArb = fc.constantFrom(
			null,
			42,
			{ id: "m1", name: "f", kind: "function", visibility: "public", tags: { custom: [] } }, // missing signature
			{
				id: "m2",
				name: "f",
				kind: "function",
				visibility: "public",
				tags: { custom: [] },
				signature: {},
			}, // missing signature.segs
			{ id: "m3", name: "p", kind: "prop", visibility: "public" }, // missing tags
			{ id: "m4", name: "p", kind: "prop", visibility: "public", tags: null, source: {} },
		);

		const brokenTypeArb = fc.constantFrom(
			null,
			{ id: "t1", name: "T", exported: true, kind: "alias" }, // missing tags/generics
			{
				id: "t2",
				name: "T",
				exported: true,
				kind: "alias",
				generics: null,
				tags: { custom: [] },
			},
		);

		const mutatedModelArb = fc.oneof(
			brokenMemberArb.map((m) =>
				modelJson([testMod("src/init.luau", "Mod", { members: [m] })]),
			),
			brokenTypeArb.map((t) => modelJson([testMod("src/init.luau", "Mod", { types: [t] })])),
			fc.constantFrom(null, "bad", [1, 2], { __bad: 123 }).map((externals) =>
				JSON.stringify({
					...JSON.parse(modelJson([testMod("src/init.luau", "Mod")])),
					externals,
				}),
			),
			fc.constantFrom("{}", '{"schemaVersion":1}', '{"schemaVersion":1,"modules":[null]}'),
			fc.string({ minLength: 0, maxLength: 40 }),
		);

		fc.assert(
			fc.property(mutatedModelArb, (rawJson) => {
				let parsed;
				try {
					parsed = parseDocModel(rawJson);
				} catch {
					// Clean rejection at the boundary is always safe.
					return;
				}
				// INV-03: anything accepted by parseDocModel MUST be consumed by emitDocs and
				// buildDependencyLinks without throwing uncaught TypeError/RangeError.
				expect(() => emitDocs(parsed, testConfig())).not.toThrow();
				expect(() =>
					buildDependencyLinks([
						{ alias: "dep", url: "https://dep.test/", model: parsed },
					]),
				).not.toThrow();
			}),
			{ numRuns: NUM_RUNS },
		);
	});
});

describe("F9: cross-site dependency anchor parity (INV-15)", () => {
	it("matches published anchors when dependency was extracted with includePrivate: true", () => {
		const nameArb = fc.constantFrom("Options", "State", "Config", "Handle");

		fc.assert(
			fc.property(nameArb, (typeName) => {
				const lower = typeName.toLowerCase();
				const depJson = JSON.stringify({
					...JSON.parse(
						modelJson([
							testMod("src/init.luau", "Dep", {
								types: [
									testType(`src/init.luau#type.${lower}`, lower, [["number"]], {
										visibility: "private",
									}),
									testType(
										`src/init.luau#type.${typeName}`,
										typeName,
										[["string"]],
										{
											visibility: "public",
										},
									),
								],
							}),
						]),
					),
					options: { includePrivate: true },
				});
				const depModel = parseDocModel(depJson);
				// What the dependency's own published site emits when includePrivate: true:
				const published = emitDocs(depModel, testConfig({ api: { includePrivate: true } }));
				const publishedAnchor =
					published.pageModels[0]!.anchors[`src/init.luau#type.${typeName}`];
				expect(publishedAnchor).toBe(`${lower}-1`);

				// What a consumer resolves via buildDependencyLinks:
				const depLinks = buildDependencyLinks([
					{ alias: "dep", url: "https://dep.example/", model: depModel },
				]);
				const resolved = depLinks.resolve({ alias: "dep", path: "", name: typeName });
				// INV-15: resolved anchor must match the dependency's published anchor (`#<lower>-1`).
				expect(resolved).toBe(`https://dep.example/api/Dep#${publishedAnchor}`);
			}),
			{ numRuns: Math.min(NUM_RUNS, 12) },
		);
	});
});

describe("F9: stateful loadDependencies cache & network recovery model (B51)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	interface DepModelState {
		cacheValid: boolean;
		cachePresent: boolean;
		cacheVersion: number;
		memoizedLive: boolean;
		memoizedVersion: number;
		serverState: "online" | "http500" | "invalidJson" | "offline";
		serverVersion: number;
	}

	interface DepRealEnv {
		root: string;
		url: string;
		cacheFile: string;
		serverState: "online" | "http500" | "invalidJson" | "offline";
		serverVersion: number;
		makeValidJson: (version: number) => string;
	}

	const runLoad = async (env: DepRealEnv) => {
		const cfg = validateConfig({
			title: "Consumer",
			source: {
				entries: [],
				aliases: {
					dep: { url: "https://dep.example/", model: env.url },
				},
			},
		});
		return loadDependencies(cfg, env.root);
	};

	class SetServerCmd implements fc.AsyncCommand<DepModelState, DepRealEnv> {
		constructor(readonly mode: "online" | "http500" | "invalidJson" | "offline") {}
		check = () => true;
		async run(m: DepModelState, r: DepRealEnv) {
			r.serverState = this.mode;
			m.serverState = this.mode;
			if (this.mode === "online") {
				r.serverVersion += 1;
				m.serverVersion = r.serverVersion;
			}
		}
		toString = () => `SetServer(${this.mode})`;
	}

	class CorruptCacheCmd implements fc.AsyncCommand<DepModelState, DepRealEnv> {
		check = () => true;
		async run(m: DepModelState, r: DepRealEnv) {
			mkdirSync(dirname(r.cacheFile), { recursive: true });
			writeFileSync(r.cacheFile, "{not valid json!!!");
			m.cachePresent = true;
			m.cacheValid = false;
		}
		toString = () => "CorruptCache()";
	}

	class LoadCmd implements fc.AsyncCommand<DepModelState, DepRealEnv> {
		check = () => true;
		async run(m: DepModelState, r: DepRealEnv) {
			const res = await runLoad(r);

			if (m.memoizedLive) {
				expect(res.loaded).toHaveLength(1);
				expect(res.warnings).toHaveLength(0);
				return;
			}

			if (m.serverState === "online") {
				expect(res.loaded).toHaveLength(1);
				expect(res.warnings).toHaveLength(0);
				expect(existsSync(r.cacheFile)).toBe(true);
				expect(() => parseDocModel(readFileSync(r.cacheFile, "utf8"))).not.toThrow();
				m.cachePresent = true;
				m.cacheValid = true;
				m.cacheVersion = m.serverVersion;
				m.memoizedLive = true;
				m.memoizedVersion = m.serverVersion;
				return;
			}

			// Server is failing (http500 / invalidJson / offline).
			if (m.cachePresent && m.cacheValid) {
				// Valid cache survives bad server responses and serves offline fallback.
				expect(res.loaded).toHaveLength(1);
				expect(existsSync(r.cacheFile)).toBe(true);
			} else {
				// No valid cache -> fails cleanly with warning; corrupt disk cache must be pruned!
				expect(res.loaded).toHaveLength(0);
				expect(res.warnings).toHaveLength(1);
				if (m.cachePresent && !m.cacheValid) {
					expect(existsSync(r.cacheFile)).toBe(false);
					m.cachePresent = false;
				}
			}
		}
		toString = () => "Load()";
	}

	it("prunes corrupt cache, preserves valid cache on HTTP 500, and recovers online after offline fallback", async () => {
		const cmdArb = fc.commands(
			[
				fc
					.constantFrom<"online" | "http500" | "invalidJson" | "offline">(
						"online",
						"http500",
						"invalidJson",
						"offline",
					)
					.map((mode) => new SetServerCmd(mode)),
				fc.constant(new CorruptCacheCmd()),
				fc.constant(new LoadCmd()),
			],
			{ maxCommands: 8 },
		);

		let runCounter = 0;
		await fc.assert(
			fc.asyncProperty(cmdArb, async (cmds) => {
				runCounter += 1;
				const root = tempDir();
				// Unique URL per trial so the module-level in-process `fetched` map starts clean per run.
				const url = `https://dep-${runCounter}.example/docmodel.json`;
				// Redirect cache dir into this trial's temp root via XDG_CACHE_HOME.
				const prevXdg = process.env.XDG_CACHE_HOME;
				process.env.XDG_CACHE_HOME = join(root, ".xdg-cache");
				const hash = createHash("sha256").update(url).digest("hex");
				const cacheFile = join(cacheHome(), "luaudocs", "models", `${hash}.json`);

				const env: DepRealEnv = {
					root,
					url,
					cacheFile,
					serverState: "offline",
					serverVersion: 0,
					makeValidJson: (v) =>
						modelJson([
							testMod("src/init.luau", `DepV${v}`, {
								members: [testFn("src/init.luau#fn.Dep.ping", "ping", "Dep.ping")],
							}),
						]),
				};

				vi.stubGlobal("fetch", async () => {
					if (env.serverState === "offline") {
						throw new Error("network down");
					}
					if (env.serverState === "http500") {
						return new Response("server error", { status: 500 });
					}
					if (env.serverState === "invalidJson") {
						return new Response("{broken", { status: 200 });
					}
					return new Response(env.makeValidJson(env.serverVersion), { status: 200 });
				});

				try {
					const setup = () => ({
						model: {
							cacheValid: false,
							cachePresent: false,
							cacheVersion: 0,
							memoizedLive: false,
							memoizedVersion: 0,
							serverState: "offline" as const,
							serverVersion: 0,
						},
						real: env,
					});
					await fc.asyncModelRun(setup, cmds);
				} finally {
					if (prevXdg === undefined) {
						delete process.env.XDG_CACHE_HOME;
					} else {
						process.env.XDG_CACHE_HOME = prevXdg;
					}
				}
			}),
			{ numRuns: Math.min(NUM_RUNS, 20) },
		);
	});
});
