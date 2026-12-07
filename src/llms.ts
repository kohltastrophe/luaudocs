/** Generates site `llms.txt` / `llms-full.txt` and low-churn repo-root `llms.txt`. */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { codeSpan, docSummary, linkDestination, plainMarkdown, unwrap } from "./markdown";
import type { TreeNode } from "./nav";
import {
	apiHref,
	apiPageFile,
	displayTitle,
	GENERATED_COMMENT_MARK,
	isGeneratedFile,
	memberAccess,
	membersByKind,
	pageSummaryDoc,
	syncFile,
	toPosix,
	writeIfChanged,
	type BuildContext,
	type PageMember,
	type PageModel,
	type PageSection,
	type PageType,
} from "./pages";
import {
	badgeLabels,
	formatMemberHead,
	formatTypeHead,
	READ_ONLY_LABEL,
	reexportLabel,
	renderProject,
	type BadgeLabel,
	type EmitResult,
	type RenderedModel,
} from "./render";
import {
	collectGuides,
	flattenGuides,
	readDocPage,
	readHomePage,
	type DocPage,
	type GuideItem,
} from "./site";

interface Section {
	heading: string;
	entries: string[];
}

const escBrackets = (t: string) => t.replace(/[[\]]/g, "\\$&");
const entry = (title: string, target: string, note: string) =>
	`- [${title}](${linkDestination(target)})${note ? `: ${note}` : ""}`;
const summaryText = (doc: string | undefined) => plainMarkdown(docSummary(doc));
const stripSiteApiLinks = (t: string) => t.replace(/\[([^\]]+)\]\(\/api\/[^)\s]*\)/g, "$1");

function llmsIndex(
	title: string,
	summary: string | undefined,
	info: string[],
	sections: Section[],
) {
	const lines = [`# ${unwrap(title).trim()}`, ""];
	const lead = summary ? unwrap(summary).trim() : "";
	if (lead) lines.push(`> ${lead}`, "");
	for (const p of info) lines.push(p, "");
	for (const s of sections) lines.push(`## ${s.heading}`, "", ...s.entries, "");
	return lines.join("\n").trimEnd() + "\n";
}

function collectDocSections(opts: {
	docsDir: string;
	guides: GuideItem[];
	changelogPath: string;
	ignoreGeneratedHome?: boolean;
	stripSiteLinks?: boolean;
	href: (p: DocPage) => string;
	api: Section[];
}) {
	const listed = (p: DocPage) =>
		entry(
			escBrackets(p.title),
			opts.href(p),
			opts.stripSiteLinks ? stripSiteApiLinks(p.description ?? "") : (p.description ?? ""),
		);
	const found = readHomePage(opts.docsDir);
	const home = opts.ignoreGeneratedHome && found?.generated ? undefined : found;
	const guidePages = [...(home?.page ? [home.page] : []), ...flattenGuides(opts.guides)];
	const sections: Section[] = [
		...(guidePages.length > 0 ? [{ heading: "Guides", entries: guidePages.map(listed) }] : []),
		...opts.api,
	];
	const changelog = readDocPage(opts.changelogPath, "/changelog");
	if (changelog) sections.push({ heading: "Optional", entries: [listed(changelog)] });
	return { summary: home?.tagline, guidePages, sections };
}

