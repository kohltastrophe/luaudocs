/** Organizes `DocModel` into `PageModel[]` and provides case-flip-safe `syncDir`. */
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import type {
	Badges,
	Class,
	DocModel,
	Fn,
	Inline,
	Member,
	Module,
	Prop,
	Reexport,
	SourceSpan,
	TypeDecl,
} from "./docmodel";
import { compareCodePoints, toPosix, type LuauDocsConfig } from "./config";
import { frontmatter, scanLuauBrackets } from "./markdown";

export { toPosix };
export interface BuildContext {
	config: LuauDocsConfig;
	root: string;
	configPath?: string;
	docsDir: string;
	apiDir: string;
}
export const SITE_DEPENDENCIES = ["vitepress", "vitepress-plugin-group-icons", "vue"] as const;
export const API_DIR = "api";
export const apiHref = (slug: string, anchor?: string): string =>
	`/${API_DIR}/${slug}${anchor ? `#${anchor}` : ""}`;
export const apiPageFile = (slug: string): string => `${slug}.md`;

export function writeIfChanged(absPath: string, content: string | Uint8Array): boolean {
	try {
		const same =
			typeof content === "string"
				? readFileSync(absPath, "utf8") === content
				: readFileSync(absPath).equals(content);
		if (same) return false;
	} catch {
		// Missing or unreadable file.
	}
	mkdirSync(dirname(absPath), { recursive: true });
	writeFileSync(absPath, content);
	return true;
}

export function syncFile(absPath: string, content: string | undefined): void {
	if (content !== undefined) writeIfChanged(absPath, content);
	else if (existsSync(absPath)) rmSync(absPath);
}

export function filesUnder(root: string): Array<{ abs: string; rel: string }> {
	if (!existsSync(root)) return [];
	const results: Array<{ abs: string; rel: string }> = [];
	const seen = new Set<string>();
	const walk = (dir: string) => {
		try {
			const real = realpathSync(dir);
			if (seen.has(real)) return;
			seen.add(real);
		} catch {
			return;
		}
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, e.name);
			if (e.isDirectory()) walk(abs);
			else if (e.isFile()) results.push({ abs, rel: toPosix(relative(root, abs)) });
			else if (e.isSymbolicLink()) {
				const t = statSync(abs, { throwIfNoEntry: false });
				if (t?.isDirectory()) walk(abs);
				else if (t?.isFile()) results.push({ abs, rel: toPosix(relative(root, abs)) });
			}
		}
	};
	walk(root);
	return results.sort((a, b) => compareCodePoints(a.rel, b.rel));
}

export interface SyncSummary {
	written: number;
	deleted: number;
	unchanged: number;
}

const addAncestors = (target: Set<string>, relPath: string) => {
	for (let s = relPath.indexOf("/"); s !== -1; s = relPath.indexOf("/", s + 1)) {
		target.add(relPath.slice(0, s));
	}
};

function indexUniqueLower(items: Iterable<string>): Map<string, string | null> {
	const map = new Map<string, string | null>();
	for (const item of items) {
		const lower = item.toLowerCase();
		map.set(lower, map.has(lower) ? null : item);
	}
	return map;
}

function renameEntryCase(parentPath: string, fromName: string, toName: string): void {
	const from = join(parentPath, fromName);
	const to = join(parentPath, toName);
	const temp = join(parentPath, `.luaudocs-case-${randomUUID().slice(0, 8)}`);
	renameSync(from, temp);
	try {
		renameSync(temp, to);
	} catch (error) {
		try {
			renameSync(temp, from);
		} catch {
			// Best-effort rollback.
		}
		throw error;
	}
}

function scanDisk(dir: string, keepForeign?: (rel: string) => boolean) {
	const files: Array<{ abs: string; rel: string }> = [];
	const dirs: Array<{ name: string; abs: string; rel: string }> = [];
	const presentFiles = new Set<string>();
	const presentDirs = new Set<string>();
	const foreignDirs = new Set<string>();
	for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const abs = join(e.parentPath, e.name);
		const rel = toPosix(relative(dir, abs));
		if (keepForeign?.(rel)) addAncestors(foreignDirs, rel);
		else if (e.isDirectory()) {
			dirs.push({ name: e.name, abs, rel });
			presentDirs.add(rel);
		} else if (e.isFile() || e.isSymbolicLink()) {
			files.push({ abs, rel });
			presentFiles.add(rel);
		}
	}
	return { files, dirs, presentFiles, presentDirs, foreignDirs };
}

