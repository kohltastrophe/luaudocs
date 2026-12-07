/**
 * Build pipeline: loads config, runs the extractor, emits Markdown, syncs
 * generated files to disk, and spawns the docs-local VitePress binary.
 */
import { existsSync, readFileSync } from "node:fs";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import pc from "picocolors";
import pkg from "../package.json";
import { IS_WINDOWS, loadConfig, parseUrlFlag } from "./config";
import { formatDocModel } from "./docmodel";
import { printWarnings, renderProject, type RenderedModel, type RenderedProject } from "./render";
import {
	API_DIR,
	apiPageFile,
	SITE_DEPENDENCIES,
	syncDir,
	syncFile,
	type BuildContext,
	type SyncSummary,
} from "./pages";
import { collectGuides, syncSite, type GuideItem } from "./site";
import { syncLlms } from "./llms";

export type { BuildContext, RenderedModel };

export function createContext(startDir: string, overrides?: { url?: string }): BuildContext {
	const { config, root, configPath } = loadConfig(startDir);
	if (overrides?.url !== undefined) config.docs.url = parseUrlFlag(overrides.url);
	const docsDir = resolve(root, config.docs.dir);
	return { config, root, configPath, docsDir, apiDir: join(docsDir, API_DIR) };
}

export const GENERATED_PATHS = [
	API_DIR,
	".vitepress",
	"changelog.md",
	".gitignore",
	"index.md",
	"package.json",
	"public/_headers",
	"public/llms.txt",
	"public/llms-full.txt",
	"public/docmodel.json",
] as const;

export interface BuildOutcome extends RenderedProject {
	guides: GuideItem[];
	summary: SyncSummary;
}

export async function runBuild(
	context: BuildContext,
	options?: { llms?: boolean; rendered?: RenderedModel; guides?: GuideItem[] },
): Promise<BuildOutcome> {
	const guides = options?.guides ?? collectGuides(context.docsDir);
	const { model, result, counts } = await renderProject(context, options?.rendered);
	const hasErrors = counts.errors > 0;
	if (hasErrors) {
		console.warn(
			pc.yellow("warning: extraction reported errors; keeping previously generated pages"),
		);
	}
	const apiFiles = new Map(result.pages);
	if (result.apiIndex !== undefined && !hasErrors) {
		apiFiles.set(apiPageFile("index"), result.apiIndex);
	}
	const summary = syncDir(context.apiDir, apiFiles, !hasErrors);
	const warnings = syncSite(context, {
		guides,
		apiSidebar: hasErrors ? undefined : result.sidebar,
		apiTrails: hasErrors ? undefined : result.trails,
		hasErrors,
	});
	if (!hasErrors && options?.llms !== false) syncLlms(context, guides, result);
	if (!hasErrors) {
		syncFile(
			join(context.docsDir, "public", "docmodel.json"),
			context.config.docs.model ? formatDocModel(model) : undefined,
		);
	}
	counts.warnings += printWarnings(warnings);
	return { result, model, guides, counts, summary };
}

/*
 * ----------------------------------------------------------------- vitepress
 */

function resolveFromDocs(req: NodeJS.Require, name: string, docsRoot: string): string | undefined {
	try {
		return req.resolve(`${name}/package.json`);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
			for (const dir of req.resolve.paths(name) ?? []) {
				const pkgPath = join(dir, name, "package.json");
				if (existsSync(pkgPath)) return pkgPath;
			}
			return join(docsRoot, "node_modules", name, "package.json");
		}
		if (code === "MODULE_NOT_FOUND") return undefined;
		throw error;
	}
}

function waitForChild(
	child: ChildProcess,
	label: string,
	onSpawnError?: (error: Error) => Error,
): Promise<void> {
	return new Promise<void>((settle, reject) => {
		child.on("error", (error) => reject(onSpawnError ? onSpawnError(error) : error));
		child.on("exit", (code, signal) =>
			code === 0
				? settle()
				: reject(
						new Error(
							signal
								? `${label} was killed by ${signal}`
								: `${label} failed (exit ${code})`,
						),
					),
		);
	});
}

export async function ensureVitepress(docsDir: string): Promise<void> {
	const req = createRequire(join(docsDir, "package.json"));
	const resolved = resolveFromDocs(req, "vitepress", docsDir);
	if (resolved !== undefined) {
		const { version } = JSON.parse(readFileSync(resolved, "utf8")) as { version: string };
		if (
			version === pkg.devDependencies.vitepress &&
			SITE_DEPENDENCIES.every(
				(name) => name === "vitepress" || resolveFromDocs(req, name, docsDir) !== undefined,
			)
		) {
			return;
		}
	}
	if (!existsSync(join(docsDir, "package.json"))) return;
	console.log(pc.cyan(`installing the docs site dependencies (npm install in ${docsDir})`));
	const child = spawn("npm", ["install", "--no-fund", "--no-audit"], {
		cwd: docsDir,
		stdio: "inherit",
		shell: IS_WINDOWS,
	});
	await waitForChild(
		child,
		`npm install in ${docsDir}`,
		() =>
			new Error(
				`could not run npm to install the docs site dependencies; run an install in ${docsDir} yourself`,
			),
	);
}

function vitepressBin(docsDir: string): string {
	const pkgPath = resolveFromDocs(
		createRequire(join(docsDir, "package.json")),
		"vitepress",
		docsDir,
	);
	if (!pkgPath) {
		throw new Error(
			`vitepress is not installed in ${docsDir}; run \`npm install\` in that directory first`,
		);
	}
	const vpPkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
		bin?: string | Record<string, string>;
	};
	const bin = typeof vpPkg.bin === "string" ? vpPkg.bin : vpPkg.bin?.vitepress;
	return join(dirname(pkgPath), bin ?? "bin/vitepress.js");
}

export function execGit(cwd: string, args: string[], timeout = 5_000): Promise<string | undefined> {
	return new Promise((settle) => {
		execFile("git", args, { cwd, timeout }, (err, out) => settle(err ? undefined : out.trim()));
	});
}

export async function unshallowGit(cwd: string): Promise<void> {
	if ((await execGit(cwd, ["rev-parse", "--is-shallow-repository"])) !== "true") return;
	await execGit(cwd, ["fetch", "--quiet", "--unshallow"], 60_000);
}

export interface VitepressProcess {
	child: ChildProcess;
	done: Promise<void>;
}

export function spawnVitepress(
	docsDir: string,
	command: "build" | "dev",
	args: string[] = [],
): VitepressProcess {
	const child = spawn(process.execPath, [vitepressBin(docsDir), command, ".", ...args], {
		cwd: docsDir,
		stdio: "inherit",
	});
	return { child, done: waitForChild(child, `vitepress ${command}`) };
}
