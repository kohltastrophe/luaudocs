/** `luaudocs.toml` discovery, parsing (`smol-toml`), and declarative schema validation. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

export const IS_WINDOWS = process.platform === "win32";
export const toPosix = (p: string): string => p.replace(/\\/g, "/");
export const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
export const errorMessage = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);
export const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const INIT_FILES = ["init.luau", "init.d.luau", "init.lua"] as const;
export const requirePathOf = (moduleId: string): string =>
	toPosix(moduleId)
		.replace(/^\.\//, "")
		.replace(/\.d\.luau$/, "")
		.replace(/\.luau?$/, "")
		.replace(/(^|\/)init$/, "");

export interface NavItem {
	text: string;
	link?: string;
	activeMatch?: string;
	items?: NavItem[];
}
export interface HeadTag {
	tag: string;
	attrs?: Record<string, string>;
	content?: string;
}
export interface SocialLink {
	icon: string;
	link: string;
	ariaLabel?: string;
}
export type AccentConfig = string | { light: string; dark?: string };
export type HeroGradientConfig =
	[string, string] | { light: [string, string]; dark?: [string, string] };
export interface AliasConfig {
	url?: string;
	model?: string;
}
export interface LuauDocsConfig {
	title: string;
	description?: string;
	source: {
		entries: string[];
		entryNames?: Record<string, string>;
		include?: string[];
		exclude?: string[];
		projectFile?: string;
		aliases: Record<string, AliasConfig>;
	};
	repo?: { url: string; branch: string };
	site: {
		siteTitle?: string | false;
		logo?: string | false | { light: string; dark: string };
		favicon?: string | false;
		ogImage?: string | false;
		accent?: AccentConfig;
		heroGradient?: HeroGradientConfig;
		footer?: { message?: string; copyright?: string };
		nav?: NavItem[];
		extraNav?: NavItem[];
		socialLinks?: SocialLink[];
		head?: HeadTag[];
	};
	api: { includePrivate: boolean; linkRobloxTypes: boolean; reportUndocumented: boolean };
	docs: {
		dir: string;
		url?: string;
		changelog?: boolean;
		includeReadme: boolean;
		llms: boolean;
		model: boolean;
	};
}

export const DEFAULT_ENTRIES: string[] = Object.freeze(["src"]) as string[];
export const DEFAULT_BRANCH = "main";
export const DEFAULT_DOCS_DIR = ".luaudocs";
export const PROBED_ENTRIES = ["src", "lib"];
export const DEFAULT_ALIASES: Record<string, AliasConfig> = Object.freeze({
	lute: Object.freeze({ url: "https://lute.luau.org/lute" }),
	std: Object.freeze({ url: "https://lute.luau.org/std" }),
	lune: Object.freeze({ url: "https://lune-org.github.io/docs/api-reference" }),
});

const cloneDefaultAliases = (): Record<string, AliasConfig> =>
	Object.fromEntries(Object.entries(DEFAULT_ALIASES).map(([k, v]) => [k, { ...v }]));

export const repoFileUrl = (
	repo: NonNullable<LuauDocsConfig["repo"]>,
	path: string,
	inline = false,
): string => `${repo.url}/${inline ? "raw" : "blob"}/${repo.branch}/${path}`;

export function normalizeUrl(raw: string): string | undefined {
	const text = raw.replace(/\/+$/, "");
	if (!URL.canParse(text)) return undefined;
	const { protocol } = new URL(text);
	return protocol === "http:" || protocol === "https:" ? text : undefined;
}

export function normalizeGitRepoUrl(raw: string): string | undefined {
	const candidate = raw
		.trim()
		.replace(/^(?:git@github\.com:|ssh:\/\/(?:[^@/]+@)?github\.com\/)/i, "https://github.com/")
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "");
	const normalized = normalizeUrl(candidate);
	if (normalized === undefined) return undefined;
	const parsed = new URL(normalized);
	if (parsed.username !== "" || parsed.password !== "") {
		parsed.username = "";
		parsed.password = "";
		return normalizeUrl(parsed.href);
	}
	return normalized;
}

class ConfigError extends Error {}
function fail(path: string, expected: string): never {
	throw new ConfigError(`luaudocs.toml: ${path}: expected ${expected}`);
}
type Coercer<T = unknown> = (v: unknown, p: string) => T;
type FieldSpec<T = unknown> = { coerce: Coercer<T>; required?: true; fallback?: () => T };
type TableSchema = Record<string, FieldSpec>;

const kp = (p: string, k: string) => (p === "" ? k : `${p}.${k}`);
const asTable: Coercer<Record<string, unknown>> = (v, p) => (isRecord(v) ? v : fail(p, "a table"));
const asStr: Coercer<string> = (v, p) => (typeof v === "string" ? v : fail(p, "a string"));
const asBool: Coercer<boolean> = (v, p) => (typeof v === "boolean" ? v : fail(p, "a boolean"));
const asStrArr: Coercer<string[]> = (v, p) =>
	Array.isArray(v) && v.every((x) => typeof x === "string")
		? (v as string[])
		: fail(p, "an array of strings");
const asUrl: Coercer<string> = (v, p) => normalizeUrl(asStr(v, p)) ?? fail(p, "an http(s) URL");

function validateTable<T>(value: unknown, path: string, schema: TableSchema): T {
	const raw = asTable(value, path);
	const out: Record<string, unknown> = {};
	for (const k of Object.keys(raw)) {
		if (!Object.hasOwn(schema, k))
			throw new ConfigError(`luaudocs.toml: unknown key ${kp(path, k)}`);
	}
	for (const [k, s] of Object.entries(schema)) {
		if (raw[k] !== undefined) out[k] = s.coerce(raw[k], kp(path, k));
		else if (s.required) out[k] = s.coerce(undefined, kp(path, k));
		else if (s.fallback) out[k] = s.fallback();
	}
	return out as T;
}

const opt = <T>(coerce: Coercer<T>): FieldSpec<T> => ({ coerce });
const req = <T>(coerce: Coercer<T>): FieldSpec<T> => ({ coerce, required: true });
const def = <T>(coerce: Coercer<T>, fallback: () => T): FieldSpec<T> => ({ coerce, fallback });
const sub =
	<T>(schema: TableSchema): Coercer<T> =>
	(v, p) =>
		validateTable<T>(v, p, schema);

const asModelSource: Coercer<string> = (v, p) => {
	const t = asStr(v, p);
	if (t.trim() === "") fail(p, "a non-empty path or http(s) URL");
	if (/^[a-z][a-z0-9+.-]+:/i.test(t) && !normalizeUrl(t)) fail(p, "a local path or http(s) URL");
	return t;
};
const ALIAS_SCHEMA: TableSchema = { url: opt(asUrl), model: opt(asModelSource) };
const asAliases: Coercer<Record<string, AliasConfig>> = (v, p) => {
	const merged = cloneDefaultAliases();
	for (const [k, entry] of Object.entries(asTable(v, p))) {
		const name = k.replace(/^@/, "").toLowerCase();
		const ep = kp(p, k);
		if (entry === false) delete merged[name];
		else if (entry === true) merged[name] = {};
		else if (typeof entry === "string") merged[name] = { url: asUrl(entry, ep) };
		else if (isRecord(entry)) {
			const a = validateTable<AliasConfig>(entry, ep, ALIAS_SCHEMA);
			if (a.model !== undefined && a.url === undefined) {
				fail(kp(ep, "url"), "a URL beside model, the site it was published from");
			}
			merged[name] = a;
		} else fail(ep, "a URL, a table with url and model, true, or false");
	}
	return merged;
};
const asNavItems: Coercer<NavItem[]> = (v, p) => {
	if (!Array.isArray(v)) fail(p, "an array of nav items");
	return v.map((item, i) => {
		const ip = `${p}[${i}]`;
		const nav = validateTable<NavItem>(item, ip, {
			text: req(asStr),
			link: opt(asStr),
			activeMatch: opt(asStr),
			items: opt(asNavItems),
		});
		if (nav.link === undefined && nav.items === undefined) {
			fail(ip, "a nav item with a link or items");
		}
		return nav;
	});
};
const asHeadTags: Coercer<HeadTag[]> = (v, p) => {
	if (!Array.isArray(v)) fail(p, "an array of head entries");
	return v.map((item, i) =>
		validateTable<HeadTag>(item, `${p}[${i}]`, {
			tag: req(asStr),
			content: opt(asStr),
			attrs: opt((av, ap) => {
				const raw = asTable(av, ap);
				for (const [k, a] of Object.entries(raw)) asStr(a, `${ap}.${k}`);
				return raw as Record<string, string>;
			}),
		}),
	);
};
const asStrOrFalse: Coercer<string | false> = (v, p) =>
	v === false || v === "" ? false : typeof v === "string" ? v : fail(p, "a string or false");
const asLogo: Coercer<string | false | { light: string; dark: string }> = (v, p) =>
	v === false
		? false
		: typeof v === "string"
			? v
			: validateTable(v, p, { light: req(asStr), dark: req(asStr) });
const UNSAFE_CSS_RE = /[;{}<>\\]|url\s*\(|[\r\n\0]/i;
const asColor: Coercer<string> = (v, p) => {
	const s = asStr(v, p).trim();
	if (!s || UNSAFE_CSS_RE.test(s)) fail(p, "a CSS color value");
	return s;
};
const asAccent: Coercer<AccentConfig> = (v, p) =>
	typeof v === "string"
		? asColor(v, p)
		: validateTable(v, p, { light: req(asColor), dark: opt(asColor) });
const asColorPair: Coercer<[string, string]> = (v, p) => {
	if (!Array.isArray(v) || v.length !== 2) fail(p, "a two-color array [from, to]");
	return [asColor(v[0], `${p}[0]`), asColor(v[1], `${p}[1]`)];
};
const asHeroGradient: Coercer<HeroGradientConfig> = (v, p) =>
	Array.isArray(v)
		? asColorPair(v, p)
		: validateTable(v, p, { light: req(asColorPair), dark: opt(asColorPair) });
const asSocialLinks: Coercer<SocialLink[]> = (v, p) => {
	if (!Array.isArray(v)) fail(p, "an array of social links");
	return v.map((item, i) =>
		validateTable<SocialLink>(item, `${p}[${i}]`, {
			icon: req(asStr),
			link: req(asUrl),
			ariaLabel: opt(asStr),
		}),
	);
};

interface ParsedEntries {
	entries: string[];
	entryNames?: Record<string, string>;
}
const asEntries: Coercer<ParsedEntries> = (v, p) => {
	if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
		return { entries: [...(v as string[])] };
	}
	if (isRecord(v)) {
		const entries: string[] = [];
		const entryNames: Record<string, string> = {};
		for (const [name, rawPath] of Object.entries(v)) {
			const trimmedName = name.trim();
			if (!trimmedName) fail(kp(p, name), "a non-empty entry name");
			const entryPath = asStr(rawPath, kp(p, name)).trim();
			if (!entryPath) fail(kp(p, name), "a non-empty path");
			entries.push(entryPath);
			entryNames[toPosix(entryPath).replace(/^\.\//, "").replace(/\/+$/, "")] = trimmedName;
		}
		return { entries, entryNames };
	}
	fail(p, "an array of strings or a table of entry paths");
};

const SOURCE_SCHEMA: TableSchema = {
	entries: def(asEntries, () => ({ entries: [...DEFAULT_ENTRIES] })),
	include: opt(asStrArr),
	exclude: opt(asStrArr),
	projectFile: opt(asStr),
	aliases: def(asAliases, cloneDefaultAliases),
};
const asSource: Coercer<LuauDocsConfig["source"]> = (v, p) => {
	const raw = validateTable<
		Omit<LuauDocsConfig["source"], "entries"> & { entries: ParsedEntries }
	>(v, p, SOURCE_SCHEMA);
	const out: LuauDocsConfig["source"] = {
		entries: raw.entries.entries,
		aliases: raw.aliases,
	};
	if (raw.entries.entryNames !== undefined) out.entryNames = raw.entries.entryNames;
	if (raw.include !== undefined) out.include = raw.include;
	if (raw.exclude !== undefined) out.exclude = raw.exclude;
	if (raw.projectFile !== undefined) out.projectFile = raw.projectFile;
	return out;
};
const REPO_SCHEMA: TableSchema = { url: req(asUrl), branch: def(asStr, () => DEFAULT_BRANCH) };
const asRepo: Coercer<LuauDocsConfig["repo"]> = (v, p) =>
	v === false ? undefined : validateTable<NonNullable<LuauDocsConfig["repo"]>>(v, p, REPO_SCHEMA);
const SITE_SCHEMA: TableSchema = {
	siteTitle: opt(asStrOrFalse),
	logo: opt(asLogo),
	favicon: opt(asStrOrFalse),
	ogImage: opt(asStrOrFalse),
	accent: opt(asAccent),
	heroGradient: opt(asHeroGradient),
	footer: opt(sub({ message: opt(asStr), copyright: opt(asStr) })),
	nav: opt(asNavItems),
	extraNav: opt(asNavItems),
	socialLinks: opt(asSocialLinks),
	head: opt(asHeadTags),
};
const API_SCHEMA: TableSchema = {
	includePrivate: def(asBool, () => false),
	linkRobloxTypes: def(asBool, () => true),
	reportUndocumented: def(asBool, () => false),
};
const DOCS_SCHEMA: TableSchema = {
	dir: def(asStr, () => DEFAULT_DOCS_DIR),
	url: opt(asUrl),
	changelog: opt(asBool),
	includeReadme: def(asBool, () => false),
	llms: def(asBool, () => true),
	model: def(asBool, () => true),
};

export function validateConfig(data: unknown, fallbackTitle?: string): LuauDocsConfig {
	const raw = asTable(data, "(root)");
	if (raw.title === undefined && fallbackTitle === undefined) {
		throw new ConfigError("luaudocs.toml: title is required");
	}
	const sec = <T>(s: TableSchema) => def(sub<T>(s), () => validateTable<T>({}, "", s));
	return validateTable<LuauDocsConfig>(raw, "", {
		title: fallbackTitle !== undefined ? def(asStr, () => fallbackTitle) : req(asStr),
		description: opt(asStr),
		source: def(asSource, () => asSource({}, "source")),
		repo: opt(asRepo),
		site: sec(SITE_SCHEMA),
		api: sec(API_SCHEMA),
		docs: sec(DOCS_SCHEMA),
	});
}

export function parseConfig(tomlText: string, fallbackTitle?: string): LuauDocsConfig {
	let data: unknown;
	try {
		data = parseToml(tomlText);
	} catch (error) {
		throw new ConfigError(`luaudocs.toml: ${errorMessage(error)}`);
	}
	return validateConfig(data, fallbackTitle);
}

export function parseUrlFlag(value: string): string {
	return (
		normalizeUrl(value) ??
		(() => {
			throw new ConfigError(`--url: expected an http(s) URL, got ${JSON.stringify(value)}`);
		})()
	);
}

export interface LoadedConfig {
	config: LuauDocsConfig;
	root: string;
	configPath?: string;
}

function findConfig(startDir: string): string | undefined {
	for (let dir = resolve(startDir); ;) {
		const candidate = join(dir, "luaudocs.toml");
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function hasDluauFile(dirPath: string): boolean {
	if (!existsSync(dirPath)) return false;
	for (const e of readdirSync(dirPath, { withFileTypes: true })) {
		if (e.name.startsWith(".")) continue;
		if (
			e.isDirectory()
				? hasDluauFile(join(dirPath, e.name))
				: e.isFile() && e.name.endsWith(".d.luau")
		) {
			return true;
		}
	}
	return false;
}

export function probeEntries(root: string, order: string[], requireInit: boolean): string[] {
	return order.filter((dir) => {
		const dirPath = join(root, dir);
		if (!requireInit) return existsSync(dirPath);
		return INIT_FILES.some((init) => existsSync(join(dirPath, init))) || hasDluauFile(dirPath);
	});
}

export interface InferredMeta {
	title?: string;
	description?: string;
	repo?: { url: string; branch: string };
}

function readJsonRecord(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function readTomlRecord(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const parsed = parseToml(readFileSync(file, "utf8"));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function nonEmptyStr(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function stripScope(name: string): string {
	const slash = name.lastIndexOf("/");
	return slash === -1 ? name : name.slice(slash + 1);
}

function resolveGitDir(root: string): string | undefined {
	const dotGit = join(root, ".git");
	if (!existsSync(dotGit)) return undefined;
	try {
		if (statSync(dotGit).isDirectory()) return dotGit;
		const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
		return m?.[1] ? resolve(root, m[1].trim()) : undefined;
	} catch {
		return undefined;
	}
}

function resolveGitConfigPath(gitDir: string): string | undefined {
	const direct = join(gitDir, "config");
	if (existsSync(direct)) return direct;
	const commonFile = join(gitDir, "commondir");
	if (!existsSync(commonFile)) return undefined;
	const commonDir = readFileSync(commonFile, "utf8").trim();
	if (!commonDir) return undefined;
	const shared = join(resolve(gitDir, commonDir), "config");
	return existsSync(shared) ? shared : undefined;
}

function readGitRepo(root: string): { url: string; branch: string } | undefined {
	const gitDir = resolveGitDir(root);
	if (!gitDir) return undefined;
	let url: string | undefined;
	try {
		const cfgPath = resolveGitConfigPath(gitDir);
		if (cfgPath) {
			const cfg = readFileSync(cfgPath, "utf8");
			const section = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
			const urlMatch = section ? /^\s*url\s*=\s*(.+)$/m.exec(section[1]!) : null;
			if (urlMatch?.[1]) url = normalizeGitRepoUrl(urlMatch[1]);
		}
	} catch {
		// Unreadable git config; skip repo inference.
	}
	if (!url) return undefined;
	let branch = DEFAULT_BRANCH;
	try {
		const headPath = join(gitDir, "HEAD");
		if (existsSync(headPath)) {
			const head = readFileSync(headPath, "utf8").trim();
			const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
			if (ref?.[1]) branch = ref[1].trim();
		}
	} catch {
		// Detached or unreadable HEAD; keep default branch.
	}
	return { url, branch };
}

/** Infers title, description, and repo metadata from project manifests and `.git`. */
export function inferProjectMeta(root: string): InferredMeta {
	const rojo = readJsonRecord(join(root, "default.project.json"));
	const wally = readTomlRecord(join(root, "wally.toml"));
	const pesde = readTomlRecord(join(root, "pesde.toml"));
	const pkg = readJsonRecord(join(root, "package.json"));
	const wallyPkg = wally && isRecord(wally.package) ? wally.package : undefined;
	const pesdePkg = pesde && isRecord(pesde.package) ? pesde.package : undefined;

	const rawTitle =
		nonEmptyStr(rojo?.name) ??
		(nonEmptyStr(wallyPkg?.name) ? stripScope(nonEmptyStr(wallyPkg?.name)!) : undefined) ??
		(nonEmptyStr(pesdePkg?.name) ? stripScope(nonEmptyStr(pesdePkg?.name)!) : undefined) ??
		(nonEmptyStr(pkg?.name) ? stripScope(nonEmptyStr(pkg?.name)!) : undefined);
	const description =
		nonEmptyStr(wallyPkg?.description) ??
		nonEmptyStr(pesdePkg?.description) ??
		nonEmptyStr(pkg?.description);

	const manifestRepoRaw =
		nonEmptyStr(pesdePkg?.repository) ??
		nonEmptyStr(pkg?.repository) ??
		(isRecord(pkg?.repository) ? nonEmptyStr(pkg.repository.url) : undefined);
	const manifestRepoUrl = manifestRepoRaw
		? normalizeGitRepoUrl(manifestRepoRaw.replace(/^git\+/, ""))
		: undefined;
	const gitRepo = readGitRepo(root);
	const repo =
		gitRepo ?? (manifestRepoUrl ? { url: manifestRepoUrl, branch: DEFAULT_BRANCH } : undefined);

	return {
		...(rawTitle !== undefined ? { title: rawTitle } : {}),
		...(description !== undefined ? { description } : {}),
		...(repo !== undefined ? { repo } : {}),
	};
}

