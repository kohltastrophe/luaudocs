/**
 * Emitted and authored markdown through the REAL VitePress renderer, with the
 * runtime plugins installed the way the baked config.mts installs them, then
 * compiled as the Vue template VitePress turns every page into. What only
 * that pipeline shows: Vue reads `{{ }}` in rendered HTML as interpolation,
 * and only VitePress's own link rule applies the site base.
 */
import MarkdownIt from "markdown-it";
import { createHighlighter } from "shiki";
import { createMarkdownRenderer } from "vitepress";
import { createSSRApp, defineComponent, h, inject, ref } from "vue";
import { compileTemplate } from "vue/compiler-sfc";
import { renderToString } from "vue/server-renderer";
import { beforeAll, describe, expect, it } from "vitest";
import { emitDocsFromJson } from "../src/render";
import { stripFrontmatter } from "../src/markdown";
import { codeIcons } from "../templates/runtime/icons";
import { inlineHighlightPlugin } from "../templates/runtime/inline-highlight";
import {
	createLuauDocsLayout,
	createScrollSync,
	createTreeControls,
	runAppearanceTransition,
	scrollActiveIntoView,
	type AppearanceClickEvent,
	type MutationObserverLike,
	type ScrollContainerLike,
	type ScrollItemLike,
	type TreeElementLike,
	type TreeEventLike,
} from "../templates/runtime/layout";
import { installMarkupRule } from "../templates/runtime/markup";
import { rewriteSearchIndexCache, searchIndexCachePlugin } from "../templates/runtime/search-cache";
import { parseLinks, relayLinks } from "../templates/runtime/signature-links";
import { whitespacePlugin } from "../templates/runtime/whitespace";
import { makeTempDirFactory, modelJson, testConfig, testFn, testMod } from "./helpers";

const tempDir = makeTempDirFactory("luaudocs-vue-");

/** A page's HTML, and the internal links VitePress recorded for its dead-link check. */
let render: (content: string) => Promise<{ html: string; links: string[] }>;

// The renderer a generated site builds, its markdown config reproduced, under
// the base a project-pages deploy has. One per file: VitePress keeps a single
// renderer per process and hands it back on every later call.
beforeAll(async () => {
	const md = await createMarkdownRenderer(tempDir(), {}, "/repo/");
	installMarkupRule(md, {});
	// no highlighter: the fallback path is the one every unannotated span takes
	inlineHighlightPlugin(md, () => undefined);
	whitespacePlugin(md);
	relayLinks(md);
	render = async (content) => {
		const env: { links?: string[] } & Record<string, unknown> = {
			path: "/api/Mini.md",
			relativePath: "api/Mini.md",
			cleanUrls: true,
		};
		// async, so fences are highlighted (and given their v-pre) as in a build
		const html = await md.renderAsync(stripFrontmatter(content), env);
		return { html, links: env.links ?? [] };
	};
});

/** Vue's verdict on a page's HTML: its compile errors, and what it renders. */
function compile(html: string): { errors: string[]; code: string } {
	const result = compileTemplate({
		source: `<div>${html}</div>`,
		filename: "Mini.md",
		id: "mini",
	});
	return { errors: result.errors.map(String), code: result.code };
}

const miniJson = (extra: Record<string, unknown>) =>
	modelJson([testMod("src/init.luau", "Mini", extra)]);

describe("inline code under Vue", () => {
	// a Luau table type spells `{{` routinely; in a return list or an Errors
	// cell it is inline code, which VitePress leaves to Vue's interpolation
	it("compiles a page whose inline code spells `{{`", async () => {
		const page = emitDocsFromJson(
			miniJson({
				doc: "Authored too: `{{ bar }}`.",
				members: [
					testFn("src/init.luau#fn.Mini.get", "get", "Mini.get", ["(): {{string}}"], {
						errors: [{ type: "{{[string]: number}}", doc: "bad" }],
						signature: {
							callee: "Mini.get",
							segs: ["(): {{string}}"],
							params: [],
							returns: [{ type: ["{{string}}"], doc: "the thing" }],
						},
					}),
				],
			}),
			testConfig(),
		).pages.get("Mini.md")!;
		const { html } = await render(page);
		expect(html).toContain('<code v-pre="">{{string}}</code>');
		const { errors, code } = compile(html);
		expect(errors).toEqual([]);
		// rendered as text, not compiled into an expression
		expect(code).toContain("{{string}}");
		expect(code).toContain("{{[string]: number}}");
		expect(code).toContain("{{ bar }}");
	});

	it("leaves authored interpolation in prose to Vue", async () => {
		expect((await render("Count: {{ 1 + 1 }}")).html).not.toContain("v-pre");
	});
});

