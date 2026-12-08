import { describe, expect, it } from "vitest";
import {
	contrastRatio,
	oklchToRgb,
	parseCssColor,
	rgbToHex,
	rgbToOklch,
	schemeToCssDecls,
	solveM3EPalette,
} from "../src/color";

const ratio = (a: string, b: string) => contrastRatio(parseCssColor(a)!, parseCssColor(b)!);

describe("M3E TonalSpot color solver", () => {
	it("parses hex, rgb, hsl, and oklch colors and rejects dynamic expressions", () => {
		expect(rgbToHex(parseCssColor("#08f")!)).toBe("#0088ff");
		expect(rgbToHex(parseCssColor("#0088ff80")!)).toBe("#0088ff");
		expect(rgbToHex(parseCssColor("rgb(0, 136, 255)")!)).toBe("#0088ff");
		expect(rgbToHex(parseCssColor("rgb(0 136 255 / 0.5)")!)).toBe("#0088ff");
		expect(rgbToHex(parseCssColor("hsl(208deg 100% 50%)")!)).toBe("#0088ff");
		expect(rgbToHex(parseCssColor("hsl(0.5turn 100% 50%)")!)).toBe("#00ffff");
		expect(rgbToHex(parseCssColor("hsl(100grad 100% 50%)")!)).toBe("#80ff00");
		expect(rgbToHex(parseCssColor(`hsl(${Math.PI}rad 100% 50%)`)!)).toBe("#00ffff");
		// Cover all 6 HSL sectors (red, yellow, green, cyan, blue/magenta, rose)
		expect(rgbToHex(parseCssColor("hsl(30, 100%, 50%)")!)).toBe("#ff8000");
		expect(rgbToHex(parseCssColor("hsl(90, 100%, 50%)")!)).toBe("#80ff00");
		expect(rgbToHex(parseCssColor("hsl(150, 100%, 50%)")!)).toBe("#00ff80");
		expect(rgbToHex(parseCssColor("hsl(210, 100%, 50%)")!)).toBe("#0080ff");
		expect(rgbToHex(parseCssColor("hsl(270, 100%, 50%)")!)).toBe("#8000ff");
		expect(rgbToHex(parseCssColor("hsl(330, 100%, 50%)")!)).toBe("#ff0080");
		expect(parseCssColor("oklch(0.62 0.2 251)")).toBeDefined();
		expect(parseCssColor("oklch(62% 50% none)")).toBeDefined();
		expect(parseCssColor("var(--custom-brand)")).toBeUndefined();
		expect(parseCssColor("color(display-p3 0 0.5 1)")).toBeUndefined();
		expect(parseCssColor("rgb(10, 20)")).toBeUndefined();
		expect(parseCssColor("rgb(foo, 20, 30)")).toBeUndefined();
		expect(parseCssColor("hsl(bad 50% 50%)")).toBeUndefined();
		expect(parseCssColor("oklch(0.5 0.2 bad)")).toBeUndefined();
		expect(solveM3EPalette("var(--brand)")).toBeUndefined();
		expect(solveM3EPalette({ light: "var(--brand)" })).toBeUndefined();
		expect(solveM3EPalette({ light: "#08f", dark: "var(--brand)" })).toBeUndefined();
		expect(solveM3EPalette({ light: "#08f" })?.light.brand1).toBe("#0088ff");
		expect(solveM3EPalette("#808080")?.light.brand1).toMatch(/^#[0-9a-f]{6}$/);
	});

	it("preserves vibrant #08f in Dark mode and hits WCAG AA across all surfaces", () => {
		const palette = solveM3EPalette("#08f")!;
		expect(palette.dark.brand1).toBe("#0088ff");
		for (const scheme of [palette.light, palette.dark]) {
			expect(ratio(scheme.brand1, scheme.surface)).toBeGreaterThanOrEqual(4.5);
			expect(ratio(scheme.brand1, scheme.surfaceLow)).toBeGreaterThanOrEqual(4.5);
			expect(ratio(scheme.brand1, scheme.surfaceContainer)).toBeGreaterThanOrEqual(4.5);
			expect(ratio(scheme.onPrimary, scheme.primary)).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("guarantees WCAG AA contrast across the entire 360° OKLCH hue wheel", () => {
		for (let h = 0; h < 360; h += 10) {
			for (const l of [0.35, 0.58, 0.82]) {
				for (const c of [0.02, 0.14, 0.24]) {
					const hex = rgbToHex(oklchToRgb(l, c, h));
					const palette = solveM3EPalette(hex)!;
					for (const scheme of [palette.light, palette.dark]) {
						expect(
							ratio(scheme.brand1, scheme.surfaceContainer),
							`${hex}`,
						).toBeGreaterThanOrEqual(4.5);
						expect(
							ratio(scheme.onPrimary, scheme.primary),
							`${hex}`,
						).toBeGreaterThanOrEqual(4.5);
						expect(
							ratio(scheme.onPrimaryContainer, scheme.primaryContainer),
							`${hex}`,
						).toBeGreaterThanOrEqual(7.0);
						expect(
							ratio(scheme.onSecondaryContainer, scheme.secondaryContainer),
							`${hex}`,
						).toBeGreaterThanOrEqual(7.0);
						expect(
							ratio(scheme.secondary, scheme.surfaceHigh),
							`${hex}`,
						).toBeGreaterThanOrEqual(4.5);
						expect(
							ratio(scheme.secondary, scheme.surface),
							`${hex}`,
						).toBeGreaterThanOrEqual(4.5);
						expect(
							ratio(scheme.text3, scheme.surfaceHigh),
							`${hex}`,
						).toBeGreaterThanOrEqual(4.5);
						expect(
							ratio(scheme.outline, scheme.surface),
							`${hex}`,
						).toBeGreaterThanOrEqual(3.0);
						for (const [fg, bg] of [
							[scheme.importantText, scheme.importantBg],
							[scheme.warningText, scheme.warningBg],
							[scheme.dangerText, scheme.dangerBg],
							[scheme.server, scheme.serverBg],
							[scheme.client, scheme.clientBg],
							[scheme.plugin, scheme.pluginBg],
						]) {
							expect(ratio(fg!, bg!), `${hex}`).toBeGreaterThanOrEqual(6.5);
						}
					}
				}
			}
		}
	});

	it("keeps Secondary containers calmer (lower chroma) than Primary containers", () => {
		for (const hex of ["#08f", "#10b981", "#ef4444", "#eab308", "#a855f7"]) {
			const palette = solveM3EPalette(hex)!;
			for (const scheme of [palette.light, palette.dark]) {
				const primC = rgbToOklch(parseCssColor(scheme.primaryContainer)!).c;
				const secC = rgbToOklch(parseCssColor(scheme.secondaryContainer)!).c;
				expect(secC, hex).toBeLessThan(primC);
			}
		}
	});

	it("respects explicit { light, dark } colors while solving high-contrast onPrimary ink", () => {
		const bright = solveM3EPalette({ light: "#00e5ff", dark: "#002266" })!;
		expect(bright.light.brand1).toBe("#00e5ff");
		expect(bright.dark.brand1).toBe("#002266");
		// Bright cyan gets dark ink; deep navy gets white ink.
		expect(ratio(bright.light.onPrimary, bright.light.primary)).toBeGreaterThan(10);
		expect(bright.dark.onPrimary).toBe("#ffffff");
		expect(ratio(bright.dark.onPrimary, bright.dark.primary)).toBeGreaterThan(10);

		const decls = schemeToCssDecls(bright.light).join("\n");
		expect(decls).toContain("--m3-secondary:");
		expect(decls).toContain("--m3-secondary-container:");
		expect(decls).toContain("--vp-c-text-3:");
		expect(decls).toContain("--luaudocs-server:");
	});
});
