/**
 * Property-based invariant tests (`fast-check`) for the M3E TonalSpot color
 * solver (`src/color.ts`) and route transition helpers (`templates/runtime/route-transitions.ts`).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	contrastRatio,
	oklchToRgb,
	parseCssColor,
	rgbToHex,
	rgbToOklch,
	solveM3EPalette,
} from "../../src/color";
import { classifyRouteTransition, normalizeRoutePath } from "../../templates/runtime/layout";

const HEX_RE = /^#[0-9a-f]{6}$/;
const ratio = (a: string, b: string) => contrastRatio(parseCssColor(a)!, parseCssColor(b)!);

const rgbByte = fc.integer({ min: 0, max: 255 });
const hexColor = fc
	.tuple(rgbByte, rgbByte, rgbByte)
	.map(
		([r, g, b]) =>
			`#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`,
	);

describe("M3E color solver properties", () => {
	it("always produces valid #rrggbb tokens meeting WCAG AA contrast across arbitrary sRGB seeds", () => {
		fc.assert(
			fc.property(hexColor, (seed) => {
				const palette = solveM3EPalette(seed);
				expect(palette).toBeDefined();
				for (const scheme of [palette!.light, palette!.dark]) {
					for (const value of Object.values(scheme)) {
						expect(value).toMatch(HEX_RE);
					}
					expect(ratio(scheme.brand1, scheme.surface)).toBeGreaterThanOrEqual(4.5);
					expect(ratio(scheme.brand1, scheme.surfaceLow)).toBeGreaterThanOrEqual(4.5);
					expect(ratio(scheme.brand1, scheme.surfaceContainer)).toBeGreaterThanOrEqual(
						4.5,
					);
					expect(ratio(scheme.onPrimary, scheme.primary)).toBeGreaterThanOrEqual(4.5);
					expect(
						ratio(scheme.onPrimaryContainer, scheme.primaryContainer),
					).toBeGreaterThanOrEqual(7.0);
					expect(
						ratio(scheme.onSecondaryContainer, scheme.secondaryContainer),
					).toBeGreaterThanOrEqual(7.0);
					expect(ratio(scheme.secondary, scheme.surface)).toBeGreaterThanOrEqual(4.5);
					expect(ratio(scheme.secondary, scheme.surfaceHigh)).toBeGreaterThanOrEqual(4.5);
					expect(ratio(scheme.text2, scheme.surfaceHigh)).toBeGreaterThanOrEqual(5.5);
					expect(ratio(scheme.text3, scheme.surfaceHigh)).toBeGreaterThanOrEqual(4.5);
				}
			}),
			{ numRuns: 80 },
		);
	});

	it("oklchToRgb always gamut-maps into [0, 1] and parseCssColor never throws on arbitrary input", () => {
		fc.assert(
			fc.property(
				fc.double({ min: -0.2, max: 1.2, noNaN: true }),
				fc.double({ min: -0.1, max: 0.6, noNaN: true }),
				fc.double({ min: -720, max: 720, noNaN: true }),
				(l, c, h) => {
					const rgb = oklchToRgb(l, c, h);
					expect(rgb.r).toBeGreaterThanOrEqual(0);
					expect(rgb.r).toBeLessThanOrEqual(1);
					expect(rgb.g).toBeGreaterThanOrEqual(0);
					expect(rgb.g).toBeLessThanOrEqual(1);
					expect(rgb.b).toBeGreaterThanOrEqual(0);
					expect(rgb.b).toBeLessThanOrEqual(1);
					const round = rgbToOklch(rgb);
					expect(round.l).toBeGreaterThanOrEqual(0);
					expect(round.l).toBeLessThanOrEqual(1);
					expect(rgbToHex(rgb)).toMatch(HEX_RE);
				},
			),
			{ numRuns: 100 },
		);

		fc.assert(
			fc.property(fc.string(), (raw) => {
				const parsed = parseCssColor(raw);
				if (parsed !== undefined) {
					expect(parsed.r).toBeGreaterThanOrEqual(0);
					expect(parsed.r).toBeLessThanOrEqual(1);
					expect(parsed.g).toBeGreaterThanOrEqual(0);
					expect(parsed.g).toBeLessThanOrEqual(1);
					expect(parsed.b).toBeGreaterThanOrEqual(0);
					expect(parsed.b).toBeLessThanOrEqual(1);
				}
			}),
			{ numRuns: 150 },
		);
	});
});

describe("route transition helper properties", () => {
	const pathSeg = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
	const routePath = fc
		.array(pathSeg, { minLength: 0, maxLength: 4 })
		.map((segs) => (segs.length === 0 ? "/" : `/${segs.join("/")}`));

	it("normalizeRoutePath is idempotent and strips .html, /index.html, query, hash, and trailing slash", () => {
		const suffix = fc.constantFrom(
			"",
			"/",
			".html",
			"/index.html",
			"?q=1",
			"#sec",
			".html#top",
		);
		fc.assert(
			fc.property(routePath, suffix, (base, ext) => {
				const raw = base === "/" && ext === ".html" ? "/index.html" : `${base}${ext}`;
				const once = normalizeRoutePath(raw);
				expect(normalizeRoutePath(once)).toBe(once);
				expect(once.startsWith("/")).toBe(true);
				expect(once.endsWith(".html")).toBe(false);
				if (once.length > 1) expect(once.endsWith("/")).toBe(false);
			}),
			{ numRuns: 120 },
		);
	});

	it("classifyRouteTransition honors explicit hints and is antisymmetric along sidebar order", () => {
		const uniqueSidebar = fc
			.uniqueArray(pathSeg, { minLength: 2, maxLength: 8 })
			.map((segs) => segs.map((s) => `/guide/${s}`));
		fc.assert(
			fc.property(uniqueSidebar, fc.nat(), fc.nat(), (sidebar, iRaw, jRaw) => {
				const i = iRaw % sidebar.length;
				const j = jRaw % sidebar.length;
				const a = sidebar[i]!;
				const b = sidebar[j]!;
				expect(classifyRouteTransition(a, b, "forward", sidebar)).toBe("route-forward");
				expect(classifyRouteTransition(a, b, "backward", sidebar)).toBe("route-backward");
				const ab = classifyRouteTransition(a, b, null, sidebar);
				const ba = classifyRouteTransition(b, a, null, sidebar);
				if (i === j) {
					expect(ab).toBe("route-fade");
				} else if (i < j) {
					expect(ab).toBe("route-forward");
					expect(ba).toBe("route-backward");
				} else {
					expect(ab).toBe("route-backward");
					expect(ba).toBe("route-forward");
				}
			}),
			{ numRuns: 100 },
		);
	});
});