export function syncLlms(context: BuildContext, guides: GuideItem[], result: EmitResult): void {
	const { config, docsDir } = context;
	if (!config.docs.llms) return;
	const siteUrl = config.docs.url ?? "";
	const ordered: PageModel[] = [];
	const seen = new Set<string>();
	const visit = (n: TreeNode) => {
		if (!seen.has(n.page.moduleId)) {
			seen.add(n.page.moduleId);
			ordered.push(n.page);
		}
		n.children.forEach(visit);
	};
	result.accessTree.forEach(visit);
	for (const p of result.pageModels) if (!seen.has(p.moduleId)) ordered.push(p);

	const apiBodies: string[] = [];
	const api: Section[] =
		ordered.length > 0
			? [
					{
						heading: "API Reference",
						entries: ordered.map((page) => {
							const r = result.pages.get(apiPageFile(page.slug));
							if (r !== undefined) apiBodies.push(plainMarkdown(r));
							return entry(
								escBrackets(displayTitle(page)),
								`${siteUrl}${apiHref(page.slug)}`,
								summaryText(pageSummaryDoc(page)),
							);
						}),
					},
				]
			: [];

	const { summary, guidePages, sections } = collectDocSections({
		docsDir,
		guides,
		changelogPath: join(docsDir, "changelog.md"),
		href: (p) => `${siteUrl}${p.link}`,
		api,
	});
	const publicDir = join(docsDir, "public");
	if (sections.length === 0) {
		syncFile(join(publicDir, "llms.txt"), undefined);
		syncFile(join(publicDir, "llms-full.txt"), undefined);
		return;
	}
	const bodies = [
		...guidePages.map((g) => {
			const b = plainMarkdown(g.text);
			return b.startsWith("# ") ? b : `# ${g.title}\n\n${b}`;
		}),
		...apiBodies,
	];
	syncFile(
		join(publicDir, "llms.txt"),
		llmsIndex(config.title, config.description ?? summary, [], sections),
	);
	syncFile(
		join(publicDir, "llms-full.txt"),
		bodies.length > 0 ? bodies.join("\n\n") + "\n" : undefined,
	);
}

export const LOCAL_LLMS_FILE = "llms.txt";

const notes = (labels: Array<BadgeLabel | string | undefined>, ...texts: string[]) =>
	[
		...labels
			.filter((l) => l !== undefined)
			.map((l) => {
				if (typeof l === "string") return `[${l}]`;
				const n = l.note ? unwrap(plainMarkdown(l.note)) : "";
				return `[${n ? `${l.text}: ${n}` : l.text}]`;
			}),
		...texts,
	]
		.filter(Boolean)
		.join(" ");

interface Linker {
	file: (path: string) => string;
	callees: Map<string, string>;
	canonicalNames: Map<string, string>;
}

const ctorText = (section: PageSection | undefined, link: Linker) => {
	const names = (section?.constructors ?? [])
		.map((id) => link.callees.get(id))
		.filter((n): n is string => n !== undefined);
	return names.length > 0 ? `Constructors: ${names.map(codeSpan).join(", ")}.` : "";
};

function declEntry(
	display: string,
	aliasDisplay: string,
	decl: PageType | PageMember,
	link: Linker,
	extraBadge?: string,
): string {
	const canonical =
		decl.reexport && !decl.reexport.module && decl.reexport.targetId
			? link.canonicalNames.get(decl.reexport.targetId)
			: undefined;
	if (canonical) {
		return entry(
			codeSpan(aliasDisplay),
			link.file(decl.source.file),
			notes(
				[decl.reexport ? reexportLabel(decl.reexport) : undefined],
				`Alias of ${codeSpan(canonical)}.`,
			),
		);
	}
	return entry(
		codeSpan(display),
		link.file(decl.source.file),
		notes(
			[
				...badgeLabels(decl.tags, decl.visibility),
				extraBadge,
				decl.reexport ? reexportLabel(decl.reexport) : undefined,
			],
			summaryText(decl.doc),
		),
	);
}

function moduleEntries(page: PageModel, link: Linker): string[] {
	const [primary, ...nested] = page.sections;
	const entries = [
		entry(
			escBrackets(page.title),
			link.file(page.source.file),
			notes(
				badgeLabels(page.tags),
				summaryText(pageSummaryDoc(page)),
				ctorText(primary, link),
			),
		),
		...page.types.map((ty) =>
			declEntry(formatTypeHead(ty), `${page.title}.${ty.name}`, ty, link),
		),
	];
	const pushMembers = (s: PageSection) => {
		for (const { members } of membersByKind(s)) {
			for (const m of members) {
				entries.push(
					declEntry(
						formatMemberHead(s, m),
						memberAccess(s.container, m.name),
						m,
						link,
						m.kind === "prop" && m.readonly ? READ_ONLY_LABEL : undefined,
					),
				);
			}
		}
	};
	if (primary) pushMembers(primary);
	for (const s of nested) {
		entries.push(
			entry(
				codeSpan(s.container),
				link.file((s.source ?? page.source).file),
				notes(badgeLabels(s.tags), summaryText(s.doc), ctorText(s, link)),
			),
		);
		pushMembers(s);
	}
	return entries;
}