function pruneAndRecaseDirs(
	dir: string,
	onDiskDirs: Array<{ name: string; abs: string; rel: string }>,
	keepDirs: Set<string>,
	presentDirs: Set<string>,
	foreignDirs: Set<string>,
): Map<string, string> {
	const live: Array<{ name: string; rel: string }> = [];
	onDiskDirs.sort((a, b) => b.rel.length - a.rel.length);
	for (const { name, abs, rel } of onDiskDirs) {
		if (!foreignDirs.has(rel)) {
			try {
				rmdirSync(abs);
				presentDirs.delete(rel);
				continue;
			} catch {
				// Non-empty directory.
			}
		}
		live.push({ name, rel });
	}
	const dirMap = new Map<string, string>();
	let keepByLower: Map<string, string | null> | undefined;
	for (const { name, rel } of live.reverse()) {
		const parent = posix.dirname(rel);
		const curParent = parent === "." ? "." : (dirMap.get(parent) ?? parent);
		const curRel = curParent === "." ? name : `${curParent}/${name}`;
		if (keepDirs.has(curRel) || foreignDirs.has(rel)) {
			dirMap.set(rel, curRel);
			continue;
		}
		keepByLower ??= indexUniqueLower(keepDirs);
		const kept = keepByLower.get(rel.toLowerCase());
		if (kept != null && curParent === posix.dirname(kept) && !presentDirs.has(kept)) {
			presentDirs.delete(rel);
			presentDirs.add(kept);
			const keptName = posix.basename(kept);
			if (name !== keptName) {
				renameEntryCase(curParent === "." ? dir : join(dir, curParent), name, keptName);
			}
			dirMap.set(rel, kept);
		} else {
			dirMap.set(rel, curRel);
		}
	}
	return dirMap;
}

function recaseFiles(
	dir: string,
	survivors: Array<{ rel: string; kept: string }>,
	dirMap: Map<string, string>,
): void {
	for (const { rel, kept } of survivors) {
		const relDir = posix.dirname(rel);
		const curDir = relDir === "." ? "." : (dirMap.get(relDir) ?? relDir);
		const keptDir = posix.dirname(kept);
		const oldName = posix.basename(rel);
		const keptName = posix.basename(kept);
		if (curDir === keptDir) {
			if (oldName !== keptName) {
				renameEntryCase(keptDir === "." ? dir : join(dir, keptDir), oldName, keptName);
			}
			continue;
		}
		const dest = join(dir, kept);
		mkdirSync(dirname(dest), { recursive: true });
		renameSync(join(dir, curDir === "." ? oldName : `${curDir}/${oldName}`), dest);
		for (let cur = curDir; cur !== "."; cur = posix.dirname(cur)) {
			try {
				rmdirSync(join(dir, cur));
			} catch {
				break;
			}
		}
	}
}

export function syncDir(
	dir: string,
	files: Map<string, string | Uint8Array>,
	deleteStale = true,
	keepForeign?: (relPath: string) => boolean,
): SyncSummary {
	const summary: SyncSummary = { written: 0, deleted: 0, unchanged: 0 };
	if (!existsSync(dir) && files.size === 0) return summary;
	mkdirSync(dir, { recursive: true });

	const keep = new Set<string>();
	const keepDirs = new Set<string>();
	for (const relPath of files.keys()) {
		const canonical = toPosix(relative(dir, join(dir, relPath)));
		keep.add(canonical);
		addAncestors(keepDirs, canonical);
	}
	if (deleteStale) {
		const disk = scanDisk(dir, keepForeign);
		let keepByLower: Map<string, string | null> | undefined;
		const survivors: Array<{ rel: string; kept: string }> = [];
		for (const { abs, rel } of disk.files) {
			if (keep.has(rel)) continue;
			keepByLower ??= indexUniqueLower(keep);
			const kept = keepByLower.get(rel.toLowerCase());
			if (kept != null && !disk.presentFiles.has(kept)) {
				disk.presentFiles.add(kept);
				survivors.push({ rel, kept });
			} else {
				rmSync(abs);
				summary.deleted += 1;
			}
		}
		const dirMap = pruneAndRecaseDirs(
			dir,
			disk.dirs,
			keepDirs,
			disk.presentDirs,
			disk.foreignDirs,
		);
		recaseFiles(dir, survivors, dirMap);
	}
	for (const [relPath, content] of files) {
		if (writeIfChanged(join(dir, relPath), content)) summary.written += 1;
		else summary.unchanged += 1;
	}
	if (deleteStale && files.size === 0) {
		try {
			rmdirSync(dir);
		} catch {
			// Holds foreign files.
		}
	}
	return summary;
}

