// @vitest-environment happy-dom
/**
 * Real-DOM Vue lifecycle tests for `createLuauDocsLayout` (`onMounted`,
 * `watch(page.relativePath)`, `onBeforeUnmount`, `provide("toggle-appearance")`)
 * and `view-transition.ts` (`runAppearanceTransition`, `readStickyTopBottom`).
 */
import { createApp, defineComponent, h, inject, nextTick, ref } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import { createLuauDocsLayout, runAppearanceTransition } from "../../templates/runtime/layout";
import {
	readStickyTopBottom,
	setViewTransitionAttrs,
	type AppearanceClickEvent,
} from "../../templates/runtime/view-transition";

afterEach(() => {
	document.body.innerHTML = "";
	document.documentElement.removeAttribute("data-vt");
	document.documentElement.removeAttribute("data-vt-layout");
	document.documentElement.removeAttribute("data-vt-sidebar");
});

describe("createLuauDocsLayout (mounted Vue lifecycle)", () => {
	it("mounts, syncs tree/scroll controls on mount and route change, toggles appearance, and disposes on unmount", async () => {
		const host = document.createElement("div");
		document.body.appendChild(host);

		// Mount a large tree into the real DOM so syncAll() visibly enhances it on mount
		const tree = document.createElement("nav");
		tree.className = "luaudocs-tree";
		tree.setAttribute("data-large", "");
		tree.setAttribute("data-count", "30");
		tree.innerHTML =
			'<ul><li><details><summary><a class="luaudocs-tree-row">Root</a></summary><ul><li><a class="luaudocs-tree-row">Leaf</a></li></ul></details></li></ul>';
		document.body.appendChild(tree);

		const isDark = ref(false);
		const page = ref({ relativePath: "guide/getting-started.md" });
		let capturedToggle: ((e?: AppearanceClickEvent) => Promise<void>) | undefined;

		const BaseLayout = defineComponent({
			setup(_props, { slots }) {
				capturedToggle =
					inject<(e?: AppearanceClickEvent) => Promise<void>>("toggle-appearance");
				return () => h("div", { class: "base" }, slots.default?.());
			},
		});

		const Layout = createLuauDocsLayout(BaseLayout, () => ({ isDark, page }));
		const app = createApp({
			render: () => h(Layout, null, { default: () => h("span", "slot-body") }),
		});
		app.mount(host);

		expect(host.innerHTML).toContain('<div class="base"><span>slot-body</span></div>');
		expect(tree.querySelector(".luaudocs-tree-toolbar")).not.toBeNull();
		expect(capturedToggle).toBeTypeOf("function");

		// Calling toggle-appearance works with real happy-dom defaultHost (no startViewTransition)
		await capturedToggle!({ clientX: 10, clientY: 10 });
		expect(isDark.value).toBe(true);

		// Changing page.relativePath triggers watch() -> nextTick(syncAll) and enhances newly mounted trees
		const tree2 = document.createElement("nav");
		tree2.className = "luaudocs-tree";
		tree2.setAttribute("data-large", "");
		tree2.setAttribute("data-count", "28");
		tree2.innerHTML =
			'<ul><li><details><summary><a class="luaudocs-tree-row">Api</a></summary><ul><li><a class="luaudocs-tree-row">Item</a></li></ul></details></li></ul>';
		document.body.appendChild(tree2);
		page.value = { relativePath: "api/index.md" };
		await nextTick();
		await nextTick();
		expect(tree2.querySelector(".luaudocs-tree-toolbar")).not.toBeNull();

		// Unmounting triggers onBeforeUnmount -> disposes tree controls & scroll sync
		app.unmount();
		expect(tree.querySelector(".luaudocs-tree-toolbar")).toBeNull();
		expect(tree2.querySelector(".luaudocs-tree-toolbar")).toBeNull();
	});

	it("mounts cleanly when useData omits the optional page ref", () => {
		const host = document.createElement("div");
		document.body.appendChild(host);
		const isDark = ref(false);
		const BaseLayout = defineComponent({
			setup() {
				return () => h("div", "minimal");
			},
		});
		const Layout = createLuauDocsLayout(BaseLayout, () => ({ isDark }));
		const app = createApp({ render: () => h(Layout) });
		app.mount(host);
		expect(host.textContent).toBe("minimal");
		app.unmount();
	});
});

