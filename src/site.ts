/** Generates VitePress scaffolding (`site-meta.json`, `config.mts`, sidebar/trails, landing, `_headers`) and discovers guides. */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import pkg from "../package.json";
import { schemeToCssDecls, solveM3EPalette } from "./color";
import { compareCodePoints, repoFileUrl, type LuauDocsConfig, type NavItem } from "./config";
import { packageRoot } from "./extract";
import {
	frontmatter,
	frontmatterField as field,
	HTML_COMMENT_INLINE,
	imageReferenceLabels,
	LANGUAGES,
	mapOutsideCodeSpans,
	mapOutsideFences,
	moonwaveStaticTarget,
	outsideFences,
	rewriteTargets,
	splitFences,
	stripFrontmatter,
	summarize,
	type TargetSlot,
	type TrailSegment,
} from "./markdown";
import type { SidebarItem } from "./nav";
import {
	API_DIR,
	compareTitles,
	filesUnder,
	generatedFrontmatter,
	GENERATED_MARK,
	isGeneratedFile,
	SITE_DEPENDENCIES,
	syncDir,
	writeIfChanged,
	type BuildContext,
} from "./pages";

export interface GuideItem {
	text: string;
	link?: string;
	items?: GuideItem[];
	order: number;
	collapsed?: boolean;
	collapsible?: boolean;
	page?: DocPage;
	file?: string;
}
export interface DocPage {
	title: string;
	link: string;
	file: string;
	text: string;
	description?: string;
}
export interface HomePage {
	tagline?: string;
	page?: DocPage;
	generated: boolean;
}

const humanize = (n: string) => n.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const pageRoute = (rel: string) => rel.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "");
const declaredOrder = (s: string | undefined) =>
	/^-?\d+(\.\d+)?$/.test(s ?? "") ? Number(s) : Number.POSITIVE_INFINITY;
const flag = (v: string | undefined) =>
	v?.toLowerCase() === "true" ? true : v?.toLowerCase() === "false" ? false : undefined;