// a project-pages deploy serves the site under `/<repo>/`; a link that skips
// the base 404s there, and a raw href also escapes the dead-link check
describe("links under a site base", () => {
	it("bases a re-export badge link, keeping it out of the slug and the outline", async () => {
		const emitted = emitDocsFromJson(
			modelJson([
				testMod("src/init.luau", "Mini", {
					reexports: [
						{
							id: "src/init.luau#reexport.Util",
							name: "Util",
							targetModule: "src/util.luau",
						},
					],
				}),
				testMod("src/util.luau", "Util", {
					instancePath: ["Mini", "Util"],
					doc: "Helpers.",
				}),
			]),
			testConfig(),
		);
		const { html, links } = await render(emitted.pages.get("Mini.md")!);
		expect(html).toContain(
			'<h3 id="util" tabindex="-1"><code v-pre="">Util</code> ' +
				'<a href="/repo/api/Util" class="badge-link ignore-header">' +
				'<Badge type="info" text="Module" /></a>',
		);
		expect(emitted.pageModels[0]!.anchors["src/init.luau#reexport.Util"]).toBe("util");
		expect(links).toContain("/api/Util");
	});

	it("bases a frame's caption link and framed badge links", async () => {
		const { html, links } = await render(
			'<Frame label="Generated reference" link="/api/Mini#util">\n\n' +
				'### `Util` [<Badge type="info" text="Module" />](/api/Util){.badge-link .ignore-header}\n\n' +
				"Body.\n\n</Frame>\n",
		);
		expect(html).toContain('<a href="/repo/api/Mini#util">Generated reference');
		expect(html).toContain(
			'<h3><code v-pre="">Util</code> <a href="/repo/api/Util" class="badge-link ignore-header">',
		);
		expect(links).toEqual(expect.arrayContaining(["/api/Mini#util", "/api/Util"]));
	});

	it("renders and compiles API reference tree rows with collapsible branches, smart access chips, badges, and inline summary links", async () => {
		const emitted = emitDocsFromJson(
			modelJson([
				testMod("src/init.luau", "Mini", {
					doc: "Root entry.",
					reexports: [
						{
							id: "src/init.luau#reexport.Util",
							name: "Util",
							targetModule: "src/util.luau",
						},
						{
							id: "src/init.luau#reexport.Renamed",
							name: "Renamed",
							targetModule: "src/extra.luau",
						},
					],
				}),
				testMod("src/util.luau", "Util", {
					instancePath: ["Mini", "Util"],
					doc: "Helpers for [Mini].",
					classes: [
						{
							id: "src/util.luau#class.Util",
							name: "Util",
							tags: { custom: [], realm: ["server"] },
							constructors: [],
							members: [],
							source: { file: "src/util.luau", line: 1 },
						},
					],
				}),
				testMod("src/extra.luau", "Extra", {
					instancePath: ["Mini", "Extra"],
					doc: "Aliased helper.",
				}),
			]),
			testConfig(),
		);
		const { html, links } = await render(emitted.apiIndex!);
		expect(html).toContain('<details class="luaudocs-tree-branch" open>');
		expect(html).toContain(
			'<span class="luaudocs-tree-count" aria-label="2 submodules">2</span>',
		);
		expect(html).toContain('<a href="/repo/api/Util" class="luaudocs-tree-link">Util</a>');
		expect(html).toContain('data-access="Mini.Util"');
		expect(html).not.toContain('<code class="luaudocs-tree-access">Mini.Util</code>');
		expect(html).toContain('<code class="luaudocs-tree-access">Mini.Renamed</code>');
		expect(html).toContain('<Badge type="info" text="Server" class="luaudocs-server" />');
		expect(html).toContain('<a href="/repo/api/Mini">');
		expect(compile(html).errors).toEqual([]);
		expect(links).toEqual(expect.arrayContaining(["/api/Mini", "/api/Util", "/api/Extra"]));
	});

	it("rewrites dev search-index version stamps and exposes custom code icons", () => {
		const plugin = searchIndexCachePlugin();
		expect(plugin.name).toBe("luaudocs:search-index-cache");
		expect(
			rewriteSearchIndexCache('import "/@localSearchIndexroot?v=1";', "@localSearchIndex"),
		).toBe('import "/@localSearchIndexroot?rev=1";');
		expect(
			rewriteSearchIndexCache('import "/@localSearchIndexroot?v=2";', "/@localSearchIndex"),
		).toBe('import "/@localSearchIndexroot?rev=2";');
		expect(
			rewriteSearchIndexCache('import "/@localSearchIndexroot?v=1";', "/other/module.ts"),
		).toBeUndefined();
		expect(codeIcons[".luau"]).toBe("vscode-icons:file-type-luau");
		expect(codeIcons[".lua"]).toBe("vscode-icons:file-type-lua");
		expect(codeIcons.github.light).toContain("<svg");
		expect(codeIcons.github.dark).toContain("<svg");
	});
});

