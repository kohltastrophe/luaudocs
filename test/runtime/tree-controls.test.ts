// @vitest-environment happy-dom
/**
 * Real-DOM tests for `tree-controls.ts`: progressive filter toolbar,
 * expand/collapse toggle, Escape restore, dynamic row counting, removed-tree
 * cleanup on route sync, and disposal.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createTreeControls } from "../../templates/runtime/layout";

afterEach(() => {
	document.body.innerHTML = "";
});

function buildLargeTreeHtml(): string {
	return `
		<ul>
			<li>
				<details open>
					<summary><a class="luaudocs-tree-row" data-access="App">App</a></summary>
					<ul>
						<li>
							<details>
								<summary><a class="luaudocs-tree-row" data-access="App.Client">Client</a></summary>
								<ul>
									<li>
										<details>
											<summary><a class="luaudocs-tree-row" title="App.Client.UI">UI</a></summary>
											<ul>
												<li><a class="luaudocs-tree-row" data-access="App.Client.UI.Clack">Clack</a></li>
											</ul>
										</details>
									</li>
								</ul>
							</details>
						</li>
						<li><a class="luaudocs-tree-row" data-access="App.Auth">Auth</a></li>
					</ul>
				</details>
			</li>
		</ul>
	`;
}

describe("createTreeControls", () => {
	it("is a safe no-op in SSR / non-DOM hosts and skips small trees", () => {
		expect(() => {
			const noop = createTreeControls({});
			noop.sync();
			noop.dispose();
		}).not.toThrow();

		const small = document.createElement("nav");
		small.className = "luaudocs-tree";
		small.setAttribute("data-count", "4");
		small.innerHTML = '<ul><li><a class="luaudocs-tree-row">Alpha</a></li></ul>';
		document.body.appendChild(small);

		const controls = createTreeControls();
		controls.sync();
		expect(small.querySelector(".luaudocs-tree-toolbar")).toBeNull();
		controls.dispose();
	});

	it("filters deep hierarchies, auto-expands matches, restores on Escape, toggles expand/collapse, and cleans up", () => {
		const tree = document.createElement("nav");
		tree.className = "luaudocs-tree";
		tree.setAttribute("data-count", "41");
		tree.setAttribute("data-large", "");
		tree.innerHTML = buildLargeTreeHtml();
		document.body.appendChild(tree);

		const controls = createTreeControls();
		// Mount is idempotent
		controls.sync();
		controls.sync();
		expect(tree.querySelectorAll(".luaudocs-tree-toolbar")).toHaveLength(1);

		const input = tree.querySelector<HTMLInputElement>(".luaudocs-tree-filter")!;
		const clearBtn = tree.querySelector<HTMLButtonElement>(".luaudocs-tree-clear")!;
		const toggleBtn = tree.querySelector<HTMLButtonElement>(".luaudocs-tree-toggle")!;
		const emptyEl = tree.querySelector<HTMLParagraphElement>(".luaudocs-tree-empty")!;
		const details = Array.from(tree.querySelectorAll<HTMLDetailsElement>("details"));
		const [rootDetails, clientDetails, uiDetails] = details as [
			HTMLDetailsElement,
			HTMLDetailsElement,
			HTMLDetailsElement,
		];
		const authLi = tree
			.querySelector('[data-access="App.Auth"]')!
			.closest("li") as HTMLLIElement;
		const clackLi = tree
			.querySelector('[data-access="App.Client.UI.Clack"]')!
			.closest("li") as HTMLLIElement;

		expect(input.placeholder).toBe("Filter 41 modules\u2026");
		expect(clearBtn.hidden).toBe(true);
		expect(toggleBtn.textContent).toBe("Expand all");

		// Filtering matches deep leaf, auto-expands ancestors, hides non-matches
		input.value = "clack";
		input.dispatchEvent(new Event("input"));
		expect(clackLi.hidden).toBe(false);
		expect(authLi.hidden).toBe(true);
		expect(rootDetails.open).toBe(true);
		expect(clientDetails.open).toBe(true);
		expect(uiDetails.open).toBe(true);
		expect(clearBtn.hidden).toBe(false);
		expect(emptyEl.hidden).toBe(true);
		expect(toggleBtn.textContent).toBe("Collapse all");

		// Unmatched query shows empty state and hides toggle button
		input.value = "does-not-exist";
		input.dispatchEvent(new Event("input"));
		expect(emptyEl.hidden).toBe(false);
		expect(emptyEl.textContent).toBe('No modules match "does-not-exist".');
		expect(toggleBtn.hidden).toBe(true);

		// Non-Escape key leaves filter untouched; Escape clears and restores pre-filter open/closed state
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
		expect(input.value).toBe("does-not-exist");
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(input.value).toBe("");
		expect(authLi.hidden).toBe(false);
		expect(rootDetails.open).toBe(true);
		expect(clientDetails.open).toBe(false);
		expect(uiDetails.open).toBe(false);
		expect(clearBtn.hidden).toBe(true);
		expect(emptyEl.hidden).toBe(true);
		expect(toggleBtn.textContent).toBe("Expand all");

		// Expand all -> Collapse all -> manual toggle sync
		toggleBtn.click();
		expect(clientDetails.open).toBe(true);
		expect(uiDetails.open).toBe(true);
		expect(toggleBtn.textContent).toBe("Collapse all");
		toggleBtn.click();
		expect(rootDetails.open).toBe(false);
		expect(toggleBtn.textContent).toBe("Expand all");
		rootDetails.open = true;
		clientDetails.open = true;
		uiDetails.open = true;
		tree.dispatchEvent(new Event("toggle"));
		expect(toggleBtn.textContent).toBe("Collapse all");

		// Clear button clears & focuses input
		input.value = "auth";
		input.dispatchEvent(new Event("input"));
		expect(authLi.hidden).toBe(false);
		expect(clientDetails.closest("li")!.hidden).toBe(true);
		clearBtn.click();
		expect(input.value).toBe("");
		expect(document.activeElement).toBe(input);

		// Dispose while filtering restores saved state and removes toolbar/empty elements
		input.value = "clack";
		input.dispatchEvent(new Event("input"));
		controls.dispose();
		expect(tree.querySelector(".luaudocs-tree-toolbar")).toBeNull();
		expect(tree.querySelector(".luaudocs-tree-empty")).toBeNull();
		expect(clientDetails.open).toBe(true);
	});

	it("auto-detects large trees without data-count/data-large and cleans up removed trees on sync()", () => {
		const tree = document.createElement("nav");
		tree.className = "luaudocs-tree";
		const rows = Array.from(
			{ length: 26 },
			(_, i) => `<li><a class="luaudocs-tree-row">Mod${i}</a></li>`,
		).join("");
		tree.innerHTML = `<ul><li><details><summary><a class="luaudocs-tree-row">Pkg</a></summary><ul>${rows}</ul></details></li></ul>`;
		document.body.appendChild(tree);

		const controls = createTreeControls();
		controls.sync();
		const input = tree.querySelector<HTMLInputElement>(".luaudocs-tree-filter")!;
		expect(input.placeholder).toBe("Filter 27 modules\u2026");

		// Removing the tree from the document and calling sync() cleans up its toolbar & listeners
		tree.remove();
		controls.sync();
		expect(tree.querySelector(".luaudocs-tree-toolbar")).toBeNull();
		controls.dispose();
	});

	it("handles nested lists, non-LI siblings, missing row metadata, empty Escape, and pre-existing toolbars", () => {
		const already = document.createElement("nav");
		already.className = "luaudocs-tree";
		already.setAttribute("data-large", "");
		already.innerHTML =
			'<div class="luaudocs-tree-toolbar"></div><ul><li><a class="luaudocs-tree-row">Skip</a></li></ul>';
		document.body.appendChild(already);

		const tree = document.createElement("nav");
		tree.className = "luaudocs-tree";
		tree.setAttribute("data-large", "");
		// Nested <ul> inside a wrapper div (falls back to tree.querySelector("ul")),
		// non-LI sibling, LI without .luaudocs-tree-row, and row without data-access/title.
		tree.innerHTML =
			'<div><ul><span class="sep"></span><li><em>orphan</em></li><li><details><summary><a class="luaudocs-tree-row">Bare</a></summary><ul><li><a class="luaudocs-tree-row">Leaf</a></li></ul></details></li></ul></div>';
		document.body.appendChild(tree);

		const controls = createTreeControls();
		controls.sync();
		expect(already.querySelectorAll(".luaudocs-tree-toolbar")).toHaveLength(1);
		const input = tree.querySelector<HTMLInputElement>(".luaudocs-tree-filter")!;
		// Escape on an already-empty input is a no-op
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(input.value).toBe("");
		// Filtering still matches plain textContent without data-access/title
		input.value = "bare";
		input.dispatchEvent(new Event("input"));
		expect(tree.querySelector<HTMLParagraphElement>(".luaudocs-tree-empty")!.hidden).toBe(true);
		controls.dispose();
	});
});
