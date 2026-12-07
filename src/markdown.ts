/** Markdown utilities: Vue/generic escaping, Luau bracket scanner, frontmatter, and plain text. */
import { splitFences, stripFrames, REWRITTEN_COMPONENTS } from "../templates/runtime/markup";
import { codeIcons } from "../templates/runtime/icons";
import { ANNOTATION_PATTERN, LANGUAGES } from "../templates/runtime/inline-highlight";
import { rewriteSearchIndexCache, searchIndexCachePlugin } from "../templates/runtime/search-cache";
import { LINKS_TOKEN } from "../templates/runtime/signature-links";
import { escapeHtml, isSafeHref } from "../templates/runtime/markup";

export {
	codeSpan,
	encodeHref,
	escapeHtml,
	escapeMarkdown,
	isSafeHref,
	linkDestination,
	longestBacktickRun,
	REWRITTEN_COMPONENTS,
	splitFences,
	stripFrames,
	type TrailSegment,
} from "../templates/runtime/markup";
export { codeIcons, LANGUAGES, LINKS_TOKEN, rewriteSearchIndexCache, searchIndexCachePlugin };

export const headingSlug = (str: string): string =>
	str
		.normalize("NFKD")
		.replace(/[\u0300-\u036F\u0000-\u001f]/g, "")
		.replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'\u201c\u201d\u2018\u2019<>,.?/]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/^(\d)/, "_$1")
		.toLowerCase();

export function scanLuauLongString(text: string, pos: number): number {
	if (text[pos] !== "[") return -1;
	let i = pos + 1;
	while (text[i] === "=") i += 1;
	if (text[i] !== "[") return -1;
	const close = `]${"=".repeat(i - pos - 1)}]`;
	const end = text.indexOf(close, i + 1);
	return end === -1 ? text.length : end + close.length;
}

export function scanLuauBrackets(
	text: string,
	state: { depth: number; quote?: string },
	onChar?: (ch: string, index: number, depth: number) => boolean | void,
): number {
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]!;
		if (state.quote !== undefined) {
			if (ch === "\\") i += 1;
			else if (ch === state.quote) state.quote = undefined;
			continue;
		}
		if (ch === "[" && (text[i + 1] === "[" || text[i + 1] === "=")) {
			const past = scanLuauLongString(text, i);
			if (past !== -1) {
				i = past - 1;
				continue;
			}
		}
		if (ch === '"' || ch === "'" || ch === "`") state.quote = ch;
		else {
			if (ch === "<") state.depth += 1;
			else if (ch === ">" && text[i - 1] !== "-") state.depth -= 1;
			if (onChar?.(ch, i, state.depth) === true) return i;
		}
	}
	return -1;
}