describe("inlineHighlightPlugin with Shiki", () => {
	let md: MarkdownIt;
	let brokenMd: MarkdownIt;

	beforeAll(async () => {
		const hl = await createHighlighter({
			themes: ["github-light", "github-dark"],
			langs: ["luau"],
		});
		md = new MarkdownIt();
		// Exercise the default `code_inline` fallback when no prior rule is set.
		delete md.renderer.rules.code_inline;
		md.core.ruler.after("inline", "test_seed_attrs", (state) => {
			for (const block of state.tokens) {
				for (const tok of block.children ?? []) {
					if (tok.type === "code_inline" && tok.content.includes("styled")) {
						tok.attrPush(["class", "vp-code"]);
						tok.attrPush(["data-id", "span-1"]);
					}
				}
			}
			return true;
		});
		inlineHighlightPlugin(md, () => hl);

		brokenMd = new MarkdownIt();
		inlineHighlightPlugin(brokenMd, () => ({
			...hl,
			getLoadedLanguages: () => ["luau"],
			codeToHtml: () => {
				throw new Error("boom");
			},
		}));
	});

	it("highlights {luau} spans, falls back on unloaded {lua} or unannotated spans, and preserves token attrs", async () => {
		const luauHtml = md.render("Call `local x = 1`{luau} now.");
		expect(luauHtml).toContain('<code class="shiki-inline" v-pre>');
		expect(luauHtml).toContain("--shiki-light:");
		expect(luauHtml).toContain(" now.");
		expect(luauHtml).not.toContain("{luau}");

		// `lua` is in `LANGUAGES`, so `{lua}` is consumed, but `hl` only loaded `luau` -> clean fallback.
		const unloadedHtml = md.render("Legacy `local y = 2`{lua} here.");
		expect(unloadedHtml).toContain('<code v-pre="">local y = 2</code> here.');

		// Unannotated and non-Luau `{...}` suffixes fall back without consuming `{.cls}` / `{py}`.
		const fallbackHtml = md.render("Plain `a < b` and `z`{.cls}.");
		expect(fallbackHtml).toContain('<code v-pre="">a &lt; b</code>');
		expect(fallbackHtml).toContain('<code v-pre="">z</code>{.cls}.');

		// Existing attributes on the token are merged with `shiki-inline` and `v-pre`.
		const styledHtml = md.render("Keep `local styled = true`{luau} attrs.");
		expect(styledHtml).toContain('<code v-pre class="vp-code shiki-inline" data-id="span-1">');

		// Highlighter runtime failure falls back gracefully to escaped inline code.
		expect(brokenMd.render("Safe `local x = 1`{luau}.")).toContain(
			'<code v-pre="">local x = 1</code>.',
		);

		// Empty class attribute, non-empty v-pre value, and out-of-range fallback index.
		const edgeMd = new MarkdownIt();
		delete edgeMd.renderer.rules.code_inline;
		edgeMd.core.ruler.after("inline", "test_edge_attrs", (state) => {
			for (const block of state.tokens) {
				for (const tok of block.children ?? []) {
					if (tok.type === "code_inline") {
						tok.attrSet("class", "");
						tok.attrSet("v-pre", "1");
					}
				}
			}
		});
		const hl = await createHighlighter({
			themes: ["github-light", "github-dark"],
			langs: ["luau"],
		});
		inlineHighlightPlugin(edgeMd, () => hl);
		expect(edgeMd.render("`local a = 1`{luau}")).toContain('class="shiki-inline"');
		expect(edgeMd.render("`local a = 1`{luau}")).toContain('v-pre="1"');
		expect(edgeMd.renderer.rules.code_inline!([], 0, edgeMd.options, {}, edgeMd.renderer)).toBe(
			"",
		);
	});

	it("ignores non-array payloads and propagates non-SyntaxError failures in parseLinks", () => {
		expect(parseLinks("luaudocs-links={}")).toBeUndefined();
		expect(parseLinks("luaudocs-links=not-json")).toBeUndefined();
		const origParse = JSON.parse;
		JSON.parse = () => {
			throw new TypeError("boom");
		};
		try {
			expect(() => parseLinks("luaudocs-links=[]")).toThrow(TypeError);
		} finally {
			JSON.parse = origParse;
		}
	});
});

