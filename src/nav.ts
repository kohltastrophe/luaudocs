/**
 * Builds API navigation from the public access graph: sidebar, overview page,
 * breadcrumb trails, and access paths shared with `src/llms.ts`.
 */
import { compareCodePoints } from "./config";
import {
	docSummary,
	escapeHtml,
	escapeMarkdown,
	escapeVueMustaches,
	linkDestination,
	region,
	type TrailSegment,
} from "./markdown";
import {
	apiHref,
	apiPageFile,
	compareTitles,
	displayTitle,
	generatedFrontmatter,
	memberAccess,
	pageSummaryDoc,
	type PageModel,
} from "./pages";

const API_INDEX: TrailSegment = { text: "Overview", link: apiHref("") };

export interface SidebarItem {
	text: string;
	link?: string;
	collapsed?: boolean;
	items?: SidebarItem[];
}

export interface TreeNode {
	page: PageModel;
	children: TreeNode[];
	access?: string;
}

function parentOf(pages: PageModel[]) {
	const byId = new Map(pages.map((p) => [p.moduleId, p]));
	const parent = new Map<string, string | undefined>();
	const access = new Map<string, string>();

	const queue = pages.filter((p) => p.entry);
	for (const p of queue) {
		parent.set(p.moduleId, undefined);
		access.set(p.moduleId, p.title);
	}
	for (let i = 0; i < queue.length; i += 1) {
		const page = queue[i]!;
		for (const edge of page.exports) {
			const child = byId.get(edge.moduleId);
			if (child && !parent.has(edge.moduleId)) {
				parent.set(edge.moduleId, page.moduleId);
				access.set(
					edge.moduleId,
					edge.name.split(".").reduce(memberAccess, access.get(page.moduleId)!),
				);
				queue.push(child);
			}
		}
	}

	const byLocation = new Map<string, PageModel>();
	for (const p of pages) {
		const key = p.instancePath.join("\u0000");
		if (!byLocation.has(key)) byLocation.set(key, p);
	}
	for (const p of pages) {
		if (parent.has(p.moduleId)) continue;
		let found: string | undefined;
		for (let d = p.instancePath.length - 1; d >= 0 && found === undefined; d -= 1) {
			const ancestor = byLocation.get(p.instancePath.slice(0, d).join("\u0000"));
			if (ancestor && ancestor.moduleId !== p.moduleId) found = ancestor.moduleId;
		}
		parent.set(p.moduleId, found);
	}
	return { parent, access };
}

const byNodeTitle = (a: TreeNode, b: TreeNode) =>
	compareTitles(a.page.title, b.page.title) ||
	compareCodePoints(a.page.moduleId, b.page.moduleId);

export function buildAccessTree(pages: PageModel[]): TreeNode[] {
	const { parent, access } = parentOf(pages);
	const nodes = new Map<string, TreeNode>(
		pages.map((page) => [
			page.moduleId,
			{ page, children: [], access: access.get(page.moduleId) },
		]),
	);
	const roots: TreeNode[] = [];
	for (const page of pages) {
		const node = nodes.get(page.moduleId)!;
		const parentNode = nodes.get(parent.get(page.moduleId) ?? "");
		if (parentNode) parentNode.children.push(node);
		else roots.push(node);
	}
	for (const node of nodes.values()) node.children.sort(byNodeTitle);
	return [
		...roots.filter((n) => n.page.entry),
		...roots.filter((n) => !n.page.entry).sort(byNodeTitle),
	];
}

export function apiTrails(tree: TreeNode[]): Map<string, TrailSegment[]> {
	const trails = new Map<string, TrailSegment[]>();
	if (tree.length === 0) return trails;
	trails.set(apiPageFile("index"), []);
	const walk = (node: TreeNode, above: TrailSegment[]) => {
		trails.set(apiPageFile(node.page.slug), above);
		const below = [...above, { text: node.page.title, link: apiHref(node.page.slug) }];
		for (const child of node.children) walk(child, below);
	};
	for (const root of tree) walk(root, [API_INDEX]);
	return trails;
}

function nodeItem(node: TreeNode): SidebarItem {
	return {
		text: displayTitle(node.page),
		link: apiHref(node.page.slug),
		...(node.children.length > 0
			? { collapsed: true, items: node.children.map(nodeItem) }
			: {}),
	};
}