function applyInferredMeta(
	config: LuauDocsConfig,
	meta: InferredMeta,
	repoDisabled: boolean,
): LuauDocsConfig {
	if (config.description === undefined && meta.description !== undefined) {
		config.description = meta.description;
	}
	if (!repoDisabled && config.repo === undefined && meta.repo !== undefined) {
		config.repo = { ...meta.repo };
	}
	return config;
}

export function defaultConfig(root: string): LuauDocsConfig {
	const entries = probeEntries(root, PROBED_ENTRIES, false);
	if (entries.length === 0) {
		throw new ConfigError(
			`no luaudocs.toml found in ${root} or any parent directory, and no ${PROBED_ENTRIES.join(
				"/ or ",
			)}/ to document (run \`luaudocs init\` to create a config)`,
		);
	}
	const meta = inferProjectMeta(root);
	return applyInferredMeta(
		validateConfig({ source: { entries } }, meta.title ?? (basename(root) || "Documentation")),
		meta,
		false,
	);
}

export interface PathOps {
	resolve: (...paths: string[]) => string;
	relative: (from: string, to: string) => string;
	isAbsolute: (path: string) => boolean;
}

export function normalizeDocsDir(
	config: LuauDocsConfig,
	root: string,
	pathOps: PathOps = { resolve, relative, isAbsolute },
): LuauDocsConfig {
	const raw = toPosix(config.docs.dir);
	const resolvedRoot = pathOps.resolve(root);
	const rel = toPosix(pathOps.relative(resolvedRoot, pathOps.resolve(resolvedRoot, raw)));
	if (
		/^[A-Za-z]:(?![/])/.test(raw) ||
		/^[A-Za-z]:/.test(rel) ||
		rel === "" ||
		rel === ".." ||
		rel.startsWith("../") ||
		pathOps.isAbsolute(rel)
	) {
		fail(
			"docs.dir",
			`a directory inside the project, not its root or outside it (got ${JSON.stringify(config.docs.dir)})`,
		);
	}
	config.docs.dir = rel;
	return config;
}

export function loadConfig(startDir: string): LoadedConfig {
	const resolvedStart = resolve(startDir);
	if (!existsSync(resolvedStart) || !statSync(resolvedStart).isDirectory()) {
		throw new ConfigError(`directory not found: ${startDir}`);
	}
	const configPath = findConfig(resolvedStart);
	if (configPath === undefined) {
		return { config: defaultConfig(resolvedStart), root: resolvedStart };
	}
	const root = dirname(configPath);
	const rawText = readFileSync(configPath, "utf8");
	let parsedData: unknown;
	try {
		parsedData = parseToml(rawText);
	} catch (error) {
		throw new ConfigError(`luaudocs.toml: ${errorMessage(error)}`);
	}
	const meta = inferProjectMeta(root);
	const repoDisabled = isRecord(parsedData) && parsedData.repo === false;
	const config = applyInferredMeta(
		validateConfig(parsedData, meta.title ?? (basename(root) || "Documentation")),
		meta,
		repoDisabled,
	);
	return {
		config: normalizeDocsDir(config, root),
		root,
		configPath,
	};
}
