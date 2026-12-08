/**
 * `luaudocs init`: scaffolds `luaudocs.toml`, user-owned docs templates, optional
 * Moonwave migration, and the GitHub Pages workflow.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import pc from "picocolors";
import pkg from "../package.json";
import { createContext, execGit } from "./build";
import {
	DEFAULT_BRANCH,
	DEFAULT_DOCS_DIR,
	DEFAULT_ENTRIES,
	errorMessage,
	inferProjectMeta,
	normalizeDocsDir,
	normalizeGitRepoUrl,
	parseConfig,
	PROBED_ENTRIES,
	probeEntries,
	type LuauDocsConfig,
} from "./config";
import { packageRoot } from "./extract";
import { frontmatterBlock } from "./markdown";
import {
	collectMoonwavePages,
	convertMoonwave,
	readMoonwave,
	type MoonwavePages,
	type MoonwaveSource,
} from "./moonwave";
import { filesUnder, isGeneratedFile } from "./pages";
import { printWarnings } from "./render";
import { collectGuides, firstGuidePage, syncSite } from "./site";

const NODE_MAJOR = /\d+/.exec(pkg.engines.node)![0];

export interface InitOptions {
	targetDir: string;
	force?: boolean;
	title?: string;
	description?: string;
	fromMoonwave?: boolean;
}

function configToml(opts: {
	title: string;
	description: string;
	entries: string[];
	repoUrl?: string;
	branch?: string;
	docsDir?: string;
}): string {
	const branchLine =
		opts.branch !== undefined && opts.branch !== DEFAULT_BRANCH
			? `branch = ${JSON.stringify(opts.branch)}`
			: `# branch = ${JSON.stringify(DEFAULT_BRANCH)}`;
	const repo = opts.repoUrl
		? `[repo]\nurl = ${JSON.stringify(opts.repoUrl)}\n${branchLine}`
		: `# [repo]\n# url = "https://github.com/user/repo"\n# branch = ${JSON.stringify(DEFAULT_BRANCH)}`;
	const dir = opts.docsDir
		? `dir = ${JSON.stringify(opts.docsDir)}`
		: `# dir = ${JSON.stringify(DEFAULT_DOCS_DIR)}`;
	return [
		`title = ${JSON.stringify(opts.title)}`,
		`description = ${JSON.stringify(opts.description)}`,
		"",
		"[source]",
		`entries = [${opts.entries.map((e) => JSON.stringify(e)).join(", ")}]`,
		'# exclude = ["**/*.spec.luau"]',
		'# projectFile = "default.project.json"',
		"",
		repo,
		"",
		"# [site]",
		'# accent = "#0077d4"',
		'# siteTitle = "Short Name"',
		'# logo = "/logo.svg"          # auto-detected from public/logo.{svg,png}',
		'# favicon = "/favicon.ico"    # auto-detected from public/favicon.* or logo',
		'# ogImage = "/og.png"         # auto-detected from public/og.{png,jpg,webp}',
		`# footer = { copyright = "© ${opts.title}" }`,
		'# extraNav = [{ text = "FAQ", link = "/faq" }]',
		'# socialLinks = [{ icon = "discord", link = "https://discord.gg/..." }]',
		"",
		"# [api]",
		"# includePrivate = false",
		"# linkRobloxTypes = true",
		"# reportUndocumented = false",
		"",
		"[docs]",
		dir,
		'# url = "https://docs.example.com"',
		"# changelog = true",
		"# includeReadme = true",
		"# llms = false",
		"# model = false",
		"",
	].join("\n");
}

async function detectRepoUrl(targetDir: string): Promise<string | undefined> {
	const remote = await execGit(targetDir, ["remote", "get-url", "origin"]);
	return remote ? normalizeGitRepoUrl(remote) : undefined;
}