export function apiSidebar(tree: TreeNode[]): SidebarItem[] {
	if (tree.length === 0) return [];
	const sections: SidebarItem[] = [{ ...API_INDEX, items: [] }];
	const loose: TreeNode[] = [];
	for (const root of tree) {
		if (root.page.entry && root.children.length > 0) {
			sections.push({
				text: displayTitle(root.page),
				link: apiHref(root.page.slug),
				items: root.children.map(nodeItem),
			});
		} else {
			loose.push(root);
		}
	}
	if (loose.length > 0) {
		sections.push({ text: "Reference", items: loose.map(nodeItem) });
	}
	return sections;
}

const LARGE_TREE_THRESHOLD = 16;

function subtreeCount(node: TreeNode): number {
	let count = 1;
	for (const child of node.children) count += subtreeCount(child);
	return count;
}

export function renderApiIndex(
	tree: TreeNode[],
	linkify: (markdown: string, page?: PageModel) => string,
	badges?: (page: PageModel) => string,
): string {
	const total = tree.reduce((sum, node) => sum + subtreeCount(node), 0);
	const isLarge = total > LARGE_TREE_THRESHOLD;
	const lines: string[] = [];
	const walk = (node: TreeNode, depth: number, parentAccess: string | undefined) => {
		const rawTitle = displayTitle(node.page);
		const title = escapeVueMustaches(escapeMarkdown(rawTitle));
		const href = linkDestination(apiHref(node.page.slug));
		const showAccess =
			node.access !== undefined &&
			node.access !== rawTitle &&
			(parentAccess === undefined || node.access !== `${parentAccess}.${rawTitle}`);
		const access = showAccess
			? `<code class="luaudocs-tree-access">${escapeVueMustaches(escapeHtml(node.access!))}</code>`
			: "";
		const accessAttrs =
			node.access !== undefined
				? ` data-access="${escapeHtml(node.access)}" title="${escapeHtml(node.access)}"`
				: "";
		const tagHtml = badges?.(node.page) ?? "";
		const headParts = [`[${title}](${href}){.luaudocs-tree-link}`, access, tagHtml].filter(
			Boolean,
		);
		const first = docSummary(pageSummaryDoc(node.page));
		const desc = first
			? `<span class="luaudocs-tree-desc">${linkify(first, node.page)}</span>`
			: "";
		const head = `<span class="luaudocs-tree-head">${headParts.join(" ")}</span>`;
		if (node.children.length > 0) {
			const descendants = subtreeCount(node) - 1;
			const openAttr = !isLarge || depth === 0 ? " open" : "";
			const countLabel = `${descendants} ${descendants === 1 ? "submodule" : "submodules"}`;
			const count = `<span class="luaudocs-tree-count" aria-label="${countLabel}">${descendants}</span>`;
			lines.push(
				"<li>",
				`<details class="luaudocs-tree-branch"${openAttr}>`,
				`<summary class="luaudocs-tree-row"${accessAttrs}>`,
				"",
				`${head}${desc}${count}`,
				"",
				"</summary>",
				"",
				"<ul>",
			);
			for (const child of node.children) walk(child, depth + 1, node.access);
			lines.push("</ul>", "", "</details>", "</li>");
		} else {
			lines.push(
				"<li>",
				"",
				`<span class="luaudocs-tree-row"${accessAttrs}>${head}${desc}</span>`,
				"",
				"</li>",
			);
		}
	};
	if (tree.length > 0) {
		lines.push("<ul>");
		for (const root of tree) walk(root, 0, undefined);
		lines.push("</ul>");
	}
	const navAttrs = `class="luaudocs-tree" aria-label="API modules" data-count="${total}"${isLarge ? " data-large" : ""}`;
	return (
		[
			generatedFrontmatter("API Reference"),
			"<!-- generated by luaudocs -->",
			"# API Reference",
			region("reference"),
			`<nav ${navAttrs}>`,
			...(lines.length > 0 ? [lines.join("\n")] : []),
			"</nav>",
			region("reference", true),
		].join("\n\n") + "\n"
	);
}
