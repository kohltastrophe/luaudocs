/** Markdown emission: explicit `{#id}` anchors, page-scoped lazy `SymbolTable`, and fences. */
import { join } from "node:path";
import picomatch from "picomatch";
import pc from "picocolors";
import {
	parseDocModel,
	type Badges,
	type DocModel,
	type ExternalRef,
	type Generic,
	type Inline,
	type Module,
	type Reexport,
	type SourceSpan,
	type TypeField,
} from "./docmodel";
import {
	errorMessage,
	repoFileUrl,
	requirePathOf,
	validateConfig,
	type LuauDocsConfig,
} from "./config";
import { loadDependencies, type LoadedDependency } from "./dependencies";
import { runExtractor } from "./extract";
import {
	BADGE_LINK_ATTRS,
	codeSpan,
	encodeHref,
	escapeHtml,
	escapeMarkdown,
	escapeProseGenerics,
	escapeVueMustaches,
	headingSlug,
	isSafeHref,
	linkDestination,
	LINKS_TOKEN,
	longestBacktickRun,
	mapOutsideCodeSpans,
	mapOutsideFences,
	proseHeadingSlugs,
	region,
	scanLuauBrackets,
	sourceLinkAnchor,
	splitCodeSpans,
	stripLinks,
	unwrap,
	type TrailSegment,
} from "./markdown";
import {
	apiHref,
	apiPageFile,
	buildPages,
	displayTitle,
	generatedFrontmatter,
	isPrimaryClass,
	memberAccess,
	MEMBER_HEADINGS,
	membersByKind,
	toPosix,
	TYPES_HEADING,
	type BuildContext,
	type PageFn,
	type PageMember,
	type PageModel,
	type PageProp,
	type PageSection,
	type PageType,
	type ReexportInfo,
} from "./pages";
import {
	apiSidebar,
	apiTrails,
	buildAccessTree,
	renderApiIndex,
	type SidebarItem,
	type TreeNode,
} from "./nav";
import robloxNames from "./generated/roblox-names.json";

export { MEMBER_HEADINGS, type LoadedDependency };

const LUAU_BUILTINS = new Set(
	"string number boolean table thread buffer vector function userdata any unknown never nil self true false".split(
		" ",
	),
);
const ROBLOX_DATATYPES = new Set<string>(robloxNames.datatypes);
const ROBLOX_CLASSES = new Set<string>(robloxNames.classes);
const ROBLOX_ENUMS = new Set<string>(robloxNames.enums);
const ROBLOX_DOCS = "https://create.roblox.com/docs/reference/engine";

interface RenderOptions {
	symbols: SymbolTable;
	config: LuauDocsConfig;
	externals?: Record<string, string | ExternalRef>;
	dependencies?: DependencyLinks;
	warnings: string[];
	currentPage?: PageModel;
}

function robloxUrl(name: string): string | undefined {
	const enumItem = /^Enum\.(\w+)(?:\.(\w+))?$/.exec(name);
	if (enumItem) {
		return ROBLOX_ENUMS.has(enumItem[1]!)
			? `${ROBLOX_DOCS}/enums/${enumItem[1]}${enumItem[2] ? `#${enumItem[2]}` : ""}`
			: undefined;
	}
	if (ROBLOX_DATATYPES.has(name)) return `${ROBLOX_DOCS}/datatypes/${name}`;
	if (ROBLOX_CLASSES.has(name)) return `${ROBLOX_DOCS}/classes/${name}`;
	if (ROBLOX_ENUMS.has(name)) return `${ROBLOX_DOCS}/enums/${name}`;
	const member = /^(\w+)[.:](\w+)$/.exec(name);
	if (member) {
		const [, owner, prop] = member;
		if (ROBLOX_CLASSES.has(owner!)) return `${ROBLOX_DOCS}/classes/${owner}#${prop}`;
		if (ROBLOX_DATATYPES.has(owner!)) return `${ROBLOX_DOCS}/datatypes/${owner}#${prop}`;
	}
	return undefined;
}

function externalUrl(name: string, options: RenderOptions): string | undefined {
	const ext = options.externals?.[name];
	if (typeof ext === "string") return isSafeHref(ext) ? encodeHref(ext) : undefined;
	if (ext !== undefined) {
		const url = options.dependencies?.resolve(ext) ?? ext.url;
		return url !== undefined && isSafeHref(url) ? encodeHref(url) : undefined;
	}
	return options.config.api.linkRobloxTypes && !LUAU_BUILTINS.has(name)
		? robloxUrl(name)
		: undefined;
}

const segHref = (seg: { text: string; id?: string }, options: RenderOptions) =>
	seg.id ? options.symbols.linkForId(seg.id) : externalUrl(seg.text, options);

export const inlineText = (segs: Inline): string =>
	segs.map((s) => (typeof s === "string" ? s : s.text)).join("");

function parseBalancedTypeArgs(rest: string): string[] | undefined {
	if (!rest.startsWith("<")) return undefined;
	const args: string[] = [];
	let start = 1;
	const closedAt = scanLuauBrackets(rest, { depth: 0 }, (ch, i, d) => {
		if (ch === "," && d === 1) {
			args.push(rest.slice(start, i).trim());
			start = i + 1;
		} else if (ch === ">" && rest[i - 1] !== "-" && d === 0) {
			args.push(rest.slice(start, i).trim());
			return true;
		}
	});
	return closedAt === rest.length - 1 ? args : undefined;
}

