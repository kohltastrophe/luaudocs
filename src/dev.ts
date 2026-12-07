/**
 * `luaudocs dev` watcher: watches all discovered source roots (entries,
 * cross-dir requires, `.luaurc` alias targets, nested project files, and local
 * alias models), caches unchanged halves without poisoning the cache on error
 * builds, and coordinates live VitePress HMR.
 */
import { existsSync, mkdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import pc from "picocolors";
import {
	createContext,
	ensureVitepress,
	GENERATED_PATHS,
	runBuild,
	spawnVitepress,
	type BuildContext,
	type RenderedModel,
	type VitepressProcess,
} from "./build";
import { isRecord } from "./config";
import { LOCAL_LLMS_FILE } from "./llms";
import type { GuideItem } from "./site";

export interface DevOptions {
	startDir: string;
	vitepressArgs?: string[];
}

const under = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

function luaurcAliasDirs(root: string): string[] {
	const file = join(root, ".luaurc");
	if (!existsSync(file)) return [];
	try {
		const stripped = readFileSync(file, "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/(^|[^:\\])\/\/[^\n]*/g, "$1")
			.replace(/,\s*([}\]])/g, "$1");
		const data = JSON.parse(stripped) as unknown;
		if (!isRecord(data) || !isRecord(data.aliases)) return [];
		const dirs: string[] = [];
		for (const target of Object.values(data.aliases)) {
			if (typeof target !== "string") continue;
			const abs = resolve(root, target);
			if (under(abs, root) && existsSync(abs)) {
				const st = statSync(abs, { throwIfNoEntry: false });
				if (st) dirs.push(st.isDirectory() ? abs : dirname(abs));
			}
		}
		return dirs;
	} catch {
		return [];
	}
}

/** Resolves the minimal deduplicated set of recursive watched directories for extractor inputs. */
function resolveSourceRoots(context: BuildContext, rendered?: RenderedModel): string[] {
	const candidates: string[] = [];
	const addPath = (abs: string) => {
		const st = statSync(abs, { throwIfNoEntry: false });
		if (st) {
			candidates.push(st.isDirectory() ? abs : dirname(abs));
			return;
		}
		const parent = dirname(abs);
		if (parent !== context.root && statSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
			candidates.push(parent);
		}
	};

	for (const entry of context.config.source.entries) addPath(resolve(context.root, entry));
	for (const mod of rendered?.model.modules ?? []) addPath(resolve(context.root, mod.id));
	if (context.config.source.projectFile) {
		addPath(resolve(context.root, context.config.source.projectFile));
	}
	for (const alias of Object.values(context.config.source.aliases)) {
		if (alias.model && !/^https?:\/\//i.test(alias.model)) {
			addPath(resolve(context.root, alias.model));
		}
	}
	candidates.push(...luaurcAliasDirs(context.root));

	const filtered = candidates
		.filter((dir) => dir !== context.root && !under(dir, context.docsDir))
		.sort((a, b) => a.length - b.length);
	const deduped: string[] = [];
	for (const dir of filtered) {
		if (!deduped.some((anc) => under(dir, anc))) deduped.push(dir);
	}
	return deduped;
}

function extraModelFiles(context: BuildContext): Set<string> {
	const files = new Set<string>();
	if (context.config.source.projectFile) {
		files.add(resolve(context.root, context.config.source.projectFile));
	}
	for (const alias of Object.values(context.config.source.aliases)) {
		if (alias.model && !/^https?:\/\//i.test(alias.model)) {
			files.add(resolve(context.root, alias.model));
		}
	}
	return files;
}

function reloadDevContext(
	startDir: string,
	current: BuildContext,
	docsDir: string,
	shutdown: () => void,
): BuildContext | undefined {
	let next: BuildContext;
	try {
		next = createContext(startDir);
	} catch (error) {
		console.error(pc.red(`${(error as Error).message} (keeping the previous config)`));
		return undefined;
	}
	if (next.configPath === undefined && current.configPath !== undefined) {
		console.error(pc.red(`${current.configPath} removed (keeping the previous config)`));
		return undefined;
	}
	if (next.docsDir !== docsDir) {
		console.log(pc.yellow("[docs] dir moved; restart `dev` to serve the new directory"));
		shutdown();
		return undefined;
	}
	return next;
}