export const escapeVueMustaches = (text: string): string =>
	text.replace(/(?:\\?\{){2}/g, "<span v-pre>{{</span>");

const KNOWN_TAGS = new Set<string>([...REWRITTEN_COMPONENTS, "Badge"]);
const VOID_TAG = /^<(?:br|wbr|hr|img|input)(?=[\s/>])[^>]*>/i;
const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s@<>]+@[^\s@<>]+)>/y;
const OPEN_HEAD = /<([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/y;
const CLOSE_HEAD = /<\/([A-Za-z][A-Za-z0-9-]*)\s*>/y;

function execAt(re: RegExp, text: string, pos: number): RegExpExecArray | null {
	re.lastIndex = pos;
	return re.exec(text);
}

function findClosingTag(
	map: Map<string, number[]>,
	cursors: Map<string, number>,
	name: string,
	minPos: number,
): number {
	const list = map.get(name);
	if (!list) return -1;
	let c = cursors.get(name) ?? 0;
	while (c < list.length && list[c]! < minPos) c += 1;
	cursors.set(name, c);
	return list[c] ?? -1;
}

function scanTagEnd(text: string, start: number, balanced: boolean): number {
	let depth = 1;
	let quote: string | undefined;
	for (let j = start + 1; j < text.length; j += 1) {
		const c = text[j]!;
		if (c === "\n") return -1;
		if (quote !== undefined) {
			if (balanced && c === "\\") j += 1;
			else if (c === quote) quote = undefined;
		} else if (c === '"' || c === "'") {
			quote = c;
		} else if (balanced && c === "<") {
			depth += 1;
		} else if (c === ">" && (!balanced || text[j - 1] !== "-")) {
			if (!balanced || (depth -= 1) === 0) return j;
		}
	}
	return -1;
}

/** Linear-time escaper for Vue `{{` and prose generic/unclosed `<...>` tags outside code spans. */
export function escapeProseGenerics(segment: string): string {
	if (!segment.includes("<")) return escapeVueMustaches(segment);
	const closes = new Map<string, number[]>();
	const opens = new Map<string, number[]>();
	for (const m of segment.matchAll(/<(\/)?([a-z][a-z0-9-]*)(?=[\s/>])/g)) {
		const map = m[1] ? closes : opens;
		const list = map.get(m[2]!) ?? [];
		list.push(m.index!);
		map.set(m[2]!, list);
	}
	const closeCur = new Map<string, number>();
	const openCur = new Map<string, number>();
	const openDepth = new Map<string, number>();
	let out = "";

	for (let i = 0; i < segment.length; i += 1) {
		const ch = segment[i]!;
		if (ch !== "<") {
			out += ch;
			continue;
		}
		if (segment.startsWith("<!--", i)) {
			const end = segment.indexOf("-->", i + 4);
			if (end === -1) return escapeVueMustaches(out + segment.slice(i));
			out += segment.slice(i, end + 3);
			i = end + 2;
			continue;
		}
		const prev = i > 0 ? segment[i - 1]! : "";
		const attached =
			/[A-Za-z0-9_]/.test(prev) ||
			(prev === "]" && i >= 2 && /[A-Za-z0-9_]/.test(segment[i - 2]!));
		const next = segment[i + 1];
		if (next === undefined || /[\s!?]/.test(next)) {
			out += ch;
			continue;
		}
		if (next === "/") {
			const cm = execAt(CLOSE_HEAD, segment, i);
			const tag = cm?.[1];
			if (cm && tag && (KNOWN_TAGS.has(tag) || (openDepth.get(tag) ?? 0) > 0)) {
				if (!KNOWN_TAGS.has(tag)) openDepth.set(tag, (openDepth.get(tag) ?? 1) - 1);
				out += cm[0];
				i += cm[0].length - 1;
				continue;
			}
			out += "\\<";
			continue;
		}
		const auto = !attached ? execAt(AUTOLINK, segment, i) : null;
		if (auto) {
			out += auto[0];
			i += auto[0].length - 1;
			continue;
		}
		const hm = execAt(OPEN_HEAD, segment, i);
		const tagEnd = hm ? scanTagEnd(segment, i, false) : -1;
		if (hm && tagEnd !== -1) {
			const tag = hm[1]!;
			const rawTag = segment.slice(i, tagEnd + 1);
			if (KNOWN_TAGS.has(tag) || (!attached && VOID_TAG.test(rawTag))) {
				out += rawTag;
				i = tagEnd;
				continue;
			}
			if (/^[a-z]/.test(tag) && !rawTag.endsWith("/>")) {
				const closePos = findClosingTag(closes, closeCur, tag, tagEnd + 1);
				const reopenPos = findClosingTag(opens, openCur, tag, tagEnd + 1);
				if (closePos !== -1 && (reopenPos === -1 || closePos < reopenPos)) {
					openDepth.set(tag, (openDepth.get(tag) ?? 0) + 1);
					out += rawTag;
					i = tagEnd;
					continue;
				}
			}
		}
		const close = scanTagEnd(segment, i, true);
		if (close !== -1) {
			out += segment.slice(i, close + 1).replace(/(?<!\\)<|(?<![\\-])>/g, "\\$&");
			i = close;
		} else {
			out += /[A-Za-z]/.test(next) ? "\\<" : ch;
		}
	}
	return escapeVueMustaches(out);
}

const ATX_HEADING =
	/^ {0,3}(?:> ?)*(?:(?:[*+-]|\d{1,9}[.)])[ \t]+)*#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:> ?)*(?:=+|-+)[ \t]*$/;
const NOT_PARAGRAPH =
	/^ {0,3}(?:> ?)*(?:[*+-]\s|\d{1,9}[.)]\s|\||([-*_])(?:[ \t]*\1){2,}[ \t]*$|\[[^\]\n]+\]:)/;