describe("runAppearanceTransition", () => {
	it("toggles immediately when View Transitions are unavailable or reduced motion is enabled", async () => {
		let dark = false;
		await runAppearanceTransition(
			() => {
				dark = !dark;
			},
			undefined,
			{},
		);
		expect(dark).toBe(true);

		let startCalls = 0;
		await runAppearanceTransition(
			() => {
				dark = !dark;
			},
			{ clientX: 120, clientY: 24 },
			{
				document: {
					startViewTransition: (cb) => {
						startCalls += 1;
						return { ready: Promise.resolve(cb()) };
					},
				},
				window: {
					innerWidth: 1280,
					innerHeight: 800,
					matchMedia: () => ({ matches: true }),
				},
			},
		);
		expect(dark).toBe(false);
		expect(startCalls).toBe(0);
	});

	it("animates a circular reveal from pointer coordinates and falls back on keyboard activation", async () => {
		const calls: Array<{ keyframes: Record<string, string[]>; pseudoElement: string }> = [];
		const makeHost = () => ({
			document: {
				startViewTransition: (cb: () => void | Promise<void>) => ({
					ready: Promise.resolve(cb()),
				}),
				documentElement: {
					animate: (
						keyframes: Record<string, string[]>,
						options: { pseudoElement: string },
					) => {
						calls.push({ keyframes, pseudoElement: options.pseudoElement });
					},
				},
			},
			window: {
				innerWidth: 1000,
				innerHeight: 800,
				matchMedia: () => ({ matches: false }),
			},
		});

		let toggles = 0;
		await runAppearanceTransition(
			() => {
				toggles += 1;
			},
			{ clientX: 200, clientY: 100 },
			makeHost(),
		);
		await runAppearanceTransition(
			() => {
				toggles += 1;
			},
			{ clientX: 0, clientY: 0 },
			makeHost(),
		);

		expect(toggles).toBe(2);
		expect(calls).toHaveLength(2);
		expect(calls[0]!.pseudoElement).toBe("::view-transition-new(root)");
		expect(calls[0]!.keyframes.clipPath?.[0]).toBe("circle(0px at 200px 100px)");
		expect(calls[1]!.keyframes.clipPath?.[0]).toBe("circle(0px at 952px 32px)");
	});

	it("ignores AbortError when a View Transition is superseded", async () => {
		let dark = false;
		const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
		await expect(
			runAppearanceTransition(
				() => {
					dark = !dark;
				},
				{ clientX: 10, clientY: 10 },
				{
					document: {
						startViewTransition: (cb) => {
							void cb();
							return { ready: Promise.reject(abortError) };
						},
					},
					window: {
						innerWidth: 800,
						innerHeight: 600,
						matchMedia: () => ({ matches: false }),
					},
				},
			),
		).resolves.toBeUndefined();
		expect(dark).toBe(true);
	});

	it("ignores InvalidStateError and rethrows unexpected transition errors", async () => {
		const invalidState = Object.assign(new Error("invalid"), { name: "InvalidStateError" });
		const hostFor = (err: unknown) => ({
			document: {
				startViewTransition: (cb: () => void | Promise<void>) => {
					void cb();
					return { ready: Promise.reject(err) };
				},
			},
			window: {
				innerWidth: 800,
				innerHeight: 600,
				matchMedia: () => ({ matches: false }),
			},
		});
		await expect(
			runAppearanceTransition(() => {}, { clientX: 10, clientY: 10 }, hostFor(invalidState)),
		).resolves.toBeUndefined();
		await expect(
			runAppearanceTransition(
				() => {},
				{ clientX: 10, clientY: 10 },
				hostFor(new Error("unexpected")),
			),
		).rejects.toThrow("unexpected");
		await expect(
			runAppearanceTransition(
				() => {},
				{ clientX: 10, clientY: 10 },
				hostFor("string-error"),
			),
		).rejects.toBe("string-error");
	});

	it("provides toggle-appearance via createLuauDocsLayout and falls back to defaultHost", async () => {
		const isDark = ref(false);
		let capturedToggle: ((e?: AppearanceClickEvent) => Promise<void>) | undefined;
		const BaseLayout = defineComponent({
			setup(_props, { slots }) {
				capturedToggle =
					inject<(e?: AppearanceClickEvent) => Promise<void>>("toggle-appearance");
				return () => h("div", { class: "base" }, slots.default?.());
			},
		});
		const Layout = createLuauDocsLayout(BaseLayout, () => ({ isDark }));
		const html = await renderToString(
			createSSRApp({
				render: () => h(Layout, null, { default: () => h("span", "slot-body") }),
			}),
		);
		expect(html).toContain('<div class="base"><span>slot-body</span></div>');
		expect(capturedToggle).toBeTypeOf("function");
		await capturedToggle!({ clientX: 10, clientY: 10 });
		expect(isDark.value).toBe(true);
	});
});