function firstHeading(text: string): string | undefined {
	for (const seg of outsideFences(text)) {
		for (const m of seg.replace(HTML_COMMENT_INLINE, "").matchAll(/^ {0,3}#[ \t]+(.+)$/gm)) {
			const h = m[1]!
				.replace(/[ \t]+#+[ \t]*$/, "")
				.replace(/(?<!\\)\{[^{}\r\n]+\}[ \t]*$/, "")
				.replace(/[ \t]+#+[ \t]*$/, "")
				.trim();
			if (h) return h;
		}
	}
	return undefined;
}

function docPage(text: string, file: string, link: string): DocPage {
	const block = frontmatter(text);
	const name = basename(file, ".md");
	return {
		title:
			field(block, "sidebar_label|title") ??
			firstHeading(stripFrontmatter(text)) ??
			(name === "index" ? "Overview" : humanize(name)),
		link,
		file,
		text,
		description: field(block, "description") ?? summarize(text),
	};
}

export const CATEGORY_FILES = ["_category_.json", "_category_.yml", "_category_.yaml"];
export const CATEGORY_KEYS = ["label", "position", "collapsed", "collapsible"] as const;
type CategoryKey = (typeof CATEGORY_KEYS)[number];

export function parseCategory(file: string, text: string): Record<string, unknown> {
	if (!file.endsWith(".json")) {
		return Object.fromEntries(
			[...text.matchAll(/^([A-Za-z_][\w-]*):.*$/gm)].map(([line, key]) => [
				key!,
				field(line, key!),
			]),
		);
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new Error(`${file}: expected an object of sidebar keys`);
	}
	return data as Record<string, unknown>;
}

const GUIDE_EXCLUDE = ["guide/**/_*.md", "guide/**/_*/**"];

function guideItems(dir: string, prefix: string): GuideItem[] {
	const entries: Array<{ key: string; item: GuideItem }> = [];
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (e.name.startsWith("_")) continue;
		if (e.isDirectory()) {
			const sub = join(dir, e.name);
			const items = guideItems(sub, `${prefix}${e.name}/`);
			if (items.length === 0) continue;
			const sideFile = CATEGORY_FILES.map((b) => join(sub, b)).find(existsSync);
			const sidecar = sideFile ? parseCategory(sideFile, readFileSync(sideFile, "utf8")) : {};
			const sc = (k: CategoryKey) =>
				sidecar[k] !== undefined && typeof sidecar[k] !== "object"
					? String(sidecar[k])
					: undefined;
			const idx = items.find((i) => i.file?.endsWith("/index.md"));
			const own = idx?.page ? frontmatter(idx.page.text) : "";
			const read = (k: CategoryKey, ok: string = k) => sc(k) ?? field(own, ok);
			entries.push({
				key: `${prefix}${e.name}/`,
				item: {
					text: sc("label") ?? humanize(e.name),
					items,
					order: declaredOrder(read("position", "sidebar_position|order")),
					collapsed: flag(read("collapsed")),
					collapsible: flag(read("collapsible")),
				},
			});
		} else if (e.name.endsWith(".md")) {
			const abs = join(dir, e.name);
			const rel = prefix + e.name;
			const text = readFileSync(abs, "utf8");
			const page = docPage(text, abs, "/guide/" + pageRoute(rel));
			entries.push({
				key: rel,
				item: {
					text: page.title,
					link: page.link,
					order:
						e.name === "index.md"
							? Number.NEGATIVE_INFINITY
							: declaredOrder(field(frontmatter(text), "sidebar_position|order")),
					page,
					file: rel,
				},
			});
		}
	}
	entries.sort(
		(a, b) =>
			a.item.order - b.item.order ||
			compareTitles(a.item.text, b.item.text) ||
			compareCodePoints(a.key, b.key),
	);
	return entries.map((e) => e.item);
}

export const collectGuides = (docsDir: string): GuideItem[] =>
	existsSync(join(docsDir, "guide")) ? guideItems(join(docsDir, "guide"), "") : [];
export const flattenGuides = (items: GuideItem[]): DocPage[] =>
	items.flatMap((i) => (i.items ? flattenGuides(i.items) : i.page ? [i.page] : []));
export const firstGuidePage = (guides: GuideItem[]): string | undefined =>
	flattenGuides(guides)[0]?.link;
export const readDocPage = (file: string, link: string): DocPage | undefined =>
	existsSync(file) ? docPage(readFileSync(file, "utf8"), file, link) : undefined;

export function readHomePage(docsDir: string): HomePage | undefined {
	const file = join(docsDir, "index.md");
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8");
	const block = frontmatter(text);
	const generated = isGeneratedFile(text);
	return field(block, "layout") === "home"
		? { tagline: field(block, "tagline", "[ \\t]+"), generated }
		: { page: docPage(text, file, "/"), generated };
}

const GENERATED_NOTE = "// Generated by luaudocs; regenerated by every build. Do not edit.";
const API_NAV = "api-nav.ts";
const HOME: TrailSegment = { text: "Home", link: "/" };
const jsonFile = (v: unknown) => `${JSON.stringify(v, null, "\t")}\n`;
const genModule = (imports: string[], stmts: string[]) =>
	[GENERATED_NOTE, ...imports, "", ...stmts.flatMap((s) => [s, ""])].join("\n");

export const derivedNav = (
	guideLink: string | undefined,
	hasApi: boolean,
	hasChangelog: boolean,
): NavItem[] => [
	...(guideLink ? [{ text: "Guide", link: guideLink, activeMatch: "^/guide/" }] : []),
	...(hasApi ? [{ text: "API", link: "/api/", activeMatch: "^/api/" }] : []),
	...(hasChangelog ? [{ text: "Changelog", link: "/changelog" }] : []),
];

function guideSidebarItems(guides: GuideItem[]): SidebarItem[] {
	const strip = (items: GuideItem[], top: boolean): SidebarItem[] =>
		items.map((item) => {
			const collapsible = item.collapsible ?? (!top || item.collapsed !== undefined);
			return {
				text: item.text,
				...(item.link !== undefined ? { link: item.link } : {}),
				...(item.items !== undefined
					? {
							...(collapsible ? { collapsed: item.collapsed ?? false } : {}),
							items: strip(item.items, false),
						}
					: {}),
			};
		});
	if (guides.length === 0) return [];
	return guides.every((i) => i.items !== undefined)
		? strip(guides, true)
		: [{ text: "Guide", items: strip(guides, false) }];
}

export function guidePageTrails(
	guides: GuideItem[],
	changelog: boolean,
): Record<string, TrailSegment[]> {
	const trails: Record<string, TrailSegment[]> = {};
	const walk = (items: GuideItem[], above: TrailSegment[]) => {
		for (const item of items) {
			if (item.items !== undefined) {
				const idx = item.items.find((c) => c.file?.endsWith("/index.md"));
				walk(item.items, [...above, { text: item.text, link: idx?.link }]);
			} else if (item.file !== undefined) {
				trails[`guide/${item.file}`] =
					above.at(-1)?.link === item.link ? above.slice(0, -1) : above;
			}
		}
	};
	walk(guides, [HOME]);
	if (changelog) trails["changelog.md"] = [HOME];
	return trails;
}

export function apiPageTrails(
	trailsMap: Map<string, TrailSegment[]> | undefined,
): Record<string, TrailSegment[]> {
	const trails: Record<string, TrailSegment[]> = {};
	for (const [file, trail] of trailsMap ?? []) trails[`${API_DIR}/${file}`] = [HOME, ...trail];
	return trails;
}

const siteBase = (config: LuauDocsConfig) => {
	if (!config.docs.url) return undefined;
	const p = new URL(config.docs.url).pathname.replace(/\/?$/, "/");
	return p === "/" ? undefined : p;
};
const withBase = (base: string | undefined, p: string) => `${base ?? "/"}${p.replace(/^\//, "")}`;

type HeadEntry = [string, Record<string, string>] | [string, Record<string, string>, string];

function findPublicFile(publicDir: string, names: readonly string[]): string | undefined {
	for (const name of names) {
		if (existsSync(join(publicDir, name))) return `/${name}`;
	}
	return undefined;
}

function resolveSiteAssets(
	docsDir: string,
	site: LuauDocsConfig["site"],
): {
	logo?: string | { light: string; dark: string };
	favicon?: string;
	ogImage?: string;
} {
	const publicDir = join(docsDir, "public");
	let logo: string | { light: string; dark: string } | undefined;
	if (site.logo === false) logo = undefined;
	else if (site.logo !== undefined) logo = site.logo;
	else {
		const light = findPublicFile(publicDir, ["logo-light.svg", "logo-light.png"]);
		const dark = findPublicFile(publicDir, ["logo-dark.svg", "logo-dark.png"]);
		logo =
			light && dark ? { light, dark } : findPublicFile(publicDir, ["logo.svg", "logo.png"]);
	}

	let favicon: string | undefined;
	if (site.favicon === false) favicon = undefined;
	else if (site.favicon !== undefined) favicon = site.favicon;
	else {
		favicon =
			findPublicFile(publicDir, ["favicon.svg", "favicon.ico", "favicon.png"]) ??
			(typeof logo === "string" ? logo : logo?.dark);
	}

	let ogImage: string | undefined;
	if (site.ogImage === false) ogImage = undefined;
	else if (site.ogImage !== undefined) ogImage = site.ogImage;
	else {
		ogImage = findPublicFile(publicDir, [
			"og.png",
			"og.jpg",
			"og.jpeg",
			"og.webp",
			"og-image.png",
			"og-image.jpg",
			"og-image.webp",
		]);
	}
	return { logo, favicon, ogImage };
}

function renderAccentCss(site: LuauDocsConfig["site"]): string | undefined {
	const lightRules: string[] = [];
	const darkRules: string[] = [];
	if (site.accent !== undefined) {
		const solved = solveM3EPalette(site.accent);
		if (solved) {
			lightRules.push(...schemeToCssDecls(solved.light));
			darkRules.push(...schemeToCssDecls(solved.dark));
		} else if (typeof site.accent === "string") {
			lightRules.push(
				`\t--vp-c-brand-1: oklch(from ${site.accent} clamp(0.38, l, 0.50) c h);`,
				"\t--vp-c-brand-2: oklch(from var(--vp-c-brand-1) calc(l - 0.06) c h);",
				"\t--vp-c-brand-3: var(--vp-c-brand-1);",
			);
			darkRules.push(
				`\t--vp-c-brand-1: oklch(from ${site.accent} clamp(0.64, l, 0.78) c h);`,
				"\t--vp-c-brand-2: oklch(from var(--vp-c-brand-1) calc(l + 0.07) c h);",
				"\t--vp-c-brand-3: oklch(from var(--vp-c-brand-1) calc(l - 0.04) c h);",
			);
		} else {
			lightRules.push(
				`\t--vp-c-brand-1: ${site.accent.light};`,
				"\t--vp-c-brand-2: oklch(from var(--vp-c-brand-1) calc(l - 0.06) c h);",
				"\t--vp-c-brand-3: var(--vp-c-brand-1);",
			);
			const darkBase = site.accent.dark
				? site.accent.dark
				: `oklch(from ${site.accent.light} clamp(0.64, l, 0.78) c h)`;
			darkRules.push(
				`\t--vp-c-brand-1: ${darkBase};`,
				"\t--vp-c-brand-2: oklch(from var(--vp-c-brand-1) calc(l + 0.07) c h);",
				"\t--vp-c-brand-3: oklch(from var(--vp-c-brand-1) calc(l - 0.04) c h);",
			);
		}
	}
	if (site.heroGradient !== undefined) {
		const lightPair = Array.isArray(site.heroGradient)
			? site.heroGradient
			: site.heroGradient.light;
		const darkPair = Array.isArray(site.heroGradient) ? undefined : site.heroGradient.dark;
		lightRules.push(
			"\t--vp-home-hero-name-color: transparent;",
			`\t--vp-home-hero-name-background: linear-gradient(135deg, ${lightPair[0]} 0%, ${lightPair[1]} 100%);`,
		);
		if (darkPair) {
			darkRules.push(
				`\t--vp-home-hero-name-background: linear-gradient(135deg, ${darkPair[0]} 0%, ${darkPair[1]} 100%);`,
			);
		}
	}
	if (lightRules.length === 0 && darkRules.length === 0) return undefined;
	const blocks = ["/* @generated by luaudocs. Do not edit; regenerated by every build. */"];
	if (lightRules.length > 0) blocks.push(`:root {\n${lightRules.join("\n")}\n}`);
	if (darkRules.length > 0) blocks.push(`.dark {\n${darkRules.join("\n")}\n}`);
	return `${blocks.join("\n\n")}\n`;
}

function buildSiteMeta(
	config: LuauDocsConfig,
	docsDir: string,
	guideLink: string | undefined,
	hasApi: boolean,
	changelog: boolean,
) {
	const docsUrl = config.docs.url;
	const base = siteBase(config);
	const abs = (p: string) =>
		docsUrl ? new URL(p.replace(/^\//, ""), `${docsUrl}/`).href : withBase(base, p);
	const { logo, favicon, ogImage } = resolveSiteAssets(docsDir, config.site);
	const head: HeadEntry[] = [
		...(favicon
			? ([["link", { rel: "icon", href: withBase(base, favicon) }]] as HeadEntry[])
			: []),
		["meta", { property: "og:site_name", content: config.title }],
		["meta", { property: "og:title", content: config.title }],
		["meta", { property: "og:type", content: "website" }],
		...(config.description
			? ([
					["meta", { property: "og:description", content: config.description }],
				] as HeadEntry[])
			: []),
		...(docsUrl ? ([["meta", { property: "og:url", content: docsUrl }]] as HeadEntry[]) : []),
		...(ogImage
			? ([
					["meta", { property: "og:image", content: abs(ogImage) }],
					["meta", { name: "twitter:card", content: "summary_large_image" }],
				] as HeadEntry[])
			: []),
		...(config.site.head ?? []).map<HeadEntry>((e) =>
			e.content === undefined ? [e.tag, e.attrs ?? {}] : [e.tag, e.attrs ?? {}, e.content],
		),
	];
	const nav = [
		...(config.site.nav ?? derivedNav(guideLink, hasApi, changelog)),
		...(config.site.extraNav ?? []),
	];
	const repo = config.repo;
	const onGitHub = repo !== undefined && repo.url.startsWith("https://github.com/");
	const extraSocials = config.site.socialLinks ?? [];
	const hasGithubSocial = extraSocials.some((s) => s.icon === "github");
	const socialLinks = [
		...(onGitHub && repo && !hasGithubSocial ? [{ icon: "github", link: repo.url }] : []),
		...extraSocials,
	];
	return {
		title: config.title,
		...(config.description !== undefined ? { description: config.description } : {}),
		...(base !== undefined ? { base } : {}),
		...(docsUrl ? { sitemap: { hostname: docsUrl } } : {}),
		head,
		themeConfig: {
			outline: { level: [2, 3] },
			search: { provider: "local" },
			...(config.site.siteTitle !== undefined ? { siteTitle: config.site.siteTitle } : {}),
			...(logo ? { logo } : {}),
			...(config.site.footer ? { footer: config.site.footer } : {}),
			...(nav.length > 0 ? { nav } : {}),
			...(onGitHub && repo
				? {
						editLink: {
							pattern: `${repo.url}/edit/${repo.branch}/${config.docs.dir}/:path`,
							text: "Edit this page on GitHub",
						},
					}
				: {}),
			...(socialLinks.length > 0 ? { socialLinks } : {}),
		},
	};
}

const CONFIG_MTS = `${GENERATED_NOTE}
import type { Highlighter } from "shiki";
import { defineConfig, type HeadConfig, type UserConfig } from "vitepress";
import { groupIconMdPlugin, groupIconVitePlugin } from "vitepress-plugin-group-icons";
import { codeIcons } from "./generated/icons.ts";
import { installMarkupRule } from "./generated/markup.ts";
import { inlineHighlightPlugin } from "./generated/inline-highlight.ts";
import { searchIndexCachePlugin } from "./generated/search-cache.ts";
import { whitespacePlugin } from "./generated/whitespace.ts";
import { relayLinks, signatureLinks } from "./generated/signature-links.ts";
import { apiSidebar, guideSidebar } from "./generated/sidebar.ts";
import { pageTrails } from "./generated/trails.ts";
import siteMeta from "./generated/site-meta.json" with { type: "json" };

let highlighter: Highlighter | undefined;
const meta = siteMeta as UserConfig & { base?: string; themeConfig?: Record<string, unknown> };
const SANS_FONT_RE = /(?:^|\\/)GoogleSansFlex-VF\\.[^/]+\\.woff2$/;
const MONO_FONT_RE = /(?:^|\\/)FiraCode-VF\\.[^/]+\\.woff2$/;

export default defineConfig({
	...meta,
	cleanUrls: true,
	lastUpdated: true,
	srcExclude: ${JSON.stringify(GUIDE_EXCLUDE)},
	transformHead({ assets, content }) {
		const hasCode = content.includes("<code");
		return assets
			.filter((href) => SANS_FONT_RE.test(href) || (hasCode && MONO_FONT_RE.test(href)))
			.map<HeadConfig>((href) => [
				"link",
				{ rel: "preload", href, as: "font", type: "font/woff2", crossorigin: "" },
			]);
	},
	markdown: {
		defaultHighlightLang: "luau",
		languages: ${JSON.stringify(LANGUAGES)},
		codeTransformers: [signatureLinks(meta.base ?? "/")],
		shikiSetup(shiki) { highlighter = shiki; },
		config(md) {
			installMarkupRule(md, pageTrails);
			inlineHighlightPlugin(md, () => highlighter);
			whitespacePlugin(md);
			md.use(groupIconMdPlugin);
			relayLinks(md);
		},
	},
	themeConfig: { ...meta.themeConfig, sidebar: { "/api/": apiSidebar, "/guide/": guideSidebar } },
	vite: { plugins: [searchIndexCachePlugin(), groupIconVitePlugin({ customIcon: codeIcons })] },
});
`;

const renderThemeEntry = (hasAccentCss: boolean, hasCustomCss: boolean) =>
	[
		GENERATED_NOTE,
		'import { useData, type EnhanceAppContext } from "vitepress";',
		'import DefaultTheme from "vitepress/theme-without-fonts";',
		'import "virtual:group-icons.css";',
		'import "../generated/luaudocs.css";',
		...(hasAccentCss ? ['import "../generated/accent.css";'] : []),
		...(hasCustomCss ? ['import "../../custom.css";'] : []),
		'import { createLuauDocsLayout, installRouteTransitions } from "../generated/layout.ts";',
		"",
		"export default {",
		"\textends: DefaultTheme,",
		"\tLayout: createLuauDocsLayout(DefaultTheme.Layout, useData),",
		"\tenhanceApp({ router, siteData }: EnhanceAppContext) {",
		"\t\tinstallRouteTransitions(router, undefined, siteData);",
		"\t},",
		"};",
		"",
	].join("\n");

function runtimeTemplates(): Map<string, Buffer> {
	const dir = join(packageRoot(), "templates", "runtime");
	return new Map(filesUnder(dir).map(({ abs, rel }) => [rel, readFileSync(abs)]));
}

const README_COPY = "generated/readme.md";
const HIDE_BEFORE = "<!--moonwave-hide-before-this-line-->";
const HIDE_AFTER = "<!--moonwave-hide-after-this-line-->";

function findOutsideFences(content: string, marker: string, last: boolean): number {
	const parts = splitFences(content);
	let offset = 0;
	let found = -1;
	for (let i = 0; i < parts.length; i += 1) {
		const seg = parts[i]!;
		if (i % 2 === 0) {
			const idx = last ? seg.lastIndexOf(marker) : seg.indexOf(marker);
			if (idx !== -1) {
				found = offset + idx;
				if (!last) return found;
			}
		}
		offset += seg.length;
	}
	return found;
}

function readmeInclude(context: BuildContext): { text: string; unresolved: string[] } | undefined {
	const readmePath = join(context.root, "README.md");
	if (!existsSync(readmePath)) return undefined;
	let content = readFileSync(readmePath, "utf8");
	const before = findOutsideFences(content, HIDE_BEFORE, true);
	if (before !== -1) content = content.slice(before + HIDE_BEFORE.length);
	const after = findOutsideFences(content, HIDE_AFTER, false);
	if (after !== -1) content = content.slice(0, after);
	const trimmed = `${content.trim()}\n`;

	const repo = context.config.repo;
	const docsPrefix = `${context.config.docs.dir}/`;
	const base = siteBase(context.config);
	const toSite = (p: string, slot: TargetSlot) => (slot === "href" ? withBase(base, p) : p);
	const unresolved = new Set<string>();
	const convert = (target: string, slot: TargetSlot): string => {
		if (/^(?:[a-z][a-z0-9+.-]*:|\/|[#?])/i.test(target)) return target;
		const cut = target.search(/[#?]/);
		const suffix = cut === -1 ? "" : target.slice(cut);
		const relPath = (cut === -1 ? target : target.slice(0, cut)).replace(/^(?:\.\/)+/, "");
		if (relPath === "") return target;
		const fromStatic = moonwaveStaticTarget(relPath);
		const path =
			fromStatic !== undefined &&
			existsSync(join(context.docsDir, "public", fromStatic.slice(1)))
				? `${docsPrefix}public${fromStatic}`
				: relPath;
		if (path.startsWith(docsPrefix)) {
			const below = path.slice(docsPrefix.length);
			if (below.startsWith("public/"))
				return toSite(`/${below.slice("public/".length)}${suffix}`, slot);
			if (below.endsWith(".md")) return toSite(`/${pageRoute(below)}${suffix}`, slot);
		}
		if (repo !== undefined && !relPath.split("/").includes("..")) {
			return `${repoFileUrl(repo, relPath, slot === "image" || slot === "src")}${suffix}`;
		}
		unresolved.add(target);
		return target;
	};
	const imageLabels = imageReferenceLabels(trimmed);
	return {
		text: mapOutsideFences(trimmed, (seg) =>
			mapOutsideCodeSpans(seg, (prose) => rewriteTargets(prose, convert, imageLabels)),
		),
		unresolved: [...unresolved],
	};
}

const INDEX_MARKER = [
	`${GENERATED_MARK}; rewritten by every build. Replace this file (or just`,
	"# delete this comment) to take over the landing page.",
];

export const heroActions = (guideLink: string | undefined, hasApi: boolean) => [
	...(guideLink ? [{ theme: "brand", text: "Get Started", link: guideLink }] : []),
	...(hasApi
		? [{ theme: guideLink ? "alt" : "brand", text: "API Reference", link: "/api/" }]
		: []),
];

const YAML_RESERVED = /^(?:true|false|null|~|yes|no|on|off|y|n|[+-]?\.inf|\.nan)$/i;
const YAML_NUMERIC =
	/^[+-]?(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)$/;

export function homeLayoutPage(options: {
	marker?: string[];
	title: string;
	tagline?: string;
	image?: string;
	actions: Array<{ theme: string; text: string; link: string }>;
	features?: Array<{ title: string; details?: string; iconSrc?: string }>;
	includeReadme?: boolean;
}): string {
	const scalar = (v: string) =>
		v === "" ||
		/[:#"'\[\]{}&*!|>%@`\\\n\r,\t]|^[?-]|^\s|\s$/.test(v) ||
		YAML_RESERVED.test(v) ||
		YAML_NUMERIC.test(v)
			? JSON.stringify(v)
			: v;
	const lines = [
		"---",
		...(options.marker ?? []),
		...(options.marker !== undefined ? ["editLink: false", "lastUpdated: false"] : []),
		"layout: home",
		"",
		"hero:",
		`  name: ${JSON.stringify(options.title)}`,
		...(options.tagline !== undefined ? [`  tagline: ${JSON.stringify(options.tagline)}`] : []),
		...(options.image !== undefined ? [`  image: ${JSON.stringify(options.image)}`] : []),
		...(options.actions.length > 0 ? ["  actions:"] : []),
		...options.actions.flatMap((a) => [
			`    - theme: ${scalar(a.theme)}`,
			`      text: ${scalar(a.text)}`,
			`      link: ${scalar(a.link)}`,
		]),
	];
	for (const [i, c] of (options.features ?? []).entries()) {
		if (i === 0) lines.push("", "features:");
		lines.push(`  - title: ${JSON.stringify(c.title)}`);
		if (c.details !== undefined) lines.push(`    details: ${JSON.stringify(c.details)}`);
		if (c.iconSrc !== undefined)
			lines.push("    icon:", `      src: ${JSON.stringify(c.iconSrc)}`);
	}
	lines.push("---", "");
	if (options.includeReadme) lines.push(`<!--@include: ./.vitepress/${README_COPY}-->`, "");
	return lines.join("\n");
}

const DEFAULT_CF_HEADERS = `${GENERATED_MARK}; immutable caching for hashed Cloudflare Pages assets.
/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;
const UNMARKED_CHANGELOG = generatedFrontmatter("Changelog");
const CHANGELOG_HEADER = UNMARKED_CHANGELOG.replace(
	/^---\n/,
	`---\n${GENERATED_MARK}; copied from CHANGELOG.md by every build.\n`,
);
const isVitepressOwn = (rel: string) =>
	rel === "dist" ||
	rel.startsWith("dist/") ||
	rel === "cache" ||
	rel.startsWith("cache/") ||
	rel.includes(".timestamp-");

export interface SiteSyncOptions {
	guides: GuideItem[];
	apiSidebar: SidebarItem[] | undefined;
	apiTrails?: Map<string, TrailSegment[]>;
	hasErrors?: boolean;
}

export function syncSite(context: BuildContext, options: SiteSyncOptions): string[] {
	const { config, docsDir } = context;
	const warnings: string[] = [];
	const guideLink = firstGuidePage(options.guides);
	const hasChangelogSrc = existsSync(join(context.root, "CHANGELOG.md"));
	const changelogOn = config.docs.changelog !== false && hasChangelogSrc;
	const hasApi =
		options.apiSidebar !== undefined
			? options.apiSidebar.length > 0
			: existsSync(join(context.apiDir, "index.md"));
	const indexPath = join(docsDir, "index.md");
	const existingIndex = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : undefined;
	const suppliesIndex = existingIndex === undefined || isGeneratedFile(existingIndex);
	const readme = config.docs.includeReadme || suppliesIndex ? readmeInclude(context) : undefined;

	const accentCss = renderAccentCss(config.site);
	const files = new Map<string, string | Uint8Array>([
		["config.mts", CONFIG_MTS],
		[
			"generated/site-meta.json",
			jsonFile(buildSiteMeta(config, docsDir, guideLink, hasApi, changelogOn)),
		],
		[
			"theme/index.ts",
			renderThemeEntry(accentCss !== undefined, existsSync(join(docsDir, "custom.css"))),
		],
		...(accentCss !== undefined ? ([["generated/accent.css", accentCss]] as const) : []),
		...[...runtimeTemplates()].map(([k, v]) => [`generated/${k}`, v] as const),
	]);
	const prevApiNav = join(docsDir, ".vitepress", "generated", API_NAV);
	files.set(
		`generated/${API_NAV}`,
		options.apiSidebar === undefined && existsSync(prevApiNav)
			? readFileSync(prevApiNav, "utf8")
			: genModule(
					[
						'import type { DefaultTheme } from "vitepress";',
						'import type { PageTrails } from "./markup.ts";',
					],
					[
						`export const apiSidebar: DefaultTheme.SidebarItem[] = ${JSON.stringify(options.apiSidebar ?? [], null, "\t")};`,
						`export const apiTrails: PageTrails = ${JSON.stringify(apiPageTrails(options.apiTrails), null, "\t")};`,
					],
				),
	);
	files.set(
		"generated/sidebar.ts",
		genModule(
			['import type { DefaultTheme } from "vitepress";'],
			[
				`export { apiSidebar } from "./${API_NAV}";`,
				`export const guideSidebar: DefaultTheme.SidebarItem[] = ${JSON.stringify(guideSidebarItems(options.guides), null, "\t")};`,
			],
		),
	);
	files.set(
		"generated/trails.ts",
		genModule(
			[
				'import type { PageTrails } from "./markup.ts";',
				`import { apiTrails } from "./${API_NAV}";`,
			],
			[
				`const guideTrails: PageTrails = ${JSON.stringify(guidePageTrails(options.guides, changelogOn), null, "\t")};`,
				"export const pageTrails: PageTrails = { ...guideTrails, ...apiTrails };",
			],
		),
	);
	if (config.docs.includeReadme) {
		if (readme !== undefined) files.set(README_COPY, readme.text);
		else warnings.push("warning: [docs] includeReadme is enabled but README.md was not found");
	} else if (!suppliesIndex && existingIndex!.includes(README_COPY)) {
		warnings.push(
			`warning: index.md includes .vitepress/${README_COPY}, which only [docs] includeReadme = true keeps; re-enable it or drop the include`,
		);
	}
	if (readme && readme.unresolved.length > 0) {
		warnings.push(
			`warning: README.md links ${readme.unresolved.join(", ")}, which the generated ${config.repo === undefined ? "site does not serve; set [repo] to point them at the repository" : "site does not serve and [repo] cannot reach"}`,
		);
	}
	syncDir(join(docsDir, ".vitepress"), files, !options.hasErrors, isVitepressOwn);

	if (suppliesIndex) {
		writeIfChanged(
			indexPath,
			readme !== undefined
				? [
						"---",
						...INDEX_MARKER,
						"editLink: false",
						"lastUpdated: false",
						"---",
						"",
						readme.text,
					].join("\n")
				: homeLayoutPage({
						marker: INDEX_MARKER,
						title: config.title,
						tagline: config.description,
						actions: heroActions(guideLink, hasApi),
					}),
		);
	}
	const gitignorePath = join(docsDir, ".gitignore");
	if (!existsSync(gitignorePath)) {
		const tpl = readFileSync(
			join(packageRoot(), "templates", "site", "gitignore"),
			"utf8",
		).trimEnd();
		writeIfChanged(
			gitignorePath,
			[
				`${GENERATED_MARK}; created because it was missing, then yours: the`,
				"# build never rewrites an existing .gitignore.",
				tpl,
				...(suppliesIndex
					? [
							"",
							"# the generated landing page (drop when you write your own index.md)",
							"index.md",
						]
					: []),
				"",
				"# this file; drop this line to commit it",
				".gitignore",
				"",
			].join("\n"),
		);
	}
	const headersPath = join(docsDir, "public", "_headers");
	const existingHeaders = existsSync(headersPath) ? readFileSync(headersPath, "utf8") : undefined;
	if (existingHeaders === undefined || isGeneratedFile(existingHeaders)) {
		writeIfChanged(headersPath, DEFAULT_CF_HEADERS);
	}
	writeIfChanged(
		join(docsDir, "package.json"),
		jsonFile({
			"//": "Generated by luaudocs; regenerated by every build. Do not edit.",
			name: `${
				config.title
					.toLowerCase()
					.replace(/[^a-z0-9-]+/g, "-")
					.replace(/^-+|-+$/g, "") || "project"
			}-docs`,
			private: true,
			type: "module",
			devDependencies: Object.fromEntries(
				SITE_DEPENDENCIES.map((n) => [n, pkg.devDependencies[n]]),
			),
		}),
	);
	if (!options.hasErrors) {
		const clTarget = join(docsDir, "changelog.md");
		if (changelogOn) {
			writeIfChanged(
				clTarget,
				`${CHANGELOG_HEADER}\n\n${readFileSync(join(context.root, "CHANGELOG.md"), "utf8")}`,
			);
		} else {
			if (existsSync(clTarget)) {
				const raw = readFileSync(clTarget, "utf8");
				if (
					isGeneratedFile(raw) ||
					raw.replace(/\r\n/g, "\n").startsWith(UNMARKED_CHANGELOG)
				)
					rmSync(clTarget);
			}
			if (config.docs.changelog === true && !hasChangelogSrc) {
				warnings.push(
					"warning: [docs] changelog is enabled but CHANGELOG.md was not found",
				);
			}
		}
	}
	return warnings;
}