/** Matches extractor `isIdentityRespelling`: rejects specializations and renamed generics. */
function pureAliasRef(ty: PageType): string | undefined {
	if (ty.kind !== "alias" || ty.definition?.length !== 1 || ty.fields?.length) return undefined;
	const [head, ...rest] = ty.definition[0] ?? [];
	if (typeof head !== "object" || !head.id) return undefined;
	if (rest.length === 0) return head.id;
	if (ty.generics.length === 0) return undefined;
	const args = parseBalancedTypeArgs(inlineText(rest));
	if (!args || args.length !== ty.generics.length) return undefined;
	return args.every(
		(a, i) => a === `${ty.generics[i]!.name}${ty.generics[i]!.isPack ? "..." : ""}`,
	)
		? head.id
		: undefined;
}

const PROSE_REF_RE = /(?<!\])\[([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\](?![([:])/g;

function resolveProseRef(name: string, options: RenderOptions): string | undefined {
	return (
		options.symbols.linkForName(name, options.currentPage, options.warnings) ??
		externalUrl(name, options)
	);
}

function linkifyProse(markdown: string, options: RenderOptions): string {
	let prevBlank = true;
	let inCode = false;
	return mapOutsideFences(markdown, (segment) => {
		const out = segment
			.split("\n")
			.map((line) => {
				const blank = /^[ \t]*$/.test(line);
				const wasBlank = prevBlank;
				prevBlank = blank;
				const indent = !blank && /^(?:[ \t]*\t| {4})/.test(line);
				if (inCode) {
					if (blank || indent) return line;
					inCode = false;
				} else if (indent && wasBlank) {
					inCode = true;
					return line;
				}
				return mapOutsideCodeSpans(line, (part) =>
					escapeProseGenerics(part).replace(PROSE_REF_RE, (match, name: string) => {
						const url = resolveProseRef(name, options);
						return url ? `[${codeSpan(name)}](${linkDestination(url)})` : match;
					}),
				);
			})
			.join("\n");
		prevBlank = false;
		inCode = false;
		return out;
	});
}

function linkifyInline(type: Inline, options: RenderOptions): string {
	const parts: string[] = [];
	let plain = "";
	const flush = () => {
		const core = plain.trim();
		if (core === "") parts.push(plain);
		else {
			const lead = plain.slice(0, plain.length - plain.trimStart().length);
			parts.push(`${lead}${codeSpan(core)}${plain.slice(plain.trimEnd().length)}`);
		}
		plain = "";
	};
	for (const seg of type) {
		if (typeof seg === "string") {
			plain += seg;
			continue;
		}
		const href = segHref(seg, options);
		if (href === undefined) {
			plain += seg.text;
			continue;
		}
		flush();
		parts.push(`[${codeSpan(seg.text)}](${linkDestination(href)})`);
	}
	flush();
	return parts.join("");
}

const badge = (type: "info" | "tip" | "warning" | "danger", text: string, cls?: string) =>
	`<Badge type="${type}" text="${escapeHtml(text)}"${cls ? ` class="${cls}"` : ""} />`;

export interface BadgeLabel {
	type: "info" | "tip" | "warning" | "danger";
	text: string;
	cls?: string;
	note?: string;
}

export function badgeLabels(
	tags: Badges | undefined,
	visibility?: "public" | "private",
): BadgeLabel[] {
	return [
		...(tags?.deprecated
			? [
					{
						type: "warning" as const,
						text: `Deprecated${tags.deprecated.version ? ` since ${tags.deprecated.version}` : ""}`,
						note: tags.deprecated.note,
					},
				]
			: []),
		...(visibility === "private" ? [{ type: "danger" as const, text: "Private" }] : []),
		...(tags?.unreleased ? [{ type: "warning" as const, text: "Unreleased" }] : []),
		...(tags?.yields ? [{ type: "warning" as const, text: "Yields" }] : []),
		...(tags?.realm ?? []).map((r) => ({
			type: "info" as const,
			text: `${r[0]!.toUpperCase()}${r.slice(1)}`,
			cls: `luaudocs-${r}`,
		})),
		...(tags?.since ? [{ type: "tip" as const, text: `since ${tags.since}` }] : []),
		...(tags?.custom ?? []).map((text) => ({ type: "info" as const, text })),
	];
}

const badgeMarkup = (tags: Badges | undefined, visibility?: "public" | "private") =>
	badgeLabels(tags, visibility)
		.map((l) => badge(l.type, l.text, l.cls))
		.join(" ");

export const READ_ONLY_LABEL = "Read Only";
export const reexportLabel = (re: ReexportInfo): string =>
	re.module ? "Module" : re.from ? `from ${re.from}` : "Re-export";

function genericSegs(generics: Generic[]): Inline {
	if (generics.length === 0) return [];
	const segs: Inline = ["<"];
	generics.forEach((g, i) => {
		if (i > 0) segs.push(", ");
		segs.push(`${g.name}${g.isPack ? "..." : ""}`);
		if (g.default) segs.push(" = ", ...g.default);
	});
	segs.push(">");
	return segs;
}

export const genericsText = (generics: Generic[]): string => inlineText(genericSegs(generics));

export function formatTypeHead(ty: PageType): string {
	if (ty.kind === "typefunction") {
		return `type function ${ty.name}${genericsText(ty.generics)}${inlineText(ty.params ?? [])}`;
	}
	let head = `type ${ty.name}${genericsText(ty.generics)}`;
	const line = ty.definition?.length === 1 ? inlineText(ty.definition[0]!) : undefined;
	if (line !== undefined && !line.includes("--")) head += ` = ${line}`;
	return head;
}

export const formatMemberHead = (section: PageSection, member: PageMember): string =>
	member.kind === "prop"
		? `${memberAccess(section.container, member.name)}${member.type ? `: ${inlineText(member.type)}` : ""}`
		: `${member.signature.callee}${inlineText(member.signature.segs)}`;

type Decl = PageType | PageProp | PageFn;
type PageStep =
	| { kind: "title" }
	| { kind: "sectionHeading"; section: PageSection }
	| { kind: "heading"; level: 2 | 3; text: string; id: string }
	| { kind: "prose"; doc: string }
	| { kind: "constructors"; section: PageSection }
	| { kind: "decl"; decl: Decl; container?: string };

const PAGE_ANCHOR = ":page";

function pageSteps(page: PageModel): PageStep[] {
	const steps: PageStep[] = [{ kind: "title" }];
	if (page.doc) steps.push({ kind: "prose", doc: page.doc });
	const pushIntro = (s: PageSection) => {
		if (s.name !== "") {
			steps.push({ kind: "sectionHeading", section: s });
			if (s.doc) steps.push({ kind: "prose", doc: s.doc });
		} else if (s.doc && s.doc !== page.doc) {
			steps.push({ kind: "prose", doc: s.doc });
		}
		if (s.constructors.length > 0) steps.push({ kind: "constructors", section: s });
	};
	const pushMembers = (s: PageSection) => {
		for (const { text, members } of membersByKind(s)) {
			if (s.name === "")
				steps.push({ kind: "heading", level: 2, text, id: `${s.id ?? ""}:${text}` });
			for (const m of members) steps.push({ kind: "decl", decl: m, container: s.container });
		}
	};
	const [primary, ...nested] = page.sections;
	if (primary) pushIntro(primary);
	if (page.types.length > 0) {
		steps.push({ kind: "heading", level: 2, text: TYPES_HEADING, id: `:${TYPES_HEADING}` });
		for (const ty of page.types) steps.push({ kind: "decl", decl: ty });
	}
	if (primary) pushMembers(primary);
	for (const s of nested) {
		pushIntro(s);
		pushMembers(s);
	}
	return steps;
}

function assignAnchors(page: PageModel): Record<string, string> {
	const anchors: Record<string, string> = {};
	const used = new Set<string>();
	const steps = pageSteps(page);
	const preReserve = (md: string | undefined) => {
		for (const id of proseHeadingSlugs(md).explicitIds) used.add(id);
	};
	const mint = (text: string, key?: string) => {
		const base = headingSlug(text) || "section";
		let slug = base;
		for (let n = 1; used.has(slug); n += 1) slug = `${base}-${n}`;
		used.add(slug);
		if (key !== undefined) anchors[key] = slug;
	};
	const reserveProse = (md: string | undefined) => {
		for (const s of proseHeadingSlugs(md).slugs) {
			let cur = s;
			for (let n = 1; used.has(cur); n += 1) cur = `${s}-${n}`;
			used.add(cur);
		}
	};
	for (const step of steps) {
		if (step.kind === "decl") {
			preReserve(step.decl.tags?.deprecated?.note);
			preReserve(step.decl.doc);
		} else if (step.kind === "title") preReserve(page.tags?.deprecated?.note);
		else if (step.kind === "sectionHeading") preReserve(step.section.tags?.deprecated?.note);
		else if (step.kind === "prose") preReserve(step.doc);
	}
	for (const step of steps) {
		if (step.kind === "decl") {
			mint(step.decl.name, step.decl.id);
			reserveProse(step.decl.tags?.deprecated?.note);
			reserveProse(step.decl.doc);
		} else if (step.kind === "title") {
			mint(page.title, PAGE_ANCHOR);
			reserveProse(page.tags?.deprecated?.note);
		} else if (step.kind === "sectionHeading") {
			mint(step.section.name, step.section.id);
			reserveProse(step.section.tags?.deprecated?.note);
		} else if (step.kind === "heading") {
			mint(step.text, step.id);
		} else if (step.kind === "prose") {
			reserveProse(step.doc);
		}
	}
	return anchors;
}

interface SymbolTarget {
	page: string;
	anchor?: string;
	name?: string;
	canonicalId?: string;
}

class SymbolTable {
	private byId = new Map<string, SymbolTarget>();
	private byName = new Map<string, SymbolTarget>();
	private pageLocal = new Map<string, Map<string, SymbolTarget>>();
	private ambiguous = new Map<string, [SymbolTarget, SymbolTarget]>();
	private warned = new Set<string>();
	private moduleSlug = new Map<string, string>();

	constructor(model: DocModel, pages: PageModel[], resolveAlias: (id: string) => string) {
		const byMod = new Map(pages.map((p) => [p.moduleId, p]));
		for (const p of pages) this.moduleSlug.set(p.moduleId, p.slug);
		for (const m of model.modules) {
			if (m.aliasOf !== undefined) {
				const target = this.moduleSlug.get(resolveAlias(m.id));
				if (target) this.moduleSlug.set(m.id, target);
			}
		}

		const pageTitles = new Set(pages.map((p) => p.title));
		for (const page of pages) {
			const pageTarget: SymbolTarget = { page: page.slug, canonicalId: page.moduleId };
			this.add(page.title, pageTarget, page.slug);
			for (const s of page.sections) {
				if (s.name !== "" && s.id !== undefined) {
					const t: SymbolTarget = {
						page: page.slug,
						anchor: page.anchors[s.id],
						canonicalId: s.id,
					};
					this.addLocal(page.slug, s.container, t);
					if (s.container === s.name || !pageTitles.has(s.name))
						this.add(s.name, t, page.slug);
					if (s.container !== s.name) this.addGlobal(s.container, t);
				}
				const seen = new Set<string>();
				for (const m of s.members) {
					const t: SymbolTarget = {
						page: page.slug,
						anchor: page.anchors[m.id],
						name: `${s.container}.${m.name}`,
						canonicalId: m.reexport?.targetId ?? m.id,
					};
					this.byId.set(m.id, t);
					if (seen.has(m.name)) continue;
					seen.add(m.name);
					this.add(t.name!, t, page.slug);
					if (m.kind === "method") this.add(`${s.container}:${m.name}`, t, page.slug);
				}
			}
		}

		const valueNames = new Set(this.byName.keys());
		const aliasOfId = new Map<string, string>();
		const aliases: Array<{ page: string; name: string; target: SymbolTarget; refId: string }> =
			[];
		for (const page of pages) {
			for (const ty of page.types) {
				const t: SymbolTarget = {
					page: page.slug,
					anchor: page.anchors[ty.id],
					canonicalId: ty.reexport?.targetId ?? ty.id,
				};
				this.byId.set(ty.id, t);
				const qualified = `${page.title}.${ty.name}`;
				this.addLocal(page.slug, qualified, t);
				if (!valueNames.has(qualified)) this.addGlobal(qualified, t);
				const refId = pureAliasRef(ty);
				if (refId !== undefined) aliasOfId.set(ty.id, refId);
				if (!valueNames.has(ty.name) && refId === undefined)
					this.addLocal(page.slug, ty.name, t);
				if (!ty.exported || valueNames.has(ty.name)) continue;
				if (refId === undefined) this.addGlobal(ty.name, t);
				else aliases.push({ page: page.slug, name: ty.name, target: t, refId });
			}
		}
		const typeNames = new Set(this.byName.keys());
		const seenOrigin = new Map<string, string>();
		for (const a of aliases) {
			let rootId = a.refId;
			for (let i = 0; i < 16 && aliasOfId.has(rootId); i += 1)
				rootId = aliasOfId.get(rootId)!;
			const resolved = this.byId.get(rootId) ?? a.target;
			this.addLocal(a.page, a.name, resolved);
			if (typeNames.has(a.name) || seenOrigin.get(a.name) === rootId) continue;
			seenOrigin.set(a.name, rootId);
			this.addGlobal(a.name, resolved);
		}
		for (const m of model.modules) {
			const page = byMod.get(m.id);
			if (!page) continue;
			for (const cls of m.classes) {
				this.byId.set(
					cls.id,
					isPrimaryClass(cls, m.name)
						? { page: page.slug }
						: { page: page.slug, anchor: page.anchors[cls.id] },
				);
			}
		}
	}

	private add(name: string, target: SymbolTarget, slug: string): void {
		this.addLocal(slug, name, target);
		this.addGlobal(name, target);
	}
	private addLocal(slug: string, name: string, target: SymbolTarget): void {
		let map = this.pageLocal.get(slug);
		if (!map) this.pageLocal.set(slug, (map = new Map()));
		if (!map.has(name)) map.set(name, target);
	}
	private addGlobal(name: string, target: SymbolTarget): void {
		if (this.ambiguous.has(name)) return;
		const existing = this.byName.get(name);
		if (!existing) return void this.byName.set(name, target);
		if (
			(existing.page === target.page && existing.anchor === target.anchor) ||
			(existing.canonicalId !== undefined && existing.canonicalId === target.canonicalId)
		) {
			return;
		}
		this.ambiguous.set(name, [existing, target]);
		this.byName.delete(name);
	}

	linkForId(id: string): string | undefined {
		const t = this.byId.get(id);
		if (t) return apiHref(t.page, t.anchor);
		const slug = this.moduleSlug.get(id);
		return slug ? apiHref(slug) : undefined;
	}
	nameForId(id: string): string | undefined {
		return this.byId.get(id)?.name;
	}
	linkForName(name: string, currentPage?: PageModel, warnings?: string[]): string | undefined {
		const local = currentPage ? this.pageLocal.get(currentPage.slug)?.get(name) : undefined;
		if (local) return apiHref(local.page, local.anchor);
		const global = this.byName.get(name);
		if (global) return apiHref(global.page, global.anchor);
		const pair = this.ambiguous.get(name);
		if (pair && warnings && !this.warned.has(name)) {
			this.warned.add(name);
			warnings.push(
				`ambiguous reference name dropped from link table: ${name} (${apiHref(pair[0].page, pair[0].anchor)} vs ${apiHref(pair[1].page, pair[1].anchor)})`,
			);
		}
		return undefined;
	}
}

export interface DependencyLinks {
	resolve(ref: ExternalRef): string | undefined;
}

function buildAnchoredPages(model: DocModel, config: LuauDocsConfig) {
	const result = buildPages(model, config);
	for (const page of result.pages) page.anchors = assignAnchors(page);
	return result;
}

const findExportedDecl = (m: Module, name: string): { id: string } | undefined =>
	m.types.find((t) => t.name === name && (t.exported || t.kind === "typefunction")) ??
	m.classes.find((c) => c.name === name);

export function buildDependencyLinks(
	loaded: LoadedDependency[],
	warnings: string[] = [],
): DependencyLinks {
	type Indexed = {
		url: string;
		symbols: SymbolTable;
		byId: Map<string, Module>;
		resolveAlias: (id: string) => string;
		modules: Map<string, Module>;
	};
	const byAlias = new Map<string, Indexed>();
	for (const dep of loaded) {
		try {
			const { pages, resolveAlias } = buildAnchoredPages(
				dep.model,
				validateConfig({
					title: dep.alias,
					api: { includePrivate: dep.model.options?.includePrivate ?? false },
				}),
			);
			const byId = new Map(dep.model.modules.map((m) => [m.id, m]));
			const modules = new Map(
				dep.model.modules.map((m) => [
					requirePathOf(m.id),
					byId.get(resolveAlias(m.id)) ?? m,
				]),
			);
			const entry = dep.model.project.entryPoints[0];
			const entryMod = entry !== undefined ? modules.get(requirePathOf(entry)) : undefined;
			if (entryMod) modules.set("", entryMod);
			byAlias.set(dep.alias, {
				url: dep.url.replace(/\/+$/, ""),
				symbols: new SymbolTable(dep.model, pages, resolveAlias),
				byId,
				resolveAlias,
				modules,
			});
		} catch (error) {
			warnings.push(
				`[source] aliases.${dep.alias}: could not index its doc model (${errorMessage(error)}); types reached through @${dep.alias} link to their module pages under ${dep.url} instead of their exact entries`,
			);
		}
	}
	const reexportHref = (dep: Indexed, re: Reexport) => {
		if (re.targetId) {
			const direct = dep.symbols.linkForId(re.targetId);
			if (direct) return direct;
		}
		const tm = dep.byId.get(dep.resolveAlias(re.targetModule));
		if (re.targetMember && tm) {
			const d = findExportedDecl(tm, re.targetMember);
			const h = d ? dep.symbols.linkForId(d.id) : undefined;
			if (h) return h;
		}
		if (!re.targetMember) {
			const mh = dep.symbols.linkForId(re.targetModule);
			if (mh) return mh;
		}
		return dep.symbols.linkForId(re.id);
	};
	return {
		resolve(ref) {
			const dep = byAlias.get(ref.alias);
			if (!dep) return undefined;
			let mod = dep.modules.get(ref.path);
			if (!mod) {
				let best: [string, Module] | undefined;
				for (const [c, m] of dep.modules) {
					if (c.endsWith(`/${ref.path}`) && (!best || c.length < best[0].length))
						best = [c, m];
				}
				mod = best?.[1];
			}
			if (!mod) return undefined;
			let declHref: string | undefined;
			if (ref.name !== undefined) {
				const decl = findExportedDecl(mod, ref.name);
				if (decl) declHref = dep.symbols.linkForId(decl.id);
				else {
					const re = mod.reexports.find((e) => e.name === ref.name && !e.within);
					if (re) declHref = reexportHref(dep, re);
				}
			}
			const href = declHref ?? dep.symbols.linkForId(mod.id);
			return href === undefined ? undefined : dep.url + href;
		},
	};
}

class Fence {
	private body = "";
	private spans: Array<[number, number, string]> = [];
	constructor(private options: RenderOptions) {}
	text(t: string): this {
		this.body += t;
		return this;
	}
	segs(list: Inline): this {
		for (const s of list) {
			if (typeof s === "string") {
				this.body += s;
				continue;
			}
			const href = segHref(s, this.options);
			if (href !== undefined) {
				this.spans.push([
					this.body.length,
					this.body.length + s.text.length,
					encodeHref(href),
				]);
			}
			this.body += s.text;
		}
		return this;
	}
	comment(prefix: string, doc: string): this {
		const cleaned = stripLinks(unwrap(doc))
			.replace(/\s*\n\s*/g, " ")
			.trim();
		this.body += prefix;
		const parts = splitCodeSpans(cleaned);
		for (let i = 0; i < parts.length; i += 1) {
			const part = parts[i]!;
			if (i % 2 === 1) {
				this.body += part.replace(/^`+([\s\S]*?)`+$/, "$1");
				continue;
			}
			const prose = part.replace(/\*\*([^*]+)\*\*/g, "$1");
			let last = 0;
			for (const m of prose.matchAll(PROSE_REF_RE)) {
				const idx = m.index!;
				const name = m[1]!;
				this.body += prose.slice(last, idx);
				const href = resolveProseRef(name, this.options);
				if (href !== undefined) {
					this.spans.push([
						this.body.length,
						this.body.length + name.length,
						encodeHref(href),
					]);
					this.body += name;
				} else {
					this.body += m[0];
				}
				last = idx + m[0].length;
			}
			this.body += prose.slice(last);
		}
		return this;
	}
	defLine(list: Inline): this {
		const state: { depth: number; quote?: string } = { depth: 0 };
		for (let idx = 0; idx < list.length; idx += 1) {
			const s = list[idx]!;
			if (typeof s !== "string") {
				this.segs([s]);
				continue;
			}
			const commentAt = scanLuauBrackets(s, state, (ch, i) => ch === "-" && s[i + 1] === "-");
			if (commentAt === -1) {
				this.body += s;
				continue;
			}
			this.body += s.slice(0, commentAt);
			const rest = s.slice(commentAt) + inlineText(list.slice(idx + 1));
			const match = /^(--[ \t]*)([\s\S]*)$/.exec(rest)!;
			return this.comment(match[1]!, match[2]!);
		}
		return this;
	}
	render(): string {
		const f = "`".repeat(Math.max(3, longestBacktickRun(this.body) + 1));
		return `${f}${this.spans.length > 0 ? `luau ${LINKS_TOKEN}${JSON.stringify(this.spans)}` : "luau"}\n${this.body}\n${f}`;
	}
}

function typeFence(ty: PageType, options: RenderOptions) {
	if (ty.kind === "typefunction") {
		const f = new Fence(options)
			.text(`type function ${ty.name}`)
			.segs(genericSegs(ty.generics));
		return {
			fence: (ty.params ? f.segs(ty.params) : f).render(),
			leftovers: [] as TypeField[],
		};
	}
	const f = new Fence(options).text(`type ${ty.name}`).segs(genericSegs(ty.generics));
	const fields = ty.fields ?? [];
	if (ty.definition) {
		const comments = new Map<number, { indent: string; doc: string }>();
		const claimed = new Set<number>();
		const leftovers: TypeField[] = [];
		for (const field of fields) {
			const idx = field.line !== undefined && field.line > 1 ? field.line - 1 : -1;
			const line = ty.definition[idx];
			if (line === undefined || claimed.has(idx)) {
				if (field.doc && !field.docInDisplay) leftovers.push(field);
				continue;
			}
			claimed.add(idx);
			if (field.doc && !field.docInDisplay) {
				comments.set(idx, {
					indent: inlineText(line).match(/^\s*/)?.[0] ?? "",
					doc: field.doc,
				});
			}
		}
		f.text(" = ");
		let emitted = 0;
		ty.definition.forEach((line, i) => {
			const c = comments.get(i);
			if (c !== undefined) f.comment(`${emitted++ > 0 ? "\n" : ""}${c.indent}-- `, c.doc);
			f.text(emitted++ > 0 ? "\n" : "").defLine(line);
		});
		return { fence: f.render(), leftovers };
	}
	if (fields.length > 0) {
		f.text(" = {");
		for (const field of fields) {
			if (field.doc) f.comment("\n    -- ", field.doc);
			f.text(`\n    ${field.name}: `);
			if (field.type) f.segs(field.type);
			else f.text("unknown");
			f.text(",");
		}
		return { fence: f.text("\n}").render(), leftovers: [] as TypeField[] };
	}
	return { fence: f.text(" = unknown").render(), leftovers: [] as TypeField[] };
}

const sourceLink = (span: SourceSpan | undefined, options: RenderOptions) =>
	span && options.config.repo
		? sourceLinkAnchor(
				`${repoFileUrl(options.config.repo, encodeURI(toPosix(span.file)).replace(/[#?]/g, encodeURIComponent))}#L${span.line}${span.endLine ? `-L${span.endLine}` : ""}`,
			)
		: "";

const cellText = (text: string | undefined) =>
	text
		? text
				.trim()
				.split(/\r?\n(?:[ \t]*\r?\n)+/)
				.map((p) => unwrap(p.trim()))
				.filter(Boolean)
				.join("<br><br>")
				.replace(/(\\*)\|/g, (m, s: string) => (s.length % 2 === 1 ? m : `${s}\\|`))
		: "";

const itemText = (doc: string, options: RenderOptions) => unwrap(linkifyProse(doc, options).trim());
const deprecationNotice = (tags: Badges | undefined, options: RenderOptions) =>
	tags?.deprecated
		? `::: warning DEPRECATED\n${linkifyProse(tags.deprecated.note ?? "This item is deprecated and may be removed in a future version.", options)}\n:::`
		: "";
const heading = (level: number, name: string, badges: string, source: string, id?: string) =>
	`${"#".repeat(level)} ${name}${badges ? ` ${badges}` : ""}${source ? ` ${source}` : ""}${id ? ` {#${id}}` : ""}`;
const subsection = (label: string, rows: string[], header: string[] = []) =>
	rows.length > 0 ? [`**${label}**`, "", ...header, ...rows].join("\n") : "";
const KIND_LABEL = {
	alias: "type",
	interface: "interface",
	typefunction: "type function",
} as const;

function reexportBadge(re: ReexportInfo | undefined, options: RenderOptions): string {
	if (!re) return "";
	const text = reexportLabel(re);
	const raw =
		(re.targetId
			? (options.symbols.linkForId(re.targetId) ?? externalUrl(re.targetId, options))
			: undefined) ?? re.url;
	if (raw !== undefined && isSafeHref(raw)) {
		return `[${badge("info", text)}](${linkDestination(raw)})${BADGE_LINK_ATTRS}`;
	}
	return re.module ? "" : badge("info", text);
}

function renderDecl(
	decl: Decl,
	container: string | undefined,
	id: string | undefined,
	options: RenderOptions,
): string {
	let fence: string;
	let extra: string[] = [];
	if ("exported" in decl) {
		const res = typeFence(decl, options);
		fence = res.fence;
		extra = [
			subsection(
				"Fields",
				res.leftovers.map((f) => `- ${codeSpan(f.name)}: ${itemText(f.doc!, options)}`),
			),
		];
	} else if (decl.kind === "prop") {
		const f = new Fence(options).text(memberAccess(container!, decl.name));
		fence = (decl.type ? f.text(": ").segs(decl.type) : f).render();
	} else {
		fence = new Fence(options).text(decl.signature.callee).segs(decl.signature.segs).render();
		extra = [
			subsection(
				"Parameters",
				decl.signature.params
					.filter((p) => p.doc)
					.map((p) => `- ${codeSpan(p.name)}: ${itemText(p.doc!, options)}`),
			),
			subsection(
				"Returns",
				decl.signature.returns
					.filter((r) => r.doc)
					.map(
						(r) =>
							`- ${r.type ? `${linkifyInline(r.type, options)}: ` : ""}${itemText(r.doc!, options)}`,
					),
			),
			subsection(
				"Errors",
				decl.errors.map(
					(e) =>
						`| ${cellText(codeSpan(unwrap(e.type)))} | ${cellText(e.doc && linkifyProse(e.doc, options).trim())} |`,
				),
				["| Type | Description |", "| :-- | :-- |"],
			),
		];
	}
	const badges = [
		"exported" in decl ? badge("info", KIND_LABEL[decl.kind]) : "",
		badgeMarkup(decl.tags, decl.visibility),
		"readonly" in decl && decl.readonly ? badge("info", READ_ONLY_LABEL) : "",
		reexportBadge(decl.reexport, options),
	]
		.filter(Boolean)
		.join(" ");
	return [
		heading(3, codeSpan(decl.name), badges, sourceLink(decl.source, options), id),
		deprecationNotice(decl.tags, options),
		fence,
		decl.doc ? linkifyProse(decl.doc, options) : "",
		...extra,
	]
		.filter(Boolean)
		.join("\n\n");
}

function renderPage(page: PageModel, baseOptions: RenderOptions): string {
	const options: RenderOptions = { ...baseOptions, currentPage: page };
	const safeId = page.moduleId.replace(/--/g, "- -").replace(/>/g, "&gt;");
	const pageRegion = page.anchors[PAGE_ANCHOR];
	const parts: string[] = [
		generatedFrontmatter(displayTitle(page), ["outline: [2, 3]"]),
		`<!-- generated by luaudocs from ${safeId} -->`,
		region(pageRegion),
	];
	let openBlock: string | undefined;
	const closeBlock = () => {
		const m = region(openBlock, true);
		openBlock = undefined;
		return m;
	};
	for (const step of pageSteps(page)) {
		if (step.kind === "heading" || step.kind === "sectionHeading" || step.kind === "title") {
			parts.push(closeBlock());
		}
		if (step.kind === "heading") {
			openBlock = page.anchors[step.id];
			parts.push(region(openBlock));
		}
		if (step.kind === "decl") {
			const id = page.anchors[step.decl.id];
			parts.push(
				region(id),
				renderDecl(step.decl, step.container, id, options),
				region(id, true),
			);
		} else if (step.kind === "title") {
			parts.push(
				heading(
					1,
					escapeVueMustaches(escapeMarkdown(page.title)),
					badgeMarkup(page.tags),
					sourceLink(page.source, options),
					pageRegion,
				),
				deprecationNotice(page.tags, options),
			);
		} else if (step.kind === "sectionHeading") {
			parts.push(
				heading(
					2,
					escapeVueMustaches(escapeMarkdown(step.section.name)),
					badgeMarkup(step.section.tags),
					sourceLink(step.section.source, options),
					step.section.id ? page.anchors[step.section.id] : undefined,
				),
				deprecationNotice(step.section.tags, options),
			);
		} else if (step.kind === "heading") {
			parts.push(heading(step.level, step.text, "", "", openBlock));
		} else if (step.kind === "prose") {
			parts.push(linkifyProse(step.doc, options));
		} else if (step.kind === "constructors") {
			const links = step.section.constructors
				.map((id) => {
					const u = options.symbols.linkForId(id);
					const l = options.symbols.nameForId(id);
					return u && l ? `[${codeSpan(l)}](${linkDestination(u)})` : undefined;
				})
				.filter(Boolean);
			if (links.length > 0) parts.push(`**Constructors:** ${links.join(" · ")}`);
		}
	}
	parts.push(closeBlock(), region(pageRegion, true));
	return parts.filter(Boolean).join("\n\n") + "\n";
}

export interface EmitResult {
	pages: Map<string, string>;
	trails: Map<string, TrailSegment[]>;
	apiIndex?: string;
	sidebar: SidebarItem[];
	accessTree: TreeNode[];
	pageModels: PageModel[];
	warnings: string[];
}

export function emitDocs(
	model: DocModel,
	config: LuauDocsConfig,
	dependencies?: DependencyLinks,
): EmitResult {
	const { pages, warnings, resolveAlias } = buildAnchoredPages(model, config);
	const symbols = new SymbolTable(model, pages, resolveAlias);
	const options: RenderOptions = {
		symbols,
		config,
		externals: model.externals,
		dependencies,
		warnings,
	};
	const accessTree = buildAccessTree(pages);
	return {
		pages: new Map(pages.map((p) => [apiPageFile(p.slug), renderPage(p, options)])),
		trails: apiTrails(accessTree),
		apiIndex:
			pages.length > 0
				? renderApiIndex(
						accessTree,
						(md, page) =>
							linkifyProse(md, page ? { ...options, currentPage: page } : options),
						(page) => badgeMarkup(page.tags),
					)
				: undefined,
		sidebar: apiSidebar(accessTree),
		accessTree,
		pageModels: pages,
		warnings,
	};
}

export const emitDocsFromJson = (
	jsonText: string,
	config: LuauDocsConfig,
	dependencies?: DependencyLinks,
): EmitResult => emitDocs(parseDocModel(jsonText), config, dependencies);

export function printWarnings(warnings: string[]): number {
	for (const w of warnings) console.warn(pc.yellow(w));
	return warnings.length;
}

function reportDiagnostics(model: DocModel, warnings: string[]) {
	let errors = 0;
	let warningCount = 0;
	for (const d of model.diagnostics) {
		const loc = d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "<project>";
		const line = `${loc}: ${d.severity}[${d.code}]: ${d.message}`;
		if (d.severity === "error") {
			errors += 1;
			console.error(pc.red(line));
		} else if (d.severity === "warning") {
			warningCount += 1;
			console.warn(pc.yellow(line));
		} else console.log(pc.dim(line));
	}
	for (const w of warnings) {
		warningCount += 1;
		console.warn(pc.yellow(`renderer: ${w}`));
	}
	return { errors, warnings: warningCount };
}

export function filterModel(
	model: DocModel,
	include: string[] | undefined,
	exclude: string[] | undefined,
): DocModel {
	if (include === undefined && !exclude?.length) return model;
	const match = picomatch(include ?? ["**"], { ignore: exclude ?? [], dot: true });
	model.modules = model.modules.filter((m) => match(toPosix(m.id)));
	model.diagnostics = model.diagnostics.filter(
		(d) => d.file === undefined || match(toPosix(d.file)),
	);
	return model;
}

export interface RenderedModel {
	model: DocModel;
	result: EmitResult;
}
export interface RenderedProject extends RenderedModel {
	counts: { errors: number; warnings: number };
}

export async function renderProject(
	context: BuildContext,
	rendered?: RenderedModel,
	options?: { skipDependencies?: boolean; cacheDir?: string | false },
): Promise<RenderedProject> {
	let pair = rendered;
	if (!pair) {
		const { config, root, docsDir } = context;
		const cacheDir =
			options?.cacheDir === false
				? undefined
				: (options?.cacheDir ?? join(docsDir, ".vitepress", "cache", "luaudocs-ir"));
		const model =
			config.source.entries.length === 0
				? { schemaVersion: 1, project: { entryPoints: [] }, modules: [], diagnostics: [] }
				: filterModel(
						await runExtractor({
							root,
							entries: config.source.entries,
							entryNames: config.source.entryNames,
							include: config.source.include,
							exclude: config.source.exclude,
							projectFile: config.source.projectFile,
							aliases: config.source.aliases,
							includePrivate: config.api.includePrivate,
							reportUndocumented: config.api.reportUndocumented,
							cacheDir,
						}),
						config.source.include,
						config.source.exclude,
					);
		const deps =
			!options?.skipDependencies && model.modules.length > 0
				? await loadDependencies(config, root)
				: { loaded: [], warnings: [] };
		const result = emitDocs(model, config, buildDependencyLinks(deps.loaded, deps.warnings));
		result.warnings.unshift(...deps.warnings);
		pair = { model, result };
	}
	return { ...pair, counts: reportDiagnostics(pair.model, pair.result.warnings) };
}