describe("createScrollSync", () => {
	it("is a safe no-op in SSR / non-DOM hosts", () => {
		const handle = createScrollSync({});
		expect(() => handle.sync()).not.toThrow();
		expect(() => handle.dispose()).not.toThrow();
		expect(scrollActiveIntoView(null, ".outline-link.active")).toBeNull();
	});

	it("skips hidden or non-overflowing containers and visible active items", () => {
		let calls = 0;
		const item: ScrollItemLike = {
			getBoundingClientRect: () => ({ top: 200, bottom: 230 }),
			scrollIntoView: () => {
				calls += 1;
			},
		};
		const hidden: ScrollContainerLike = {
			clientHeight: 0,
			scrollHeight: 2000,
			querySelector: () => item,
		};
		const short: ScrollContainerLike = {
			clientHeight: 800,
			scrollHeight: 600,
			querySelector: () => item,
		};
		const visible: ScrollContainerLike = {
			clientHeight: 800,
			scrollHeight: 2000,
			getBoundingClientRect: () => ({ top: 0, bottom: 800 }),
			querySelector: () => item,
		};
		expect(scrollActiveIntoView(hidden, ".outline-link.active")).toBeNull();
		expect(scrollActiveIntoView(short, ".outline-link.active")).toBeNull();
		expect(
			scrollActiveIntoView(visible, ".outline-link.active", null, { top: 72, bottom: 36 }),
		).toBe(item);
		expect(calls).toBe(0);
	});

	it("scrolls offscreen outline & sidebar links into view, reacts to mutations, and disposes cleanly", () => {
		const scrolled: Array<{ id: string; block?: string }> = [];
		const makeItem = (id: string, top: number, bottom: number): ScrollItemLike => ({
			getBoundingClientRect: () => ({ top, bottom }),
			scrollIntoView: (opts) => {
				scrolled.push({ id, block: opts?.block });
			},
		});

		let activeOutline: ScrollItemLike | null = makeItem("outline-1", 920, 950);
		const activeSidebar: ScrollItemLike = makeItem("sidebar-item", 1200, 1236);
		const outlineEl: ScrollContainerLike = {
			clientHeight: 800,
			scrollHeight: 4000,
			getBoundingClientRect: () => ({ top: 0, bottom: 800 }),
			querySelector: (sel) => (sel === ".outline-link.active" ? activeOutline : null),
		};
		const sidebarEl: ScrollContainerLike = {
			clientHeight: 800,
			scrollHeight: 1800,
			getBoundingClientRect: () => ({ top: 0, bottom: 800 }),
			querySelector: (sel) =>
				sel === ".VPSidebarItem.is-active > .item > .link" ? activeSidebar : null,
		};
		const outlineRoot: ScrollContainerLike = {
			clientHeight: 800,
			scrollHeight: 4000,
			querySelector: () => null,
		};

		let mutationCb: (() => void) | undefined;
		let disconnects = 0;
		let observedTarget: unknown;
		class FakeObserver implements MutationObserverLike {
			constructor(cb: () => void) {
				mutationCb = cb;
			}
			observe(target: unknown) {
				observedTarget = target;
			}
			disconnect() {
				disconnects += 1;
			}
		}

		const handle = createScrollSync({
			document: {
				querySelector: (sel) => {
					if (sel === ".aside-container") return outlineEl;
					if (sel === ".VPSidebar") return sidebarEl;
					if (sel === ".VPDocAsideOutline") return outlineRoot;
					return null;
				},
			},
			MutationObserver: FakeObserver,
		});

		handle.sync();
		expect(observedTarget).toBe(outlineRoot);
		expect(scrolled).toEqual([
			{ id: "outline-1", block: "nearest" },
			{ id: "sidebar-item", block: "nearest" },
		]);

		// Repeated mutation without changing the active link is a no-op
		mutationCb!();
		expect(scrolled).toHaveLength(2);

		// Active link hidden behind top navbar triggers scrollIntoView
		activeOutline = makeItem("outline-2", 20, 48);
		mutationCb!();
		expect(scrolled).toEqual([
			{ id: "outline-1", block: "nearest" },
			{ id: "sidebar-item", block: "nearest" },
			{ id: "outline-2", block: "nearest" },
		]);

		// Clean disposal disconnects the observer
		handle.dispose();
		expect(disconnects).toBe(1);
	});
});

