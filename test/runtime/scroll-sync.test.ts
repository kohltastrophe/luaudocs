// @vitest-environment happy-dom
/**
 * Real-DOM + real `MutationObserver` tests for `scroll-sync.ts`:
 * active outline/sidebar scroll-into-view, local-nav dropdown heading highlight
 * on open mutation, malformed hash decoding, and clean observer rebinding/disposal.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
	createScrollSync,
	scrollActiveIntoView,
	syncLocalNavOutline,
	type ScrollContainerLike,
	type ScrollItemLike,
} from "../../templates/runtime/layout";

afterEach(() => {
	document.body.innerHTML = "";
});

describe("createScrollSync", () => {
	it("is a safe no-op in SSR / non-DOM hosts and handles empty/missing active items", () => {
		const handle = createScrollSync({});
		expect(() => handle.sync()).not.toThrow();
		expect(() => handle.dispose()).not.toThrow();
		expect(scrollActiveIntoView(null, ".outline-link.active")).toBeNull();
		expect(
			scrollActiveIntoView(
				{ clientHeight: 400, scrollHeight: 800, querySelector: () => null },
				".outline-link.active",
			),
		).toBeNull();
		// When getBoundingClientRect is absent, defaults to out-of-view and scrolls safely
		let scrolled = 0;
		const noRectItem: ScrollItemLike = {
			scrollIntoView: () => {
				scrolled += 1;
			},
		};
		expect(
			scrollActiveIntoView(
				{ clientHeight: 400, scrollHeight: 800, querySelector: () => noRectItem },
				".outline-link.active",
			),
		).toBe(noRectItem);
		expect(scrolled).toBe(1);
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

	it("reacts to real DOM MutationObserver updates on VPDocAsideOutline and VPLocalNavOutlineDropdown, rebinds, and disposes", async () => {
		const outlineContainer = document.createElement("div");
		outlineContainer.className = "aside-container";
		Object.defineProperty(outlineContainer, "clientHeight", { value: 400 });
		Object.defineProperty(outlineContainer, "scrollHeight", { value: 1600 });
		outlineContainer.getBoundingClientRect = () =>
			({ top: 0, bottom: 400, left: 0, right: 200, width: 200, height: 400 }) as DOMRect;

		const asideOutline = document.createElement("div");
		asideOutline.className = "VPDocAsideOutline";
		const link1 = document.createElement("a");
		link1.className = "outline-link active";
		const link2 = document.createElement("a");
		link2.className = "outline-link";

		const scrolled: string[] = [];
		link1.getBoundingClientRect = () =>
			({ top: 520, bottom: 550, left: 0, right: 180, width: 180, height: 30 }) as DOMRect;
		link1.scrollIntoView = () => scrolled.push("link1");
		link2.getBoundingClientRect = () =>
			({ top: 10, bottom: 40, left: 0, right: 180, width: 180, height: 30 }) as DOMRect;
		link2.scrollIntoView = () => scrolled.push("link2");

		asideOutline.append(link1, link2);
		outlineContainer.append(asideOutline);

		// Local nav outline dropdown + heading in DOM
		const heading = document.createElement("h2");
		heading.id = "install";
		heading.getBoundingClientRect = () =>
			({ top: 80, bottom: 104, left: 0, right: 300, width: 300, height: 24 }) as DOMRect;

		const dropdown = document.createElement("div");
		dropdown.className = "VPLocalNavOutlineDropdown";
		document.body.append(outlineContainer, heading, dropdown);

		const handle = createScrollSync();
		handle.sync();
		expect(scrolled).toEqual(["link1"]);

		// Mutating class triggers real MutationObserver on VPDocAsideOutline
		link1.classList.remove("active");
		link2.classList.add("active");
		await new Promise((r) => setTimeout(r, 0));
		expect(scrolled).toEqual(["link1", "link2"]);

		// Inserting .outline into .VPLocalNavOutlineDropdown triggers real localNavObserver
		const items = document.createElement("div");
		items.className = "items";
		items.innerHTML =
			'<div class="outline"><a class="outline-link" href="#install">Install</a></div>';
		dropdown.appendChild(items);
		await new Promise((r) => setTimeout(r, 0));
		expect(dropdown.querySelector(".outline-link")!.classList.contains("active")).toBe(true);

		// Calling sync() again when DOM nodes are unchanged hits same-node guard; replacing them rebinds observers
		handle.sync();
		const newDropdown = document.createElement("div");
		newDropdown.className = "VPLocalNavOutlineDropdown";
		dropdown.replaceWith(newDropdown);
		const newOutline = document.createElement("div");
		newOutline.className = "VPDocAsideOutline";
		asideOutline.replaceWith(newOutline);
		handle.sync();

		handle.dispose();
	});

	it("syncLocalNavOutline handles empty lists, malformed/non-hash hrefs, missing targets, and atBottom", () => {
		// Empty outline list returns null
		expect(
			syncLocalNavOutline({
				querySelector: () => ({
					clientHeight: 200,
					scrollHeight: 400,
					querySelector: () => null,
					querySelectorAll: () => [],
				}),
			}),
		).toBeNull();

		const activeSet = new Set<string>();
		const scrolled: string[] = [];
		const makeLink = (href: string | null, top: number): ScrollItemLike => ({
			getAttribute: (name) => (name === "href" ? href : null),
			getBoundingClientRect: () => ({ top, bottom: top + 36 }),
			scrollIntoView: () => {
				scrolled.push(href ?? "");
			},
			classList: {
				toggle: (cls, force) => {
					if (cls !== "active") return;
					if (force) activeSet.add(href ?? "");
					else activeSet.delete(href ?? "");
				},
			},
		});

		const links = [
			makeLink(null, 0),
			makeLink("https://external.example", 0),
			makeLink("#%E0%A4%A", 10), // malformed URI falls back to raw id
			makeLink("#missing-heading", 20),
			makeLink("#install", 50),
			makeLink("#usage", 320),
		];
		const headingTops: Record<string, number> = {
			"%E0%A4%A": -220,
			install: 110,
			usage: 480,
		};
		const outlineEl: ScrollContainerLike = {
			clientHeight: 200,
			scrollHeight: 400,
			getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
			querySelector: (sel) =>
				sel === ".outline-link.active"
					? (links.find((l) => activeSet.has(l.getAttribute!("href") ?? "")) ?? null)
					: null,
			querySelectorAll: () => links,
		};

		const doc = {
			querySelector: (sel: string) => {
				if (sel === ".VPLocalNavOutlineDropdown .outline") return outlineEl;
				if (sel === ".VPNavBar") {
					return {
						clientHeight: 64,
						scrollHeight: 64,
						querySelector: () => null,
						getBoundingClientRect: () => ({ top: 0, bottom: 64 }),
					};
				}
				return null;
			},
			getElementById: (id: string) => {
				const top = headingTops[id];
				return top === undefined
					? null
					: { getBoundingClientRect: () => ({ top, bottom: top + 24 }) };
			},
			scrollingElement: { scrollHeight: 2000 },
		};

		const active = syncLocalNavOutline(doc, { scrollY: 300, innerHeight: 800 });
		expect(active).toBe(links[4]);
		expect(Array.from(activeSet)).toEqual(["#install"]);

		// Calling without window defaults scrollY/innerHeight to 0 and still highlights visible heading
		expect(syncLocalNavOutline(doc)).toBe(links[4]);

		const bottomActive = syncLocalNavOutline(doc, { scrollY: 1200, innerHeight: 800 });
		expect(bottomActive).toBe(links[5]);
		expect(Array.from(activeSet)).toEqual(["#usage"]);
		expect(scrolled).toEqual(["#usage"]);
	});
});