export async function runDev(options: DevOptions): Promise<void> {
	let context = createContext(options.startDir);
	const { docsDir } = context;
	const dropped = GENERATED_PATHS.filter((r) => r !== "index.md").map((r) => join(docsDir, r));
	const roots = new Set<string>();
	const watchers: FSWatcher[] = [];
	const state: {
		configDirty: boolean;
		modelDirty: boolean;
		lastRendered?: RenderedModel;
		guidesDirty: boolean;
		lastGuides?: GuideItem[];
	} = { configDirty: false, modelDirty: true, guidesDirty: true };

	let stopping = false;
	let pending = false;
	let running = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let server: VitepressProcess | undefined;
	let resolveStop: (() => void) | undefined;
	const stopped = new Promise<void>((r) => {
		resolveStop = r;
	});

	const closeWatchers = () => {
		for (const w of watchers) w.close();
		watchers.length = 0;
	};
	const onSignal = () => shutdown();
	const shutdown = () => {
		stopping = true;
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		clearTimeout(timer);
		closeWatchers();
		server?.child.kill("SIGINT");
		if (server && typeof server.child.once === "function") {
			setTimeout(() => resolveStop?.(), 100).unref();
		} else {
			resolveStop?.();
		}
	};

	const ignored = (path: string) =>
		path.split(sep).some((p) => p === "node_modules" || p === ".git") ||
		dropped.some((prefix) => under(path, prefix)) ||
		path === join(context.root, LOCAL_LLMS_FILE);

	const touchesModel = (path: string) => {
		if (extraModelFiles(context).has(resolve(path))) return true;
		if (under(path, docsDir)) return false;
		const name = basename(path);
		return name !== "README.md" && name !== "CHANGELOG.md";
	};

	const bindWatchers = () => {
		closeWatchers();
		const listen = (dir: string, recursive: boolean) => {
			try {
				const w = watch(dir, { recursive }, (_ev, file) => onEvent(join(dir, file ?? "")));
				w.on("error", () => {});
				watchers.push(w);
			} catch {
				// Directory disappeared; next config reload or event rebinds.
			}
		};
		roots.clear();
		for (const dir of resolveSourceRoots(context, state.lastRendered)) {
			roots.add(dir);
			listen(dir, true);
		}
		listen(context.root, false);
		mkdirSync(docsDir, { recursive: true });
		listen(docsDir, true);
	};

	const syncSourceWatchers = () => {
		const next = resolveSourceRoots(context, state.lastRendered);
		if (next.length !== roots.size || next.some((d) => !roots.has(d))) bindWatchers();
	};

	const runPass = async (label: string) => {
		const startedAt = Date.now();
		if (state.configDirty) {
			state.configDirty = false;
			const next = reloadDevContext(options.startDir, context, docsDir, shutdown);
			if (next) {
				context = next;
				state.modelDirty = true;
				state.guidesDirty = true;
				bindWatchers();
				label = "config reload";
			}
		}
		if (stopping) return;
		syncSourceWatchers();
		const cached = state.modelDirty ? undefined : state.lastRendered;
		state.modelDirty = false;
		const cachedGuides = state.guidesDirty ? undefined : state.lastGuides;
		state.guidesDirty = false;
		try {
			const { model, result, guides, counts, summary } = await runBuild(context, {
				llms: false,
				rendered: cached,
				guides: cachedGuides,
			});
			// Never overwrite the good model cache when extraction produced parse errors.
			if (counts.errors === 0) {
				state.lastRendered = { model, result };
				syncSourceWatchers();
			}
			state.lastGuides = guides;
			console.log(
				pc.dim(
					`${label}: ${summary.written} written, ${summary.deleted} deleted, ${summary.unchanged} unchanged (${Date.now() - startedAt}ms)`,
				),
			);
		} catch (error) {
			if (cached === undefined) state.modelDirty = true;
			if (cachedGuides === undefined) state.guidesDirty = true;
			console.error(pc.red(`${label} failed: ${(error as Error).message}`));
		}
	};

	const drain = async (label = "rebuild") => {
		running = true;
		try {
			while (pending && !stopping) {
				pending = false;
				await runPass(label);
				label = "rebuild";
			}
		} finally {
			running = false;
		}
	};

	const onEvent = (path: string) => {
		if (stopping || ignored(path)) return;
		if (resolve(path) === resolve(context.configPath ?? join(context.root, "luaudocs.toml"))) {
			state.configDirty = true;
		} else if (touchesModel(path)) {
			state.modelDirty = true;
			syncSourceWatchers();
		} else if (under(path, docsDir)) {
			state.guidesDirty = true;
		}
		pending = true;
		if (!running) {
			clearTimeout(timer);
			timer = setTimeout(() => void drain(), 150);
		}
	};

	try {
		bindWatchers();
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
		pending = true;
		await drain("initial build");
		if (!stopping) {
			console.log(pc.dim(`watching ${[...roots, context.root, docsDir].join(", ")}`));
			await ensureVitepress(docsDir);
			if (!stopping) {
				server = spawnVitepress(docsDir, "dev", options.vitepressArgs ?? []);
				server.done.catch(() => {});
				try {
					await Promise.race([server.done, stopped]);
				} catch (error) {
					if (!stopping) throw error;
				}
			}
		}
	} finally {
		shutdown();
	}
}