class FakeTreeEl implements TreeElementLike {
	tagName: string;
	className = "";
	textContent: string | null = "";
	hidden = false;
	open = false;
	value = "";
	type = "";
	placeholder = "";
	children: FakeTreeEl[] = [];
	parent: FakeTreeEl | null = null;
	attrs = new Map<string, string>();
	listeners = new Map<string, Set<(e: TreeEventLike) => void>>();
	focused = false;

	constructor(tag: string) {
		this.tagName = tag.toUpperCase();
	}
	get firstChild(): FakeTreeEl | null {
		return this.children[0] ?? null;
	}
	hasAttribute(name: string) {
		return this.attrs.has(name);
	}
	getAttribute(name: string) {
		return this.attrs.get(name) ?? null;
	}
	setAttribute(name: string, value: string) {
		this.attrs.set(name, value);
	}
	appendChild(child: TreeElementLike) {
		const el = child as FakeTreeEl;
		el.parent = this;
		this.children.push(el);
		return el;
	}
	insertBefore(node: TreeElementLike, ref: TreeElementLike | null) {
		const el = node as FakeTreeEl;
		el.parent = this;
		const idx = ref ? this.children.indexOf(ref as FakeTreeEl) : -1;
		if (idx === -1) this.children.push(el);
		else this.children.splice(idx, 0, el);
		return el;
	}
	remove() {
		if (!this.parent) return;
		const idx = this.parent.children.indexOf(this);
		if (idx !== -1) this.parent.children.splice(idx, 1);
		this.parent = null;
	}
	focus() {
		this.focused = true;
	}
	addEventListener(type: string, listener: (e: TreeEventLike) => void) {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(listener);
	}
	removeEventListener(type: string, listener: (e: TreeEventLike) => void) {
		this.listeners.get(type)?.delete(listener);
	}
	dispatch(type: string, event: TreeEventLike = {}) {
		for (const fn of this.listeners.get(type) ?? []) fn(event);
	}
	private matches(sel: string): boolean {
		if (sel === "ul") return this.tagName === "UL";
		if (sel.startsWith(".")) return this.className.split(/\s+/).includes(sel.slice(1));
		if (sel.includes(".")) {
			const [tag, cls] = sel.split(".");
			return (
				this.tagName === tag!.toUpperCase() && this.className.split(/\s+/).includes(cls!)
			);
		}
		return this.tagName === sel.toUpperCase();
	}
	querySelectorAll(sel: string): FakeTreeEl[] {
		const out: FakeTreeEl[] = [];
		const visit = (node: FakeTreeEl) => {
			for (const child of node.children) {
				if (child.matches(sel)) out.push(child);
				visit(child);
			}
		};
		visit(this);
		return out;
	}
	querySelector(sel: string): FakeTreeEl | null {
		return this.querySelectorAll(sel)[0] ?? null;
	}
}

