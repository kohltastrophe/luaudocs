/**
 * Property-based tests for Family F10: stateful `fc.commands` model over
 * `runDev` covering source edits, invalid/deleted TOML, watcher `"error"`
 * events, and `SIGINT`/`SIGTERM` races (B36, B40, B60, INV-23).
 */
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDev } from "../../src/dev";
import { makeTempDirFactory, modelJson, seed } from "../helpers";

const NUM_RUNS = Number(process.env.PBT_RUNS ?? 60);

interface FakeWatcher extends EventEmitter {
	dir: string;
	recursive: boolean;
	closed: boolean;
	close: () => void;
	trigger: (relPath: string) => void;
}

const mocks = vi.hoisted(() => ({
	duringInstall: (): void => {},
	watchers: [] as FakeWatcher[],
	runBuildSpy: vi.fn(),
	spawnVitepress: vi.fn(),
	resolveServer: null as null | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		watch: (
			dir: string,
			opts: { recursive?: boolean } | undefined,
			listener?: (event: string, filename: string | null) => void,
		): FSWatcher => {
			const emitter = new EventEmitter() as FakeWatcher;
			emitter.dir = String(dir);
			emitter.recursive = Boolean(opts?.recursive);
			emitter.closed = false;
			emitter.close = () => {
				emitter.closed = true;
			};
			emitter.trigger = (relPath: string) => {
				if (!emitter.closed) {
					listener?.("change", relPath);
				}
			};
			mocks.watchers.push(emitter);
			return emitter as unknown as FSWatcher;
		},
	};
});

vi.mock("../../src/extract", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/extract")>()),
	runExtractor: async () => JSON.parse(modelJson([])),
}));

vi.mock("../../src/build", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/build")>();
	return {
		...actual,
		runBuild: async (
			context: Parameters<typeof actual.runBuild>[0],
			options?: Parameters<typeof actual.runBuild>[1],
		) => {
			mocks.runBuildSpy(context, options);
			return actual.runBuild(context, options);
		},
		ensureVitepress: async () => mocks.duringInstall(),
		spawnVitepress: (...args: unknown[]) => mocks.spawnVitepress(...args),
	};
});

const tempDir = makeTempDirFactory("luaudocs-pbt-dev-");

describe("F10: stateful runDev watcher & shutdown lifecycle (B36, B40, B60, INV-23)", () => {
	const signals = ["SIGINT", "SIGTERM"] as const;
	let beforeListeners: Map<string, Set<unknown>>;

	const fireSignal = (sig: "SIGINT" | "SIGTERM") => {
		for (const listener of process.listeners(sig)) {
			if (!beforeListeners.get(sig)!.has(listener)) {
				(listener as () => void)();
			}
		}
	};

	beforeEach(() => {
		mocks.duringInstall = () => {};
		mocks.watchers.length = 0;
		mocks.runBuildSpy.mockClear();
		mocks.spawnVitepress.mockReset();
		mocks.resolveServer = null;
		beforeListeners = new Map(
			signals.map((signal) => [signal, new Set(process.listeners(signal))]),
		);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		for (const signal of signals) {
			for (const listener of process.listeners(signal)) {
				if (!beforeListeners.get(signal)!.has(listener)) {
					process.off(signal, listener);
				}
			}
		}
		vi.restoreAllMocks();
	});

	it("never spawns a server after a signal during install and never leaks watchers (B40)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom<"SIGINT" | "SIGTERM">("SIGINT", "SIGTERM"),
				async (sig) => {
					mocks.watchers.length = 0;
					mocks.spawnVitepress.mockClear();
					const dir = tempDir();
					seed(dir, {
						"luaudocs.toml": 'title = "Demo"\n[source]\nentries = ["src"]\n',
						"src/init.luau": "return {}\n",
					});
					mocks.duringInstall = () => {
						fireSignal(sig);
					};

					await runDev({ startDir: dir });

					expect(mocks.spawnVitepress).not.toHaveBeenCalled();
					expect(mocks.watchers.every((w) => w.closed)).toBe(true);
				},
			),
			{ numRuns: Math.min(NUM_RUNS, 12) },
		);
	});

	it("survives arbitrary interleaved edits, invalid/deleted TOML, watcher errors, and shutdown with 0 leaked watchers", async () => {
		type Action =
			| { kind: "sourceEdit" }
			| { kind: "invalidToml" }
			| { kind: "restoreToml" }
			| { kind: "deleteToml" }
			| { kind: "watcherError" };

		const actionArb: fc.Arbitrary<Action> = fc.constantFrom(
			{ kind: "sourceEdit" },
			{ kind: "invalidToml" },
			{ kind: "restoreToml" },
			{ kind: "deleteToml" },
			{ kind: "watcherError" },
		);

		const VALID_TOML = 'title = "Demo"\n[source]\nentries = ["src"]\n';

		await fc.assert(
			fc.asyncProperty(
				fc.array(actionArb, { minLength: 1, maxLength: 6 }),
				fc.constantFrom<"SIGINT" | "SIGTERM">("SIGINT", "SIGTERM"),
				async (actions, stopSig) => {
					mocks.watchers.length = 0;
					mocks.runBuildSpy.mockClear();
					mocks.spawnVitepress.mockReset();

					let releaseServer!: () => void;
					const serverDone = new Promise<void>((res) => {
						releaseServer = res;
					});
					const killSpy = vi.fn(() => releaseServer());
					mocks.spawnVitepress.mockImplementation(() => ({
						child: { kill: killSpy },
						done: serverDone,
					}));
					mocks.duringInstall = () => {};

					const dir = tempDir();
					seed(dir, {
						"luaudocs.toml": VALID_TOML,
						"src/init.luau": "return {}\n",
					});

					const session = runDev({ startDir: dir });
					// Wait until initial server spawn occurs.
					for (
						let i = 0;
						i < 40 && mocks.spawnVitepress.mock.calls.length === 0;
						i += 1
					) {
						await new Promise((r) => setTimeout(r, 5));
					}
					expect(mocks.spawnVitepress).toHaveBeenCalledTimes(1);

					for (const action of actions) {
						const active = mocks.watchers.filter((w) => !w.closed);
						if (action.kind === "sourceEdit") {
							writeFileSync(join(dir, "src/init.luau"), "return { v = 1 }\n");
							active.find((w) => w.dir.endsWith("src"))?.trigger("init.luau");
						} else if (action.kind === "invalidToml") {
							writeFileSync(join(dir, "luaudocs.toml"), "[[[ invalid toml");
							active.find((w) => w.dir === dir)?.trigger("luaudocs.toml");
						} else if (action.kind === "restoreToml") {
							writeFileSync(join(dir, "luaudocs.toml"), VALID_TOML);
							active.find((w) => w.dir === dir)?.trigger("luaudocs.toml");
						} else if (action.kind === "deleteToml") {
							rmSync(join(dir, "luaudocs.toml"), { force: true });
							active.find((w) => w.dir === dir)?.trigger("luaudocs.toml");
						} else if (action.kind === "watcherError") {
							active[0]?.emit("error", new Error("EPERM simulated"));
						}
						await new Promise((r) => setTimeout(r, 5));
					}

					const spawnsBeforeStop = mocks.spawnVitepress.mock.calls.length;
					fireSignal(stopSig);
					await session;

					// Zero leaked watchers on exit, and zero new server spawns after shutdown.
					expect(mocks.watchers.every((w) => w.closed)).toBe(true);
					expect(mocks.spawnVitepress.mock.calls.length).toBe(spawnsBeforeStop);
				},
			),
			{ numRuns: Math.min(NUM_RUNS, 10) },
		);
	});
});