const TRAILING_ATTRS = /(?<!\\)\{([^{}]+)(?<!\\)\}[ \t]*$/;

export function proseHeadingSlugs(markdown: string | undefined): {
	slugs: string[];
	explicitIds: string[];
} {
	if (!markdown) return { slugs: [], explicitIds: [] };
	const slugs: string[] = [];
	const explicitIds: string[] = [];
	const record = (raw: string) => {
		let explicit: string | undefined;
		const text = raw.replace(TRAILING_ATTRS, (_m, attrs: string) => {
			explicit = [...attrs.matchAll(/(?:^|\s)#(\S+)/g)].pop()?.[1];
			return "";
		});
		if (explicit !== undefined) return void explicitIds.push(explicit);
		const clean = stripLinks(mapOutsideCodeSpans(text, escapeProseGenerics))
			.replace(/!?\[([^[\]]*)\]\[[^[\]]*\]/g, "$1")
			.replace(/`+/g, "")
			.replace(/(?<!\\)<[^>]+>/g, "")
			.replace(/\\([!-/:-@[-`{-~])/g, "$1");
		const s1 = headingSlug(clean);
		if (s1) slugs.push(s1);
		const s2 = headingSlug(clean.replace(/:[a-z0-9_+-]+:/g, ""));
		if (s2 && s2 !== s1) slugs.push(s2);
	};
	for (const part of outsideFences(stripFrames(markdown))) {
		let para: { text: string; q: number } | undefined;
		for (const line of part.split("\n")) {
			const atx = ATX_HEADING.exec(line);
			if (atx) {
				record(atx[1]!);
				para = undefined;
				continue;
			}
			const q = (line.match(/^ {0,3}(?:> ?)+/)?.[0] ?? "").split(">").length - 1;
			const body = line.replace(/^ {0,3}(?:> ?)+/, "");
			if (para && SETEXT_UNDERLINE.test(line)) {
				if (q === para.q) {
					record(para.text);
					para = undefined;
				} else if (line.includes("=")) para.text += body.trim();
				else para = undefined;
			} else if (/^[ \t]*$/.test(body) || NOT_PARAGRAPH.test(line)) {
				para = undefined;
			} else if (para && q === para.q) {
				para.text += body.trim();
			} else {
				para = /^ {0,3}\S/.test(body) ? { text: body.trim(), q } : undefined;
			}
		}
	}
	return { slugs, explicitIds };
}

const mapEven = (parts: string[], fn: (s: string) => string) =>
	parts.map((p, i) => (i % 2 === 0 ? fn(p) : p)).join("");
export const mapOutsideFences = (text: string, fn: (s: string) => string): string =>
	mapEven(splitFences(text), fn);
export const outsideFences = (text: string): string[] =>
	splitFences(text).filter((_, i) => i % 2 === 0);

export const CODE_SPAN = /(?<!`)(`+)(?!`)(?:[^\n]|\n(?![ \t]*(?:\r?\n|$)))*?(?<!`)\1(?!`)/;
const CODE_SPAN_G = new RegExp(CODE_SPAN.source, "g");

export function splitCodeSpans(text: string): string[] {
	if (!text.includes("`")) return [text];
	const parts: string[] = [];
	let last = 0;
	for (const m of text.matchAll(CODE_SPAN_G)) {
		parts.push(text.slice(last, m.index!), m[0]);
		last = m.index! + m[0].length;
	}
	parts.push(text.slice(last));
	return parts;
}

export const mapOutsideCodeSpans = (text: string, fn: (s: string) => string): string =>
	mapEven(splitCodeSpans(text), fn);
export const outsideCodeSpans = (text: string): string[] =>
	splitCodeSpans(text).filter((_, i) => i % 2 === 0);

export type TargetSlot = "link" | "image" | "href" | "src";
const BALANCED_DEST = "(?:[^()\\s]|\\((?:[^()\\s]|\\([^()\\s]*\\))*\\))+";
const MARKDOWN_TARGET = new RegExp(
	`(!\\[[^[\\]\\n]*\\]\\(\\s*|\\]\\(\\s*)(<[^<>\\n]*>|${BALANCED_DEST})`,
	"g",
);
const REFERENCE_TARGET = /^([ \t]{0,3}\[[^\]\n]+\]:[ \t]*)(\S+)/gm;
const ATTRIBUTE_TARGET = /((href|src)\s*=\s*)(["'])([^"'\n]*)\3/gi;
const IMAGE_REFERENCE = /!\[([^[\]\n]*)\](?:\[([^[\]\n]*)\]|(?!\())/g;
const EMPTY_LABELS: ReadonlySet<string> = new Set();
const foldLabel = (l: string) => l.trim().toLowerCase().replace(/\s+/g, " ");

export const imageReferenceLabels = (text: string): Set<string> =>
	new Set([...text.matchAll(IMAGE_REFERENCE)].map(([, alt, label]) => foldLabel(label || alt!)));

export function rewriteTargets(
	segment: string,
	convert: (target: string, slot: TargetSlot) => string,
	imageLabels: ReadonlySet<string> = EMPTY_LABELS,
): string {
	return segment
		.replace(MARKDOWN_TARGET, (_, pre: string, target: string) => {
			const angled = target.startsWith("<") && target.endsWith(">");
			const converted = convert(
				angled ? target.slice(1, -1) : target,
				pre.startsWith("!") ? "image" : "link",
			);
			return pre + (angled ? `<${converted}>` : converted);
		})
		.replace(REFERENCE_TARGET, (_, pre: string, target: string) => {
			const label = foldLabel(pre.slice(pre.indexOf("[") + 1, pre.lastIndexOf("]")));
			return pre + convert(target, imageLabels.has(label) ? "image" : "link");
		})
		.replace(
			ATTRIBUTE_TARGET,
			(_, pre: string, name: string, q: string, target: string) =>
				`${pre}${q}${convert(target, name.toLowerCase() === "src" ? "src" : "href")}${q}`,
		);
}

export const moonwaveStaticTarget = (target: string): string | undefined => {
	const below = target.replace(/^.*\.moonwave\/static\//, "/");
	return below === target ? undefined : below;
};

export const unwrap = (text: string): string => text.replace(/\s*\n\s*/g, " ");

function firstSentence(text: string): string {
	const parts = splitCodeSpans(text);
	let acc = "";
	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i]!;
		if (i % 2 === 1) {
			acc += part;
			continue;
		}
		const match = /^.*?[.!?](?=\s|$)/.exec(part);
		if (match) return acc + match[0];
		acc += part;
	}
	return text;
}

export const stripLinks = (text: string): string =>
	text.replace(/!?\[([^\]]*)\]\((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*\)/g, "$1");

const NOT_PROSE = /^(?:#|>|:::|<|\||={2,}|-{2,}|(?:[*+-]|\d+[.)])\s)/;

export function summarize(text: string): string | undefined {
	for (const segment of outsideFences(stripFrontmatter(text))) {
		for (const block of segment.replace(HTML_COMMENT_INLINE, "").split(/\r?\n[ \t]*\r?\n/)) {
			const trimmed = block.trim();
			if (trimmed !== "" && !NOT_PROSE.test(trimmed)) return firstSentence(unwrap(trimmed));
		}
	}
	return undefined;
}

export const docSummary = (doc: string | undefined): string => (doc ? (summarize(doc) ?? "") : "");

const FRONTMATTER_BLOCK = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?=\r?\n|$)/;
export const frontmatter = (text: string): string => text.match(FRONTMATTER_BLOCK)?.[1] ?? "";
export const frontmatterBlock = (text: string): string | undefined =>
	text.match(FRONTMATTER_BLOCK)?.[0];
export const stripFrontmatter = (text: string): string => {
	const block = frontmatterBlock(text);
	return block === undefined ? text : text.slice(block.length).replace(/^(?:\r?\n)+/, "");
};

const ESC_MAP: Record<string, string> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	"0": "\0",
};

export function frontmatterField(block: string, key: string, indent = ""): string | undefined {
	const raw = block.match(new RegExp(`^${indent}(?:${key}):[ \\t]*(.+)$`, "m"))?.[1]?.trim();
	if (raw === undefined) return undefined;
	const dbl = raw.match(/^"((?:\\.|[^"\\])*)"/);
	if (dbl) {
		try {
			return JSON.parse(dbl[0]) as string;
		} catch {
			return dbl[1]!.replace(
				/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/g,
				(_m, u4?: string, x2?: string, ch?: string) =>
					u4
						? String.fromCharCode(Number.parseInt(u4, 16))
						: x2
							? String.fromCharCode(Number.parseInt(x2, 16))
							: (ESC_MAP[ch!] ?? ch!),
			);
		}
	}
	const sgl = raw.match(/^'((?:''|[^'])*)'/);
	if (sgl) return sgl[1]!.replace(/''/g, "'");
	return raw.replace(/(?:^|\s+)#.*$/, "").trim() || undefined;
}