describe("runAppearanceTransition & view-transition helpers", () => {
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

	it("animates a circular reveal from pointer coordinates, reads CSS easing token, and cleans up via finished", async () => {
		const calls: Array<{
			keyframes: Record<string, string[]>;
			options: { duration: number; easing: string; pseudoElement: string };
		}> = [];
		const attrs = new Map<string, string>();
		let resolveFinished!: () => void;
		const finished = new Promise<void>((r) => {
			resolveFinished = r;
		});

		const makeHost = (easingToken: string, withFinished: boolean) => ({
			document: {
				startViewTransition: (cb: () => void | Promise<void>) => ({
					ready: Promise.resolve(cb()),
					...(withFinished ? { finished } : {}),
				}),
				documentElement: {
					setAttribute: (k: string, v: string) => attrs.set(k, v),
					removeAttribute: (k: string) => attrs.delete(k),
					animate: (
						keyframes: Record<string, string[]>,
						options: { duration: number; easing: string; pseudoElement: string },
					) => {
						calls.push({ keyframes, options });
					},
				},
			},
			window: {
				innerWidth: 1000,
				innerHeight: 800,
				matchMedia: () => ({ matches: false }),
				getComputedStyle: () => ({
					getPropertyValue: (prop: string) =>
						prop === "--m3-ease-reveal" ? easingToken : "",
				}),
			},
		});

		let toggles = 0;
		await runAppearanceTransition(
			() => {
				toggles += 1;
			},
			{ clientX: 200, clientY: 100 },
			makeHost("cubic-bezier(0.1, 0.2, 0.3, 1)", true),
		);
		expect(attrs.get("data-vt")).toBe("appearance");
		resolveFinished();
		await finished;
		await Promise.resolve();
		expect(attrs.has("data-vt")).toBe(false);

		// Keyboard activation (clientX=0, clientY=0) falls back to top-right and default easing
		await runAppearanceTransition(
			() => {
				toggles += 1;
			},
			{ clientX: 0, clientY: 0 },
			makeHost("", false),
		);

		expect(toggles).toBe(2);
		expect(calls).toHaveLength(2);
		expect(calls[0]!.options.easing).toBe("cubic-bezier(0.1, 0.2, 0.3, 1)");
		expect(calls[0]!.options.pseudoElement).toBe("::view-transition-new(root)");
		expect(calls[0]!.keyframes.clipPath?.[0]).toBe("circle(0px at 200px 100px)");
		expect(calls[1]!.options.easing).toBe("cubic-bezier(0.32, 0, 0.16, 1)");
		expect(calls[1]!.keyframes.clipPath?.[0]).toBe("circle(0px at 952px 32px)");
		expect(attrs.has("data-vt")).toBe(false);
	});

	it("ignores AbortError and InvalidStateError and rethrows unexpected transition errors", async () => {
		let dark = false;
		const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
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
			runAppearanceTransition(
				() => {
					dark = !dark;
				},
				{ clientX: 10, clientY: 10 },
				hostFor(abortError),
			),
		).resolves.toBeUndefined();
		expect(dark).toBe(true);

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

	it("readStickyTopBottom handles missing bottom/height fields and falls back to 64px", () => {
		expect(readStickyTopBottom({})).toBe(64);
		expect(
			readStickyTopBottom({
				querySelector: (sel) =>
					sel === ".VPNavBar"
						? { getBoundingClientRect: () => ({ top: 0, bottom: 72 }) }
						: sel === ".VPLocalNav"
							? { getBoundingClientRect: () => ({ top: 0 }) }
							: null,
			}),
		).toBe(72);

		const clear = setViewTransitionAttrs(document, {
			"data-vt": "appearance",
			"data-vt-layout": null,
		});
		expect(document.documentElement.getAttribute("data-vt")).toBe("appearance");
		clear();
		expect(document.documentElement.hasAttribute("data-vt")).toBe(false);
	});
});