export const compareTitles = (a: string, b: string): number =>
	compareCodePoints(a.toLowerCase(), b.toLowerCase()) || compareCodePoints(a, b);

export const GENERATED_MARK = "# Generated by luaudocs";
export const GENERATED_COMMENT_MARK = `<!-- ${GENERATED_MARK.slice(2)}`;
export const isGeneratedFile = (content: string): boolean => {
	const head = frontmatter(content) || content;
	return head.startsWith(GENERATED_MARK) || head.startsWith(GENERATED_COMMENT_MARK);
};

const LUAU_KEYWORDS = new Set(
	"and break do else elseif end false for function if in local nil not or repeat return then true until while".split(
		" ",
	),
);
export const memberAccess = (container: string, name: string): string =>
	name.startsWith("[") && name.endsWith("]")
		? `${container}${name}`
		: /^[A-Za-z_]\w*$/.test(name) && !LUAU_KEYWORDS.has(name)
			? `${container}.${name}`
			: `${container}[${JSON.stringify(name)}]`;

export const generatedFrontmatter = (title: string, extra: string[] = []): string =>
	[
		"---",
		`title: ${JSON.stringify(title)}`,
		...extra,
		"editLink: false",
		"lastUpdated: false",
		"---",
	].join("\n");

export const TYPES_HEADING = "Types";
export const MEMBER_HEADINGS = [
	{ text: "Properties", kind: "prop" },
	{ text: "Functions", kind: "function" },
	{ text: "Methods", kind: "method" },
	{ text: "Metamethods", kind: "metamethod" },
] as const;

export interface ReexportInfo {
	from?: string;
	module?: true;
	targetId?: string;
	url?: string;
}
export type PageProp = Prop & { reexport?: ReexportInfo };
export type PageFn = Fn & { reexport?: ReexportInfo };
export type PageMember = PageProp | PageFn;
export type PageType = TypeDecl & { reexport?: ReexportInfo };
export interface PageSection {
	name: string;
	id?: string;
	container: string;
	doc?: string;
	tags?: Badges;
	constructors: string[];
	members: PageMember[];
	source?: SourceSpan;
}
export const membersByKind = (section: PageSection) =>
	MEMBER_HEADINGS.flatMap(({ text, kind }) => {
		const members = section.members.filter((m) => m.kind === kind);
		return members.length > 0 ? [{ text, members }] : [];
	});

export interface PageModel {
	slug: string;
	title: string;
	navTitle?: string;
	moduleId: string;
	instancePath: string[];
	entry: boolean;
	exports: Array<{ moduleId: string; name: string }>;
	doc?: string;
	tags?: Badges;
	sections: PageSection[];
	types: PageType[];
	source: SourceSpan;
	anchors: Record<string, string>;
}
export const displayTitle = (page: PageModel): string => page.navTitle ?? page.title;
export const pageSummaryDoc = (page: PageModel): string | undefined =>
	page.doc ?? page.sections[0]?.doc;
export interface BuildResult {
	pages: PageModel[];
	warnings: string[];
	resolveAlias: (moduleId: string) => string;
}
export const isPrimaryClass = (cls: Class, moduleName: string): boolean =>
	cls.name === moduleName && !cls.within;

const isVis = (m: { visibility: string }, inc: boolean) => inc || m.visibility !== "private";
const hasContent = (s: PageSection) => s.members.length > 0 || Boolean(s.doc);
const isModMount = (re: Reexport) => re.targetMember === undefined;
const withRealm = (tags: Badges, re: Reexport): Badges =>
	re.realm === undefined ? tags : { ...tags, realm: re.realm };

function aliasResolver(model: DocModel): (moduleId: string) => string {
	const aliases = new Map(model.modules.filter((m) => m.aliasOf).map((m) => [m.id, m.aliasOf!]));
	return (id) => {
		let cur = id;
		const seen = new Set<string>();
		while (aliases.has(cur) && !seen.has(cur)) {
			seen.add(cur);
			cur = aliases.get(cur)!;
		}
		return cur;
	};
}

