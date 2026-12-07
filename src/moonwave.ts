/** Implements `luaudocs init --from-moonwave`: config, MDX pages, and Infima CSS migration. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
	compareCodePoints,
	DEFAULT_BRANCH,
	DEFAULT_ENTRIES,
	errorMessage,
	isRecord,
	normalizeGitRepoUrl,
	probeEntries,
} from "./config";
import {
	CODE_SPAN,
	frontmatter,
	frontmatterBlock,
	frontmatterField as field,
	HTML_COMMENT_INLINE,
	mapOutsideCodeSpans,
	moonwaveStaticTarget,
	outsideCodeSpans,
	outsideFences,
	REWRITTEN_COMPONENTS,
	rewriteTargets,
	splitFences,
} from "./markdown";
import { filesUnder } from "./pages";
import {
	CATEGORY_FILES,
	CATEGORY_KEYS,
	derivedNav,
	heroActions,
	homeLayoutPage,
	parseCategory,
} from "./site";

export interface MoonwaveSource {
	raw: Record<string, unknown>;
	projectDir: string;
	title: string | undefined;
	description: string | undefined;
	hasHomeBranding: boolean;
}
export interface MoonwaveConversion {
	configToml: string;
	homeIndexMd?: string;
	report: string[];
}
export interface MoonwavePage {
	destRel: string;
	content: string | Buffer;
}
export interface MoonwavePages {
	files: MoonwavePage[];
	report: string[];
}
export interface ConvertedMdx {
	content: string;
	components: string[];
}

const tableOf = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const strOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const EXTERNAL_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const rooted = (p: string) => (EXTERNAL_URL.test(p) ? p : `/${p.replace(/^\/+/, "")}`);
const joinedUrl = (host: string, base: unknown, fallback: string) => {
	const p = strOf(base) ?? fallback;
	return URL.canParse(p, host) ? new URL(p, host).href : undefined;
};
const unmapped = (
	raw: Record<string, unknown>,
	path: string,
	handled: string[],
	silent: string[] = [],
) =>
	Object.keys(raw)
		.filter((k) => !handled.includes(k) && !silent.includes(k))
		.map((k) => (path ? `${path}.${k}` : k));

export function readMoonwave(moonwavePath: string): MoonwaveSource {
	const filename = basename(moonwavePath);
	const text = readFileSync(moonwavePath, "utf8");
	let parsed: unknown;
	try {
		parsed = moonwavePath.endsWith(".json") ? JSON.parse(text) : parseToml(text);
	} catch (error) {
		throw new Error(`${filename}: ${errorMessage(error)}`);
	}
	if (!isRecord(parsed)) throw new Error(`${filename}: expected a table/object at the root`);
	const docusaurus = tableOf(parsed.docusaurus);
	const home = tableOf(parsed.home);
	return {
		raw: parsed,
		projectDir: dirname(moonwavePath),
		title: strOf(parsed.title),
		description: strOf(docusaurus.tagline),
		hasHomeBranding:
			typeof home.bannerImage === "string" ||
			(Array.isArray(home.features) && home.features.length > 0),
	};
}

export function convertMoonwave(
	source: MoonwaveSource,
	options: {
		fallbackTitle?: string;
		docsDir?: string;
		guideLink?: string;
		homeReadme?: boolean;
	} = {},
): MoonwaveConversion {
	const { raw, projectDir, title, description } = source;
	const { docsDir, guideLink } = options;
	const docu = tableOf(raw.docusaurus);
	const navbar = tableOf(raw.navbar);
	const footer = tableOf(raw.footer);
	const home = tableOf(raw.home);
	const resolvedTitle = title ?? options.fallbackTitle ?? "Documentation";
	const config: Record<string, unknown> = {
		title: resolvedTitle,
		...(description ? { description } : {}),
	};

	const probed = probeEntries(projectDir, ["lib", "src"], true);
	config.source = { entries: probed.length > 0 ? probed : DEFAULT_ENTRIES };

	const org = strOf(docu.organizationName);
	const project = strOf(docu.projectName);
	const rawRepo = strOf(raw.gitRepoUrl);
	const repoUrl =
		(rawRepo !== undefined ? normalizeGitRepoUrl(rawRepo) : undefined) ??
		(org && project ? normalizeGitRepoUrl(`https://github.com/${org}/${project}`) : undefined);
	if (repoUrl)
		config.repo = { url: repoUrl, branch: strOf(raw.gitSourceBranch) ?? DEFAULT_BRANCH };

	const logo = tableOf(navbar.logo);
	const itemsReport: string[] = [];
	const nav: Array<{ text: string; link: string }> = [];
	(Array.isArray(navbar.items) ? navbar.items : []).forEach((item, i) => {
		const e = tableOf(item);
		const link = strOf(e.href) ?? e.to;
		if (typeof e.label === "string" && typeof link === "string") {
			nav.push({ text: e.label, link: convertTarget(rooted(link)) });
		} else itemsReport.push(`navbar.items[${i}]`);
	});
	const site: Record<string, unknown> = {
		...(typeof navbar.title === "string" ? { siteTitle: navbar.title } : {}),
		...(typeof docu.favicon === "string" ? { favicon: rooted(docu.favicon) } : {}),
		...(typeof logo.src === "string"
			? {
					logo:
						typeof logo.srcDark === "string"
							? { light: rooted(logo.src), dark: rooted(logo.srcDark) }
							: rooted(logo.src),
				}
			: {}),
		...(typeof footer.copyright === "string"
			? { footer: { copyright: footer.copyright } }
			: {}),
		...(nav.length > 0
			? {
					nav: [
						...derivedNav(
							guideLink,
							true,
							raw.changelog !== false && existsSync(join(projectDir, "CHANGELOG.md")),
						),
						...nav,
					],
				}
			: {}),
	};
	if (Object.keys(site).length > 0) config.site = site;

	const docsUrl =
		typeof docu.url === "string"
			? (joinedUrl(docu.url, docu.baseUrl, "/") ?? docu.url)
			: org
				? joinedUrl(
						`https://${org}.github.io`,
						docu.baseUrl,
						project ? `/${project}/` : "/",
					)
				: undefined;
	const docs: Record<string, unknown> = {
		...(docsDir ? { dir: docsDir } : {}),
		...(raw.changelog === false ? { changelog: false } : {}),
		...(home.includeReadme === true ? { includeReadme: true } : {}),
		...(docsUrl ? { url: docsUrl } : {}),
	};
	if (Object.keys(docs).length > 0) config.docs = docs;

	const features = Array.isArray(home.features) ? home.features.map(tableOf) : [];
	const banner = typeof home.bannerImage === "string" ? rooted(home.bannerImage) : undefined;
	const homeIndexMd =
		banner !== undefined || features.length > 0
			? homeLayoutPage({
					title: resolvedTitle,
					tagline: description,
					image: banner,
					actions: heroActions(guideLink, true),
					features: features.map((c) => ({
						title: strOf(c.title) ?? "",
						details: strOf(c.description),
						iconSrc: strOf(c.image) !== undefined ? rooted(strOf(c.image)!) : undefined,
					})),
					includeReadme:
						(options.homeReadme ?? home.includeReadme === true) &&
						existsSync(join(projectDir, "README.md")),
				})
			: undefined;

	const paths = [
		...unmapped(raw, "", [
			"title",
			"gitRepoUrl",
			"gitSourceBranch",
			"changelog",
			"docusaurus",
			"navbar",
			"footer",
			"home",
		]),
		...unmapped(
			docu,
			"docusaurus",
			["tagline", "url", "baseUrl", "favicon", "organizationName", "projectName"],
			["deploymentBranch", "onBrokenLinks", "onBrokenMarkdownLinks", "trailingSlash"],
		),
		...unmapped(navbar, "navbar", ["title", "items", "logo"]),
		...itemsReport,
		...unmapped(footer, "footer", ["copyright"], ["style"]),
		...unmapped(home, "home", ["includeReadme", "bannerImage", "features"], ["enabled"]),
	];
	const report = [
		...(paths.length > 0 ? [`  no equivalent: ${paths.join(", ")}`] : []),
		...(site.nav !== undefined
			? [
					"  note: [[site.nav]] replaces the derived navbar, so its entries are baked ahead of yours; edit them in luaudocs.toml",
				]
			: []),
	];
	return { configToml: stringifyToml(config) + "\n", homeIndexMd, report };
}

const PAGE_EXT = /\.mdx?$/;

export function collectMoonwavePages(projectDir: string): MoonwavePages {
	const files: MoonwavePage[] = [];
	const checkByHand: string[] = [];
	const reactPages: string[] = [];
	const apiPages: string[] = [];
	const drafts: string[] = [];

	const convert = (abs: string, srcRel: string, destRel: string) => {
		const text = readFileSync(abs, "utf8");
		const block = frontmatter(text);
		if (field(block, "draft") === "true" || field(block, "unlisted") === "true")
			return void drafts.push(srcRel);
		const { content, components } = convertMdxPage(text);
		const dest = destRel.replace(PAGE_EXT, ".md");
		files.push({ destRel: dest, content });
		if (field(block, "slug|id") !== undefined) {
			checkByHand.push(
				`  check by hand: ${dest} sets slug/id, but its URL follows the file path here`,
			);
		}
		if (components.length > 0) {
			checkByHand.push(
				`  check by hand: ${dest} still uses ${components.map((n) => `<${n}>`).join(", ")}`,
			);
		}
	};

	for (const { abs, rel } of filesUnder(join(projectDir, "docs"))) {
		if (PAGE_EXT.test(rel)) {
			convert(abs, `docs/${rel}`, `guide/${rel}`);
			continue;
		}
		const content = readFileSync(abs);
		files.push({ destRel: `guide/${rel}`, content });
		if (CATEGORY_FILES.includes(basename(rel))) {
			const extra = Object.keys(
				parseCategory(`docs/${rel}`, content.toString("utf8")),
			).filter((k) => !(CATEGORY_KEYS as readonly string[]).includes(k));
			if (extra.length > 0) {
				checkByHand.push(
					`  check by hand: guide/${rel} sets ${extra.join(", ")}, which the sidebar does not read`,
				);
			}
		}
	}
	for (const { abs, rel } of filesUnder(join(projectDir, "pages"))) {
		if (rel.startsWith("api/")) apiPages.push(`pages/${rel}`);
		else if (PAGE_EXT.test(rel)) convert(abs, `pages/${rel}`, rel);
		else if (/\.(?:[jt]sx?|html|css)$/.test(rel)) reactPages.push(`pages/${rel}`);
		else files.push({ destRel: rel, content: readFileSync(abs) });
	}
	const customCss = join(projectDir, ".moonwave", "custom.css");
	if (existsSync(customCss)) {
		const { content, leftover } = convertInfimaCss(readFileSync(customCss, "utf8"));
		files.push({ destRel: "custom.css", content });
		if (leftover.length > 0)
			checkByHand.push(`  check by hand: custom.css still uses ${leftover.join(", ")}`);
	}
	const blogDir = join(projectDir, "blog");
	return {
		files,
		report: [
			...(reactPages.length > 0
				? [`  no equivalent: ${reactPages.join(", ")} (only markdown pages convert)`]
				: []),
			...(apiPages.length > 0
				? [`  skipped: ${apiPages.join(", ")} (api/ belongs to the generated pages)`]
				: []),
			...(drafts.length > 0
				? [
						`  skipped: ${drafts.join(", ")} (draft/unlisted; moonwave did not publish them)`,
					]
				: []),
			...(existsSync(blogDir) && readdirSync(blogDir).length > 0
				? ["  no equivalent: blog/ (the generated site has no blog)"]
				: []),
			...(existsSync(join(projectDir, ".moonwave", "sidebars.js"))
				? [
						"  no equivalent: .moonwave/sidebars.js (the guide sidebar is derived from the pages)",
					]
				: []),
			...checkByHand,
		],
	};
}

const INFIMA_RENAMES: Array<[RegExp, string]> = [
	[/--ifm-color-primary-darker(?![\w-])/g, "--vp-c-brand-3"],
	[/--ifm-color-primary-dark(?![\w-])/g, "--vp-c-brand-2"],
	[/--ifm-color-primary(?![\w-])/g, "--vp-c-brand-1"],
	[/--ifm-background-color(?![\w-])/g, "--vp-c-bg"],
	[/\[data-theme=["']dark["']\]/g, ".dark"],
];

export function convertInfimaCss(css: string): { content: string; leftover: string[] } {
	let content = css;
	for (const [pat, rep] of INFIMA_RENAMES) content = content.replace(pat, rep);
	return {
		content,
		leftover: [...new Set([...content.matchAll(/--ifm-[\w-]+/g)].map((m) => m[0]))].sort(
			compareCodePoints,
		),
	};
}

const KNOWN_COMPONENTS = new Set<string>([...REWRITTEN_COMPONENTS, "Badge"]);
const REGEX_PRE_KW = new Set(
	"return case throw in of typeof void delete new yield await else do".split(" "),
);

interface EsmState {
	depth: number;
	inBlock: boolean;
	quote: "'" | '"' | "`" | undefined;
	tplExprs: number[];
	canRegex: boolean;
}

function scanEsmLine(line: string, s: EsmState): void {
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i]!;
		const next = line[i + 1];
		if (s.inBlock) {
			if (ch === "*" && next === "/") {
				s.inBlock = false;
				i += 1;
			}
			continue;
		}
		if (s.quote !== undefined) {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (s.quote === "`" && ch === "$" && next === "{") {
				s.quote = undefined;
				s.tplExprs.push((s.depth += 1));
				s.canRegex = true;
				i += 1;
				continue;
			}
			if (ch === s.quote || (ch === "\n" && s.quote !== "`")) {
				s.quote = undefined;
				s.canRegex = false;
			}
			continue;
		}
		if (ch === "/" && next === "/") break;
		if (ch === "/" && next === "*") {
			s.inBlock = true;
			i += 1;
			continue;
		}
		if (ch === "/" && s.canRegex) {
			let inClass = false;
			for (i += 1; i < line.length && line[i] !== "\n"; i += 1) {
				if (line[i] === "\\") i += 1;
				else if (line[i] === "[") inClass = true;
				else if (line[i] === "]") inClass = false;
				else if (line[i] === "/" && !inClass) break;
			}
			s.canRegex = false;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			s.quote = ch;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") {
			s.depth += 1;
			s.canRegex = true;
		} else if (ch === ")" || ch === "]" || ch === "}") {
			if (ch === "}" && s.tplExprs.at(-1) === s.depth) {
				s.tplExprs.pop();
				s.depth = Math.max(0, s.depth - 1);
				s.quote = "`";
				continue;
			}
			s.depth = Math.max(0, s.depth - 1);
			s.canRegex = ch === "}";
		} else if (/[A-Za-z_$]/.test(ch)) {
			let j = i + 1;
			while (j < line.length && /[\w$]/.test(line[j]!)) j += 1;
			s.canRegex = REGEX_PRE_KW.has(line.slice(i, j));
			i = j - 1;
		} else if (/[0-9]/.test(ch)) s.canRegex = false;
		else if (!/\s/.test(ch)) s.canRegex = true;
	}
}

function stripEsm(segment: string): string {
	const kept: string[] = [];
	let atStart = true;
	let dropping = false;
	const state: EsmState = {
		depth: 0,
		inBlock: false,
		quote: undefined,
		tplExprs: [],
		canRegex: true,
	};
	for (const line of segment.split(/(?<=\n)/)) {
		const blank = line.trim() === "";
		const open = state.depth > 0 || state.inBlock || state.quote !== undefined;
		if (dropping && (!blank || open)) {
			scanEsmLine(line, state);
			continue;
		}
		dropping = atStart && !blank && /^(?:import|export)\s/.test(line);
		if (dropping) {
			Object.assign(state, { depth: 0, inBlock: false, quote: undefined, canRegex: true });
			state.tplExprs.length = 0;
			scanEsmLine(line, state);
		} else kept.push(line);
		atStart = blank;
	}
	return kept.join("");
}

const COMMENT_OR_SPAN = new RegExp(
	`${CODE_SPAN.source}|\\{\\s*\\/\\*([\\s\\S]*?)\\*\\/\\s*\\}`,
	"g",
);
const JSX_SPACE = /\{\s*(["'])[ \t]*\1\s*\}/g;
const convertTarget = (target: string) =>
	EXTERNAL_URL.test(target)
		? target
		: (moonwaveStaticTarget(target) ??
			target.replace(/^\/docs(?=\/|$)/, "/guide").replace(/\.mdx(?=$|[#?])/, ".md"));

function convertFence(fence: string): string {
	const nl = fence.indexOf("\n");
	const opener = nl === -1 ? fence : fence.slice(0, nl);
	let conv = opener.replace(
		/[ \t]+title=(["'])(.*?)\1/,
		(_m, _q: string, t: string) => ` [${t}]`,
	);
	const nums = conv.match(/[ \t]+showLineNumbers(?:=\{?(\d+)\}?)?/);
	if (nums) {
		conv = conv
			.replace(nums[0], "")
			.replace(
				/^([ \t]{0,3}(?:`{3,}|~{3,})[^ \t]*)/,
				`$1:line-numbers${nums[1] !== undefined ? `=${nums[1]}` : ""}`,
			);
	}
	return conv === opener ? fence : conv + (nl === -1 ? "" : fence.slice(nl));
}

export function convertMdxPage(text: string): ConvertedMdx {
	const block = frontmatterBlock(text) ?? "";
	const content =
		block +
		splitFences(text.slice(block.length))
			.map((seg, i) =>
				i % 2 === 1
					? convertFence(seg)
					: mapOutsideCodeSpans(
							stripEsm(seg).replace(
								COMMENT_OR_SPAN,
								(m, _s: string | undefined, b?: string) =>
									b === undefined ? m : `<!--${b.replace(/--/g, "- -")}-->`,
							),
							(prose) => rewriteTargets(prose.replace(JSX_SPACE, " "), convertTarget),
						),
			)
			.join("");
	const components = new Set<string>();
	for (const seg of outsideFences(content)) {
		for (const prose of outsideCodeSpans(seg.replace(HTML_COMMENT_INLINE, ""))) {
			for (const m of prose.matchAll(/<([A-Z][A-Za-z0-9]*)\b/g)) {
				if (!KNOWN_COMPONENTS.has(m[1]!)) components.add(m[1]!);
			}
		}
	}
	return { content, components: [...components].sort(compareCodePoints) };
}