const shellWord = (w: string) => (/^[\w./@-]+$/.test(w) ? w : JSON.stringify(w));

export function renderLocalLlms(
	context: BuildContext,
	guides: GuideItem[],
	result: EmitResult,
	target: string,
): string {
	const { config, root, docsDir } = context;
	const local = (abs: string) => toPosix(relative(dirname(target), abs));
	const callees = new Map<string, string>();
	const canonicalNames = new Map<string, string>();
	for (const page of result.pageModels) {
		for (const ty of page.types)
			if (!ty.reexport) canonicalNames.set(ty.id, `${page.title}.${ty.name}`);
		for (const s of page.sections) {
			if (s.id) canonicalNames.set(s.id, s.container);
			for (const m of s.members) {
				if (m.kind !== "prop") callees.set(m.id, m.signature.callee);
				if (!m.reexport) {
					canonicalNames.set(
						m.id,
						m.kind === "prop" ? memberAccess(s.container, m.name) : m.signature.callee,
					);
				}
			}
		}
	}
	const link: Linker = { file: (p) => local(join(root, p)), callees, canonicalNames };
	const api: Section[] = [];
	const visit = (n: TreeNode) => {
		api.push({
			heading: n.access ?? displayTitle(n.page),
			entries: moduleEntries(n.page, link),
		});
		n.children.forEach(visit);
	};
	result.accessTree.forEach(visit);

	const { summary, guidePages, sections } = collectDocSections({
		docsDir,
		guides,
		changelogPath: join(root, "CHANGELOG.md"),
		ignoreGeneratedHome: true,
		stripSiteLinks: true,
		href: (p) => local(p.file),
		api,
	});
	const covers = [
		guidePages.length > 0 ? "its guides" : undefined,
		api.length > 0 ? "every module, type, and member its Luau source exposes" : undefined,
	].filter((p) => p !== undefined);
	const relDir = toPosix(relative(dirname(target), root));
	const regen = [
		"npx",
		"luaudocs@latest",
		"llms",
		...(relDir !== "" ? [shellWord(relDir)] : []),
		...(relDir !== "" || basename(target) !== LOCAL_LLMS_FILE
			? ["--out", shellWord(basename(target))]
			: []),
	].join(" ");
	const info = [
		`This file indexes the project for coding agents reading a local copy of it, in the llms.txt format${covers.length > 0 ? `: ${covers.join(", then ")}` : ""}. Links are relative to this file.`,
		`Keep it current: after changing the public surface, a doc comment, or a guide, run \`${regen}\` in this directory and commit the result. When nothing listed here changed, the command leaves the file as it is.`,
	];
	return (
		`${GENERATED_COMMENT_MARK}: edits here are lost the next time \`luaudocs llms\` runs. -->\n` +
		llmsIndex(config.title, config.description ?? summary, info, sections)
	);
}

export interface LocalLlmsOptions {
	target: string;
	check?: boolean;
	rendered?: RenderedModel;
}
export type LocalLlmsOutcome =
	| { status: "written" | "unchanged" | "missing" | "stale" }
	| { status: "failed"; errors: number };

export async function runLocalLlms(
	context: BuildContext,
	options: LocalLlmsOptions,
): Promise<LocalLlmsOutcome> {
	const { target } = options;
	const previous = existsSync(target) ? readFileSync(target, "utf8") : undefined;
	if (previous !== undefined && !isGeneratedFile(previous)) {
		throw new Error(
			`${target} was not written by luaudocs, so it is left alone; pass --out to write the index somewhere else`,
		);
	}
	const guides = collectGuides(context.docsDir);
	const { result, counts } = await renderProject(context, options.rendered, {
		skipDependencies: true,
		cacheDir: existsSync(context.docsDir) ? undefined : false,
	});
	if (counts.errors > 0) return { status: "failed", errors: counts.errors };
	const content = renderLocalLlms(context, guides, result, target);
	if (previous?.replace(/\r\n/g, "\n") === content) return { status: "unchanged" };
	if (options.check) return { status: previous === undefined ? "missing" : "stale" };
	writeIfChanged(target, content);
	return { status: "written" };
}