function listedTypeIds(model: DocModel, includePrivate: boolean): Set<string> {
	const decls = new Map(model.modules.flatMap((m) => m.types.map((t) => [t.id, t] as const)));
	const listed = new Set<string>();
	const queue: string[] = [];
	const add = (id: string | undefined) => {
		if (!id || listed.has(id)) return;
		const d = decls.get(id);
		if (d && isVis(d, includePrivate)) {
			listed.add(id);
			queue.push(id);
		}
	};
	const mention = (segs: Inline | undefined) => {
		for (const s of segs ?? []) if (typeof s !== "string") add(s.id);
	};
	for (const m of model.modules) {
		if (m.internal && !includePrivate) continue;
		for (const t of m.types) if (t.exported || t.kind === "typefunction") add(t.id);
		for (const mem of [...m.members, ...m.classes.flatMap((c) => c.members)]) {
			if (isVis(mem, includePrivate))
				mention(mem.kind === "prop" ? mem.type : mem.signature.segs);
		}
	}
	while (queue.length > 0) {
		const d = decls.get(queue.pop()!)!;
		for (const line of d.definition ?? []) mention(line);
		mention(d.params);
		for (const f of d.fields ?? []) mention(f.type);
		for (const g of d.generics) mention(g.default);
	}
	return listed;
}

type Definition = { member?: Member; cls?: Class };

function withSelf(sig: Fn["signature"]): Fn["signature"] {
	const state: { depth: number; quote?: string } = { depth: 0 };
	let inserted = false;
	const segs = sig.segs.map((seg) => {
		if (inserted || typeof seg !== "string") return seg;
		const at = scanLuauBrackets(seg, state, (ch, _i, d) => ch === "(" && d === 0);
		if (at === -1) return seg;
		inserted = true;
		return `${seg.slice(0, at + 1)}self${sig.params.length === 0 ? "" : ", "}${seg.slice(at + 1)}`;
	});
	return { ...sig, segs, params: [{ name: "self" }, ...sig.params] };
}

function inlineReexports(
	module: Module,
	primary: PageSection,
	nested: PageSection[],
	ctx: {
		includePrivate: boolean;
		modulesById: Map<string, Module>;
		definitions: Map<string, Definition>;
	},
): void {
	const byName = new Map<string, PageSection>();
	for (const s of nested) {
		if (!byName.has(s.container)) byName.set(s.container, s);
		if (!byName.has(s.name)) byName.set(s.name, s);
	}
	const seenIds = new Set<string>(
		[primary, ...nested].flatMap((s) => s.members.map((m) => m.id)),
	);
	const synth = (
		re: Reexport,
		f: Pick<PageProp, "type" | "doc" | "source" | "reexport">,
	): PageProp => ({
		id: re.id,
		name: re.name,
		kind: "prop",
		tags: withRealm({ custom: [] }, re),
		visibility: "public",
		readonly: false,
		...f,
	});
	for (const re of module.reexports) {
		if (seenIds.has(re.id)) continue;
		const section = (re.within ? byName.get(re.within) : undefined) ?? primary;
		const target = ctx.modulesById.get(re.targetModule);
		const { member, cls } = (re.targetId && ctx.definitions.get(re.targetId)) || {};
		if (member && !isVis(member, ctx.includePrivate)) continue;
		seenIds.add(re.id);
		if (member) {
			const shared = {
				id: re.id,
				name: re.name,
				doc: re.doc ?? member.doc,
				tags: withRealm(member.tags, re),
				reexport: { from: target?.name, targetId: member.id },
			};
			section.members.push(
				member.kind === "prop"
					? { ...member, ...shared }
					: {
							...member,
							...shared,
							kind: "function",
							signature: {
								...(member.kind === "method"
									? withSelf(member.signature)
									: member.signature),
								callee: memberAccess(section.container, re.name),
							},
						},
			);
		} else if (cls) {
			section.members.push(
				synth(re, {
					type: [{ text: cls.name, id: cls.id }],
					doc: re.doc ?? cls.doc,
					source: cls.source,
					reexport: { from: target?.name, targetId: cls.id },
				}),
			);
		} else {
			const mount = isModMount(re);
			const runtime = re.targetModule.startsWith("@");
			const targetName = target?.name ?? (runtime ? re.targetModule : undefined);
			section.members.push(
				synth(re, {
					type:
						mount && targetName !== undefined
							? [{ text: targetName, ...(target ? { id: target.id } : {}) }]
							: undefined,
					doc: re.doc,
					source: target?.source ?? module.source,
					reexport: {
						...(mount ? { module: true } : { from: targetName }),
						targetId: target?.id ?? (runtime ? re.targetModule : undefined),
						url: re.url,
					},
				}),
			);
		}
	}
}