async function detectBranch(targetDir: string): Promise<string> {
	const originHead = await execGit(targetDir, [
		"symbolic-ref",
		"--short",
		"refs/remotes/origin/HEAD",
	]);
	const remoteBranch = originHead?.replace(/^origin\//, "") ?? "";
	if (remoteBranch !== "" && /^[^"\\]+$/.test(remoteBranch)) return remoteBranch;
	const headBranch = (await execGit(targetDir, ["symbolic-ref", "--short", "HEAD"])) ?? "";
	return /^[^"\\]+$/.test(headBranch) ? headBranch : DEFAULT_BRANCH;
}

function existingConfig(targetDir: string): LuauDocsConfig | undefined {
	const path = join(targetDir, "luaudocs.toml");
	if (!existsSync(path)) return undefined;
	return normalizeDocsDir(
		parseConfig(readFileSync(path, "utf8"), basename(targetDir)),
		targetDir,
	);
}

type Put = (destRel: string, content: string | Buffer) => void;

function makePut(targetDir: string, force: boolean | undefined) {
	const counts = { created: 0, skipped: 0 };
	const put: Put = (destRel, content) => {
		const dest = join(targetDir, destRel);
		const existing = existsSync(dest) ? readFileSync(dest, "utf8") : undefined;
		if (existing !== undefined && !force && !isGeneratedFile(existing)) {
			console.log(pc.dim(`  skipped (exists)  ${destRel}`));
			counts.skipped += 1;
			return;
		}
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, content);
		console.log(pc.green(`  created           ${destRel}`));
		counts.created += 1;
	};
	return { put, counts };
}

function copyTemplateTree(
	tree: "site" | "project",
	destPrefix: string,
	put: Put,
	tokens: Record<string, string>,
	skip?: (rel: string) => boolean,
): void {
	const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const sub = (text: string, quote: boolean) =>
		text.replace(/@[A-Z_]+@/g, (t) =>
			tokens[t] === undefined ? t : quote ? esc(tokens[t]!) : tokens[t]!,
		);
	const apply = (text: string, destRel: string) => {
		if (destRel.endsWith(".md")) {
			const block = frontmatterBlock(text);
			if (block !== undefined) return sub(block, true) + sub(text.slice(block.length), false);
		}
		return sub(text, false);
	};
	for (const { abs, rel } of filesUnder(join(packageRoot(), "templates", tree))) {
		if (skip?.(rel)) continue;
		const destRel = join(destPrefix, rel.replace(/(^|\/)gitignore$/, "$1.gitignore"));
		put(destRel, apply(readFileSync(abs, "utf8"), destRel));
	}
}

function finalizeMoonwaveInit(
	options: InitOptions,
	source: MoonwaveSource,
	pages: MoonwavePages,
	put: Put,
	existing: LuauDocsConfig | undefined,
): void {
	const { targetDir, force } = options;
	const existingDocsDir = existing?.docs.dir;
	const docsDirName = existingDocsDir ?? DEFAULT_DOCS_DIR;
	const guideLink = firstGuidePage(collectGuides(join(targetDir, docsDirName)));
	const willWriteConfig = existing === undefined || force === true;
	const conversion = convertMoonwave(source, {
		fallbackTitle: options.title ?? source.title ?? basename(targetDir),
		docsDir:
			existingDocsDir !== undefined && existingDocsDir !== DEFAULT_DOCS_DIR
				? existingDocsDir
				: undefined,
		guideLink,
		homeReadme: willWriteConfig ? undefined : existing.docs.includeReadme === true,
	});
	if (
		conversion.homeIndexMd !== undefined &&
		!pages.files.some((p) => p.destRel === "index.md")
	) {
		put(join(docsDirName, "index.md"), conversion.homeIndexMd);
	}
	const report = [...conversion.report, ...pages.report];
	if (report.length > 0) {
		console.log(pc.bold("moonwave conversion:"));
		for (const line of report) console.log(line);
		console.log("");
	}
	put("luaudocs.toml", conversion.configToml);
	const staticDir = join(targetDir, ".moonwave", "static");
	if (existsSync(staticDir)) {
		cpSync(staticDir, join(targetDir, docsDirName, "public"), {
			recursive: true,
			force: false,
			errorOnExist: false,
		});
		console.log(pc.green(`  copied            .moonwave/static/* -> ${docsDirName}/public/`));
	}
}

export async function initProject(options: InitOptions): Promise<void> {
	const { targetDir, force } = options;
	let { title, description } = options;
	let source: MoonwaveSource | undefined;
	let pages: MoonwavePages | undefined;

	const { put, counts } = makePut(targetDir, force);
	const existing = existingConfig(targetDir);
	const docsDirName = existing?.docs.dir ?? DEFAULT_DOCS_DIR;

	if (options.fromMoonwave) {
		const mwPath = ["moonwave.toml", "moonwave.json"]
			.map((n) => join(targetDir, n))
			.find(existsSync);
		if (!mwPath) {
			throw new Error(`--from-moonwave: no moonwave.toml or moonwave.json in ${targetDir}`);
		}
		source = readMoonwave(mwPath);
		pages = collectMoonwavePages(targetDir);
		for (const page of pages.files) put(join(docsDirName, page.destRel), page.content);
		title ??= source.title;
		description ??= source.description;
	}

	const inferred = inferProjectMeta(targetDir);
	const [gitRepoUrl, branch] = await Promise.all([
		detectRepoUrl(targetDir),
		detectBranch(targetDir),
	]);
	const repoUrl = gitRepoUrl ?? inferred.repo?.url;
	const claimed = new Set((pages?.files ?? []).map((p) => p.destRel));
	if (source?.hasHomeBranding) claimed.add("index.md");
	const hasGuides =
		pages?.files.some((p) => p.destRel.startsWith("guide/") && p.destRel.endsWith(".md")) ??
		false;
	const resolvedTitle = title ?? inferred.title ?? basename(targetDir);
	const resolvedDesc = description ?? inferred.description ?? "Documentation";

	if (source === undefined) {
		const probed = probeEntries(targetDir, PROBED_ENTRIES, true);
		put(
			"luaudocs.toml",
			configToml({
				title: resolvedTitle,
				description: resolvedDesc,
				entries: probed.length > 0 ? probed : DEFAULT_ENTRIES,
				repoUrl,
				branch,
				docsDir: docsDirName !== DEFAULT_DOCS_DIR ? docsDirName : undefined,
			}),
		);
	}
	copyTemplateTree(
		"site",
		docsDirName,
		put,
		{ "@TITLE@": resolvedTitle, "@DESCRIPTION@": resolvedDesc },
		(rel) =>
			claimed.has(rel) || (hasGuides && (rel === "index.md" || rel.startsWith("guide/"))),
	);
	if (source !== undefined && pages !== undefined) {
		finalizeMoonwaveInit(options, source, pages, put, existing);
	}
	copyTemplateTree("project", "", put, {
		"@DOCS_DIR@": docsDirName,
		"@BRANCH@": branch,
		"@NODE_MAJOR@": NODE_MAJOR,
	});

	console.log("");
	console.log(`${pc.bold(String(counts.created))} files created, ${counts.skipped} skipped.`);
	// Sync `.vitepress/` once so the site resolves before the first build.
	const context = createContext(targetDir);
	try {
		printWarnings(
			syncSite(context, { guides: collectGuides(context.docsDir), apiSidebar: undefined }),
		);
	} catch (error) {
		throw new Error(`could not generate the .vitepress/ machinery: ${errorMessage(error)}`);
	}
	console.log(`Next: edit ${pc.cyan("luaudocs.toml")}, then run ${pc.cyan("luaudocs dev")}.`);
}