describe("createTreeControls", () => {
	it("is a safe no-op in SSR / non-DOM hosts and skips small trees", () => {
		expect(() => {
			const noop = createTreeControls({});
			noop.sync();
			noop.dispose();
		}).not.toThrow();

		const small = new FakeTreeEl("nav");
		small.className = "luaudocs-tree";
		small.setAttribute("data-count", "4");
		const ul = small.appendChild(new FakeTreeEl("ul")) as FakeTreeEl;
		const li = ul.appendChild(new FakeTreeEl("li")) as FakeTreeEl;
		const row = li.appendChild(new FakeTreeEl("span")) as FakeTreeEl;
		row.className = "luaudocs-tree-row";
		row.textContent = "Small";

		const controls = createTreeControls({
			document: {
				querySelectorAll: (sel) => (sel === ".luaudocs-tree" ? [small] : []),
				createElement: (tag) => new FakeTreeEl(tag),
			},
		});
		controls.sync();
		expect(small.querySelector(".luaudocs-tree-toolbar")).toBeNull();
		controls.dispose();
	});

	it("mounts toolbar on large trees, filters ancestors, toggles branches, restores state, and disposes cleanly", () => {
		const makeLeaf = (title: string, access: string, desc: string) => {
			const li = new FakeTreeEl("li");
			const row = new FakeTreeEl("span");
			row.className = "luaudocs-tree-row";
			row.setAttribute("data-access", access);
			row.textContent = `${title} ${desc}`;
			li.appendChild(row);
			return li;
		};
		const makeBranch = (
			title: string,
			access: string,
			open: boolean,
			children: FakeTreeEl[],
		) => {
			const li = new FakeTreeEl("li");
			const details = new FakeTreeEl("details");
			details.className = "luaudocs-tree-branch";
			details.open = open;
			const summary = new FakeTreeEl("summary");
			summary.className = "luaudocs-tree-row";
			summary.setAttribute("data-access", access);
			summary.textContent = title;
			const subUl = new FakeTreeEl("ul");
			for (const child of children) subUl.appendChild(child);
			details.appendChild(summary);
			details.appendChild(subUl);
			li.appendChild(details);
			return { li, details };
		};

		const clackLi = makeLeaf("Clack", "K.Client.UI.Clack", "Text input widget");
		const authLi = makeLeaf("Auth", "K.Auth", "Permissions and ranks");
		const uiBranch = makeBranch("UI", "K.Client.UI", false, [clackLi]);
		const clientBranch = makeBranch("Client", "K.Client", false, [uiBranch.li]);
		const rootBranch = makeBranch("K", "K", true, [clientBranch.li, authLi]);

		const tree = new FakeTreeEl("nav");
		tree.className = "luaudocs-tree";
		tree.setAttribute("data-count", "41");
		tree.setAttribute("data-large", "");
		const rootUl = tree.appendChild(new FakeTreeEl("ul")) as FakeTreeEl;
		rootUl.appendChild(rootBranch.li);

		const controls = createTreeControls({
			document: {
				querySelectorAll: (sel) => (sel === ".luaudocs-tree" ? [tree] : []),
				createElement: (tag) => new FakeTreeEl(tag),
			},
		});

		// Mount is idempotent
		controls.sync();
		controls.sync();
		expect(tree.querySelectorAll(".luaudocs-tree-toolbar")).toHaveLength(1);

		const input = tree.querySelector(".luaudocs-tree-filter")!;
		const clearBtn = tree.querySelector(".luaudocs-tree-clear")!;
		const toggleBtn = tree.querySelector(".luaudocs-tree-toggle")!;
		const emptyEl = tree.querySelector(".luaudocs-tree-empty")!;

		expect(input.placeholder).toBe("Filter 41 modules\u2026");
		expect(clearBtn.hidden).toBe(true);
		expect(toggleBtn.textContent).toBe("Expand all");

		// Filtering matches deep leaf, auto-expands ancestors, hides non-matches
		input.value = "clack";
		input.dispatch("input");
		expect(clackLi.hidden).toBe(false);
		expect(authLi.hidden).toBe(true);
		expect(rootBranch.details.open).toBe(true);
		expect(clientBranch.details.open).toBe(true);
		expect(uiBranch.details.open).toBe(true);
		expect(clearBtn.hidden).toBe(false);
		expect(emptyEl.hidden).toBe(true);
		expect(toggleBtn.textContent).toBe("Collapse all");

		// Unmatched query shows empty state and hides toggle button
		input.value = "does-not-exist";
		input.dispatch("input");
		expect(rootBranch.li.hidden).toBe(true);
		expect(emptyEl.hidden).toBe(false);
		expect(emptyEl.textContent).toBe('No modules match "does-not-exist".');
		expect(toggleBtn.hidden).toBe(true);

		// Clearing via Escape restores pre-filter open/closed state
		input.dispatch("keydown", { key: "Escape" });
		expect(input.value).toBe("");
		expect(authLi.hidden).toBe(false);
		expect(rootBranch.details.open).toBe(true);
		expect(clientBranch.details.open).toBe(false);
		expect(uiBranch.details.open).toBe(false);
		expect(clearBtn.hidden).toBe(true);
		expect(emptyEl.hidden).toBe(true);
		expect(toggleBtn.textContent).toBe("Expand all");

		// Expand all / Collapse all + manual toggle sync
		toggleBtn.dispatch("click");
		expect(clientBranch.details.open).toBe(true);
		expect(uiBranch.details.open).toBe(true);
		expect(toggleBtn.textContent).toBe("Collapse all");
		uiBranch.details.open = false;
		tree.dispatch("toggle");
		expect(toggleBtn.textContent).toBe("Expand all");

		// Clear button click clears & focuses input
		input.value = "auth";
		input.dispatch("input");
		expect(authLi.hidden).toBe(false);
		expect(clientBranch.li.hidden).toBe(true);
		clearBtn.dispatch("click");
		expect(input.value).toBe("");
		expect(input.focused).toBe(true);
		expect(clientBranch.li.hidden).toBe(false);

		// Dispose removes injected toolbar and empty-state elements
		controls.dispose();
		expect(tree.querySelector(".luaudocs-tree-toolbar")).toBeNull();
		expect(tree.querySelector(".luaudocs-tree-empty")).toBeNull();
	});
});