const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function claimSlug(module: Module, usedSlugs: Set<string>, warnings: string[]) {
	let base = module.name.replace(/[^\w.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "") || "module";
	if (WINDOWS_RESERVED.test(base.split(".")[0]!)) base = `_${base}`;
	let slug = base;
	for (let n = 2; usedSlugs.has(slug.toLowerCase()); n += 1) slug = `${base}-${n}`;
	usedSlugs.add(slug.toLowerCase());
	const collided = slug !== base;
	if (collided)
		warnings.push(`page name collision: ${module.name} (${module.id}) becomes /${slug}`);
	return { slug, collided };
}

export function buildPages(model: DocModel, config: LuauDocsConfig): BuildResult {
	const inc = config.api.includePrivate;
	const warnings: string[] = [];
	const pages: PageModel[] = [];
	const usedSlugs = new Set<string>(["index"]);
	const norm = (p: string) => toPosix(p).replace(/^\.\//, "");
	const resolveAlias = aliasResolver(model);

	const entryIds = new Set(model.project.entryPoints.map(norm));
	for (const m of model.modules)
		if (entryIds.has(norm(m.id))) entryIds.add(norm(resolveAlias(m.id)));
	const listed = listedTypeIds(model, inc);
	const modulesById = new Map(model.modules.map((m) => [m.id, m]));
	const definitions = new Map<string, Definition>();
	for (const m of model.modules) {
		for (const mem of [...m.members, ...m.classes.flatMap((c) => c.members)]) {
			definitions.set(mem.id, { member: mem });
		}
		for (const cls of m.classes) definitions.set(cls.id, { cls });
	}

	for (const module of model.modules) {
		if (module.aliasOf !== undefined) continue;
		if (module.internal && !inc) continue;
		const primary: PageSection = {
			name: "",
			container: module.name,
			constructors: [],
			members: module.members.filter((m) => isVis(m, inc)),
		};
		const seenCtors = new Set<string>();
		const nested: PageSection[] = [];
		for (const cls of module.classes) {
			const isPrim = isPrimaryClass(cls, module.name);
			const sec: PageSection = {
				name: isPrim ? "" : cls.name,
				id: isPrim ? undefined : cls.id,
				container: isPrim
					? module.name
					: cls.within
						? `${cls.within}.${cls.name}`
						: cls.name,
				doc: cls.doc,
				tags: cls.tags,
				constructors: cls.constructors,
				members: cls.members.filter((m) => isVis(m, inc)),
				source: cls.source,
			};
			if (isPrim) {
				primary.doc ??= sec.doc;
				primary.tags ??= sec.tags;
				for (const id of sec.constructors)
					if (!seenCtors.has(id)) {
						seenCtors.add(id);
						primary.constructors.push(id);
					}
				primary.members.push(...sec.members);
			} else nested.push(sec);
		}
		primary.members = primary.members.map((m) =>
			m.kind !== "prop" && m.doc && m.doc === module.doc && m.signature.callee === module.name
				? { ...m, doc: undefined }
				: m,
		);
		const exportedNames = new Set(
			module.types.filter((t) => listed.has(t.id) && t.exported).map((t) => t.name),
		);
		const types = module.types.filter(
			(t) => listed.has(t.id) && (t.exported || !exportedNames.has(t.name)),
		);
		inlineReexports(module, primary, nested, { includePrivate: inc, modulesById, definitions });
		const sections = [primary, ...nested.filter(hasContent)];
		if (!sections.some(hasContent) && types.length === 0 && !module.doc) continue;

		const { slug, collided } = claimSlug(module, usedSlugs, warnings);
		const parent = module.instancePath[module.instancePath.length - 2];
		pages.push({
			slug,
			title: module.name,
			navTitle: collided && parent !== undefined ? `${module.name} (${parent})` : undefined,
			moduleId: module.id,
			instancePath: module.instancePath,
			entry: entryIds.has(norm(module.id)),
			exports: [],
			doc: module.doc,
			tags: primary.tags,
			sections,
			types,
			source: module.source,
			anchors: {},
		});
	}

	const pageIds = new Set(pages.map((p) => p.moduleId));
	for (const page of pages) {
		const seen = new Set<string>([page.moduleId]);
		const prefix = `${page.title}.`;
		for (const re of modulesById.get(page.moduleId)?.reexports ?? []) {
			const target = resolveAlias(re.targetModule);
			if (!isModMount(re) || !pageIds.has(target) || seen.has(target)) continue;
			seen.add(target);
			const within = re.within?.startsWith(prefix)
				? re.within.slice(prefix.length)
				: re.within;
			page.exports.push({
				moduleId: target,
				name: within ? `${within}.${re.name}` : re.name,
			});
		}
	}
	return { pages, warnings, resolveAlias };
}
