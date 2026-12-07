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
export interface AliasConfig {
	url?: string;
	model?: string;
}
export interface LuauDocsConfig {
	title: string;
	description?: string;
	source: {
		entries: string[];
		include?: string[];
		exclude?: string[];
		projectFile?: string;
		aliases: Record<string, AliasConfig>;
	};
	repo?: { url: string; branch: string };
	site: {
		siteTitle?: string | false;
		logo?: string | { light: string; dark: string };
		favicon?: string;
		ogImage?: string;
		footer?: { message?: string; copyright?: string };
		nav?: NavItem[];
		extraNav?: NavItem[];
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
const asSiteTitle: Coercer<string | false> = (v, p) =>
	v === false || v === "" ? false : typeof v === "string" ? v : fail(p, "a string or false");
const asLogo: Coercer<string | { light: string; dark: string }> = (v, p) =>
	typeof v === "string" ? v : validateTable(v, p, { light: req(asStr), dark: req(asStr) });

const SOURCE_SCHEMA: TableSchema = {
	entries: def(asStrArr, () => [...DEFAULT_ENTRIES]),
	include: opt(asStrArr),
	exclude: opt(asStrArr),
	projectFile: opt(asStr),
	aliases: def(asAliases, cloneDefaultAliases),
};
const REPO_SCHEMA: TableSchema = { url: req(asUrl), branch: def(asStr, () => DEFAULT_BRANCH) };
const SITE_SCHEMA: TableSchema = {
	siteTitle: opt(asSiteTitle),
	logo: opt(asLogo),
	favicon: opt(asStr),
	ogImage: opt(asStr),
	footer: opt(sub({ message: opt(asStr), copyright: opt(asStr) })),
	nav: opt(asNavItems),
	extraNav: opt(asNavItems),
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
	model: def(asBool, () => false),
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
		source: sec(SOURCE_SCHEMA),
		repo: opt(sub(REPO_SCHEMA)),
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

export function defaultConfig(root: string): LuauDocsConfig {
	const entries = probeEntries(root, PROBED_ENTRIES, false);
	if (entries.length === 0) {
		throw new ConfigError(
			`no luaudocs.toml found in ${root} or any parent directory, and no ${PROBED_ENTRIES.join(
				"/ or ",
			)}/ to document (run \`luaudocs init\` to create a config)`,
		);
	}
	return validateConfig({ source: { entries } }, basename(root) || "Documentation");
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
	return {
		config: normalizeDocsDir(
			parseConfig(readFileSync(configPath, "utf8"), basename(root)),
			root,
		),
		root,
		configPath,
	};
}