const SOURCE_LINK_CLASS = "source-link ignore-header";
export const sourceLinkAnchor = (href: string): string =>
	isSafeHref(href)
		? `<a class="${SOURCE_LINK_CLASS}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" aria-label="View source"></a>`
		: "";

const SOURCE_LINK = new RegExp(`<a class="${SOURCE_LINK_CLASS}"[^>]*></a>`);
const wholeLine = (p: RegExp) => new RegExp(`^[ \\t]*${p.source}[ \\t]*\\r?\\n`, "gm");
export const BADGE_LINK_ATTRS = "{.badge-link .ignore-header}";
const SOURCE_LINK_LINE = wholeLine(SOURCE_LINK);
const SOURCE_LINK_INLINE = new RegExp(SOURCE_LINK.source, "g");
const INLINE_ANNOTATION = new RegExp(`${CODE_SPAN.source}${ANNOTATION_PATTERN}`, "g");
const SIGNATURE_OPENER = new RegExp(`^( {0,3}\`{3,}\\S*)[ \\t]+${LINKS_TOKEN}[^\\n]*`);
const HEADING_EXPLICIT_ID = /^( {0,3}#{1,6}[ \t]+.*?)[ \t]+\{#[^}\s]+\}[ \t]*$/gm;
const HTML_COMMENT = /<!--[\s\S]*?-->/;
const HTML_COMMENT_LINE = wholeLine(HTML_COMMENT);
export const HTML_COMMENT_INLINE = new RegExp(HTML_COMMENT.source, "g");
export const region = (name: string | undefined, end = false): string =>
	name === undefined ? "" : `<!-- #${end ? "end" : ""}region ${name} -->`;

function unescapeGenericPairs(text: string): string {
	if (!text.includes("\\<") || !text.includes("\\>")) return text;
	const chars = [...text];
	const stack: number[] = [];
	for (let i = 0; i < chars.length - 1; i += 1) {
		if (chars[i] === "\n") stack.length = 0;
		else if (chars[i] === "\\" && chars[i + 1] === "<") {
			stack.push(i);
			i += 1;
		} else if (chars[i] === "\\" && chars[i + 1] === ">" && stack.length > 0) {
			chars[stack.pop()!] = "";
			chars[i] = "";
			i += 1;
		}
	}
	return chars.join("");
}

export function plainMarkdown(page: string): string {
	return splitFences(stripFrontmatter(page))
		.map((seg, idx) =>
			idx % 2 === 1
				? seg.replace(SIGNATURE_OPENER, "$1")
				: mapOutsideCodeSpans(
						seg
							.replace(HTML_COMMENT_LINE, "")
							.replace(HTML_COMMENT_INLINE, "")
							.replace(SOURCE_LINK_LINE, "")
							.replace(SOURCE_LINK_INLINE, "")
							.replaceAll(BADGE_LINK_ATTRS, "")
							.replace(HEADING_EXPLICIT_ID, "$1")
							.replace(INLINE_ANNOTATION, (m, _t: string, l: string) =>
								m.slice(0, -(l.length + 2)),
							),
						(p) => unescapeGenericPairs(p.replace(/<span v-pre>\{\{<\/span>/g, "{{")),
					).replace(/[ \t]+$/gm, ""),
		)
		.join("")
		.trim();
}
