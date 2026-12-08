/**
 * Build-time Material 3 Expressive (TonalSpot) OKLCH + WCAG 2.1 palette solver.
 *
 * Parses user `[site].accent` colors into OKLCH, derives a 6-step seed-tinted
 * neutral surface ladder, seed-tinted neutral text/outline roles, WCAG AA
 * contrast-verified Primary/OnPrimary roles, calm lower-chroma Secondary
 * containers, and subtly seed-harmonized semantic admonition/realm palettes.
 */

export interface Rgb {
	r: number; // 0..1
	g: number; // 0..1
	b: number; // 0..1
}

export interface Oklch {
	l: number; // 0..1
	c: number; // >= 0
	h: number; // 0..360 (0 when achromatic)
}

export interface SchemeTokens {
	brand1: string;
	brand2: string;
	brand3: string;
	primary: string;
	onPrimary: string;
	primaryContainer: string;
	onPrimaryContainer: string;
	secondary: string;
	secondaryContainer: string;
	onSecondaryContainer: string;
	surfaceLowest: string;
	surface: string;
	surfaceLow: string;
	surfaceContainer: string;
	surfaceHigh: string;
	surfaceHighest: string;
	text1: string;
	text2: string;
	text3: string;
	outline: string;
	outlineVariant: string;
	importantBg: string;
	importantText: string;
	importantCodeBg: string;
	warningBg: string;
	warningText: string;
	warningCodeBg: string;
	dangerBg: string;
	dangerText: string;
	dangerCodeBg: string;
	badgeWarningBg: string;
	badgeWarningText: string;
	badgeDangerBg: string;
	badgeDangerText: string;
	server: string;
	serverBg: string;
	client: string;
	clientBg: string;
	plugin: string;
	pluginBg: string;
}

export interface M3EPalette {
	light: SchemeTokens;
	dark: SchemeTokens;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const normHue = (h: number) => ((h % 360) + 360) % 360;

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

const linearToSrgb = (c: number) =>
	c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

/** WCAG 2.1 relative luminance for an sRGB color in `[0, 1]`. */
export function relativeLuminance(rgb: Rgb): number {
	return (
		0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b)
	);
}

/** WCAG 2.1 contrast ratio (`1..21`) between two sRGB colors. */
export function contrastRatio(a: Rgb, b: Rgb): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Converts sRGB `[0, 1]` to OKLCH (CSS Color 4 / Björn Ottosson matrices). */
export function rgbToOklch(rgb: Rgb): Oklch {
	const r = srgbToLinear(rgb.r);
	const g = srgbToLinear(rgb.g);
	const b = srgbToLinear(rgb.b);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
	const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	const C = Math.hypot(A, B);
	const H = C < 1e-6 ? 0 : normHue((Math.atan2(B, A) * 180) / Math.PI);
	return { l: clamp01(L), c: C, h: H };
}

function oklchToLinearRgbRaw(l: number, c: number, h: number): Rgb {
	const rad = (h * Math.PI) / 180;
	const a = c * Math.cos(rad);
	const b = c * Math.sin(rad);
	const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
	const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
	const s_ = l - 0.0894841775 * a - 1.291485548 * b;
	const l3 = l_ * l_ * l_;
	const m3 = m_ * m_ * m_;
	const s3 = s_ * s_ * s_;
	return {
		r: 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
		g: -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
		b: -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
	};
}

const inGamut = (lin: Rgb) =>
	lin.r >= -1e-6 &&
	lin.r <= 1 + 1e-6 &&
	lin.g >= -1e-6 &&
	lin.g <= 1 + 1e-6 &&
	lin.b >= -1e-6 &&
	lin.b <= 1 + 1e-6;

/** Gamut-maps OKLCH into sRGB by bisecting chroma at fixed lightness and hue. */
export function oklchToRgb(l: number, c: number, h: number): Rgb {
	const L = clamp01(l);
	const C = Math.max(0, c);
	const H = normHue(h);
	const raw = oklchToLinearRgbRaw(L, C, H);
	if (inGamut(raw)) {
		return {
			r: linearToSrgb(clamp01(raw.r)),
			g: linearToSrgb(clamp01(raw.g)),
			b: linearToSrgb(clamp01(raw.b)),
		};
	}
	let lo = 0;
	let hi = C;
	for (let i = 0; i < 18; i++) {
		const mid = (lo + hi) * 0.5;
		if (inGamut(oklchToLinearRgbRaw(L, mid, H))) lo = mid;
		else hi = mid;
	}
	const mapped = oklchToLinearRgbRaw(L, lo, H);
	return {
		r: linearToSrgb(clamp01(mapped.r)),
		g: linearToSrgb(clamp01(mapped.g)),
		b: linearToSrgb(clamp01(mapped.b)),
	};
}

/** Formats an sRGB color in `[0, 1]` as lowercase `#rrggbb`. */
export function rgbToHex(rgb: Rgb): string {
	const hex = (v: number) =>
		Math.round(clamp01(v) * 255)
			.toString(16)
			.padStart(2, "0");
	return `#${hex(rgb.r)}${hex(rgb.g)}${hex(rgb.b)}`;
}

/** Rounds an sRGB color to 8-bit hex and back so contrast checks match emitted CSS exactly. */
const quantize = (rgb: Rgb): Rgb => ({
	r: Math.round(clamp01(rgb.r) * 255) / 255,
	g: Math.round(clamp01(rgb.g) * 255) / 255,
	b: Math.round(clamp01(rgb.b) * 255) / 255,
});

function parseAngle(token: string): number | undefined {
	const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i.exec(token);
	if (!m) return undefined;
	const n = Number(m[1]);
	if (!Number.isFinite(n)) return undefined;
	switch ((m[2] ?? "deg").toLowerCase()) {
		case "deg":
			return normHue(n);
		case "rad":
			return normHue((n * 180) / Math.PI);
		case "grad":
			return normHue(n * 0.9);
		default:
			return normHue(n * 360);
	}
}

function parsePercentOrNumber(token: string, maxIfNumber: number): number | undefined {
	const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/.exec(token);
	if (!m) return undefined;
	const n = Number(m[1]);
	if (!Number.isFinite(n)) return undefined;
	return m[2] === "%" ? n / 100 : n / maxIfNumber;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
	const H = normHue(h);
	const S = clamp01(s);
	const L = clamp01(l);
	const c = (1 - Math.abs(2 * L - 1)) * S;
	const x = c * (1 - Math.abs(((H / 60) % 2) - 1));
	const m = L - c / 2;
	let r = 0;
	let g = 0;
	let b = 0;
	if (H < 60) [r, g, b] = [c, x, 0];
	else if (H < 120) [r, g, b] = [x, c, 0];
	else if (H < 180) [r, g, b] = [0, c, x];
	else if (H < 240) [r, g, b] = [0, x, c];
	else if (H < 300) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	return { r: r + m, g: g + m, b: b + m };
}

/**
 * Parses common CSS color syntaxes (`#rgb`, `#rrggbb`, `#rgba`, `#rrggbbaa`,
 * `rgb()`, `rgba()`, `hsl()`, `hsla()`, `oklch()`) into sRGB `[0, 1]`.
 * Returns `undefined` for dynamic or unsupported CSS expressions (e.g. `var(...)`).
 */
export function parseCssColor(input: string): Rgb | undefined {
	const raw = input.trim();
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(raw);
	if (hex) {
		const d = hex[1]!;
		if (d.length === 3 || d.length === 4) {
			return {
				r: Number.parseInt(d[0]! + d[0]!, 16) / 255,
				g: Number.parseInt(d[1]! + d[1]!, 16) / 255,
				b: Number.parseInt(d[2]! + d[2]!, 16) / 255,
			};
		}
		return {
			r: Number.parseInt(d.slice(0, 2), 16) / 255,
			g: Number.parseInt(d.slice(2, 4), 16) / 255,
			b: Number.parseInt(d.slice(4, 6), 16) / 255,
		};
	}

	const fn = /^(rgba?|hsla?|oklch)\(([^)]+)\)$/i.exec(raw);
	if (!fn) return undefined;
	const name = fn[1]!.toLowerCase();
	const body = fn[2]!.trim().split("/")[0]!.trim();
	const parts = body.includes(",")
		? body.split(",").map((s) => s.trim())
		: body.split(/\s+/).filter(Boolean);
	if (parts.length < 3) return undefined;

	if (name === "rgb" || name === "rgba") {
		const r = parsePercentOrNumber(parts[0]!, 255);
		const g = parsePercentOrNumber(parts[1]!, 255);
		const b = parsePercentOrNumber(parts[2]!, 255);
		if (r === undefined || g === undefined || b === undefined) return undefined;
		return { r: clamp01(r), g: clamp01(g), b: clamp01(b) };
	}

	if (name === "hsl" || name === "hsla") {
		const h = parseAngle(parts[0]!);
		const s = parsePercentOrNumber(parts[1]!, 100);
		const l = parsePercentOrNumber(parts[2]!, 100);
		if (h === undefined || s === undefined || l === undefined) return undefined;
		return hslToRgb(h, s, l);
	}

	const l = parsePercentOrNumber(parts[0]!, 1);
	const c = parsePercentOrNumber(parts[1]!, 1);
	const h = parts[2]!.toLowerCase() === "none" ? 0 : parseAngle(parts[2]!);
	if (l === undefined || c === undefined || h === undefined) return undefined;
	const chroma = parts[1]!.endsWith("%") ? c * 0.4 : c;
	return oklchToRgb(l, chroma, h);
}

/**
 * M3-style hue harmonization: gently shifts a semantic hue toward the seed hue
 * by at most `maxShift` degrees along the shortest circular arc so admonitions
 * and realm pills stay instantly recognizable while feeling cohesive with the site.
 */
function harmonizeHue(
	semanticHue: number,
	seedHue: number,
	seedChroma: number,
	maxShift = 10,
): number {
	if (seedChroma < 0.02) return semanticHue;
	const diff = ((((seedHue - semanticHue) % 360) + 540) % 360) - 180;
	const shift = Math.sign(diff) * Math.min(Math.abs(diff) * 0.14, maxShift);
	return normHue(semanticHue + shift);
}

/**
 * Finds the lightness `L` closest to `preferredL` (moving darker when `dir < 0`
 * or lighter when `dir > 0`) such that `oklch(L, C, H)` meets every contrast check.
 */
function solveLightness(
	preferredL: number,
	c: number,
	h: number,
	dir: -1 | 1,
	predicate: (rgb: Rgb) => boolean,
): Rgb {
	const start = quantize(oklchToRgb(preferredL, c, h));
	if (predicate(start)) return start;

	let lo = dir < 0 ? 0.02 : preferredL;
	let hi = dir < 0 ? preferredL : 0.99;
	let best = quantize(oklchToRgb(dir < 0 ? lo : hi, c, h));
	for (let i = 0; i < 20; i++) {
		const mid = (lo + hi) * 0.5;
		const cand = quantize(oklchToRgb(mid, c, h));
		if (predicate(cand)) {
			best = cand;
			if (dir < 0) lo = mid;
			else hi = mid;
		} else {
			if (dir < 0) hi = mid;
			else lo = mid;
		}
	}
	return best;
}

const WHITE: Rgb = { r: 1, g: 1, b: 1 };

function pickOnColor(bg: Rgb, h: number, seedChroma: number): Rgb {
	const darkInk = quantize(oklchToRgb(0.14, Math.min(seedChroma * 0.25, 0.04), h));
	return contrastRatio(WHITE, bg) >= contrastRatio(darkInk, bg) ? WHITE : darkInk;
}

function solveSemanticPair(
	hue: number,
	chroma: number,
	mode: "light" | "dark",
	seedHue: number,
	seedChroma: number,
): { bg: string; text: string; codeBg: string } {
	const h = harmonizeHue(hue, seedHue, seedChroma);
	if (mode === "light") {
		const bg = quantize(oklchToRgb(0.945, Math.min(chroma * 0.28, 0.042), h));
		const codeBg = quantize(oklchToRgb(0.905, Math.min(chroma * 0.36, 0.056), h));
		const text = solveLightness(
			0.42,
			Math.min(chroma, 0.16),
			h,
			-1,
			(fg) => contrastRatio(fg, bg) >= 6.8 && contrastRatio(fg, codeBg) >= 5.5,
		);
		return { bg: rgbToHex(bg), text: rgbToHex(text), codeBg: rgbToHex(codeBg) };
	}
	const bg = quantize(oklchToRgb(0.245, Math.min(chroma * 0.42, 0.064), h));
	const codeBg = quantize(oklchToRgb(0.305, Math.min(chroma * 0.48, 0.074), h));
	const text = solveLightness(
		0.85,
		Math.min(chroma * 0.65, 0.12),
		h,
		1,
		(fg) => contrastRatio(fg, bg) >= 7.2 && contrastRatio(fg, codeBg) >= 5.6,
	);
	return { bg: rgbToHex(bg), text: rgbToHex(text), codeBg: rgbToHex(codeBg) };
}

function buildScheme(
	seedRgb: Rgb,
	mode: "light" | "dark",
	preserveExactBrand: boolean,
): SchemeTokens {
	const seed = rgbToOklch(seedRgb);
	const h = seed.h;
	const cSeed = seed.c;

	const isLight = mode === "light";
	const cNeut = isLight ? Math.min(cSeed * 0.065, 0.014) : Math.min(cSeed * 0.085, 0.017);
	const cText = Math.min(cSeed * 0.075, 0.015);

	// 1. Six-step matte tonal surface ladder
	const surfaceLowest = isLight ? WHITE : quantize(oklchToRgb(0.138, cNeut * 0.55, h));
	const surface = quantize(oklchToRgb(isLight ? 0.985 : 0.166, cNeut * 0.6, h));
	const surfaceLow = quantize(oklchToRgb(isLight ? 0.958 : 0.204, cNeut * 0.8, h));
	const surfaceContainer = quantize(oklchToRgb(isLight ? 0.935 : 0.238, cNeut * 0.95, h));
	const surfaceHigh = quantize(oklchToRgb(isLight ? 0.91 : 0.276, cNeut * 1.1, h));
	const surfaceHighest = quantize(oklchToRgb(isLight ? 0.884 : 0.314, cNeut * 1.25, h));

	// 2. Seed-tinted neutral typography & outlines (contrast-verified against surfaceHigh)
	const text1 = quantize(oklchToRgb(isLight ? 0.195 : 0.955, cText * (isLight ? 1 : 0.65), h));
	const text2 = solveLightness(
		isLight ? 0.425 : 0.745,
		cText * 1.1,
		h,
		isLight ? -1 : 1,
		(fg) => contrastRatio(fg, surfaceHigh) >= 5.8,
	);
	const text3 = solveLightness(
		isLight ? 0.49 : 0.69,
		cText * 1.1,
		h,
		isLight ? -1 : 1,
		(fg) => contrastRatio(fg, surfaceHigh) >= 4.65,
	);
	const outline = solveLightness(
		isLight ? 0.55 : 0.6,
		cText * 1.1,
		h,
		isLight ? -1 : 1,
		(fg) => contrastRatio(fg, surface) >= 3.2,
	);
	const outlineVariant = quantize(oklchToRgb(isLight ? 0.825 : 0.355, cText * 1.05, h));

	// 3. Primary & brand ramp (WCAG AA >= 4.65:1 on surfaceContainer & onPrimary)
	let primaryRgb: Rgb;
	let onPrimaryRgb: Rgb;
	if (preserveExactBrand) {
		primaryRgb = quantize(seedRgb);
		onPrimaryRgb = pickOnColor(primaryRgb, h, cSeed);
	} else if (isLight) {
		const targetL = Math.min(Math.max(seed.l, 0.36), 0.58);
		primaryRgb = solveLightness(
			targetL,
			cSeed,
			h,
			-1,
			(fg) => contrastRatio(fg, surfaceContainer) >= 4.65 && contrastRatio(WHITE, fg) >= 4.65,
		);
		onPrimaryRgb = WHITE;
	} else {
		const darkInk = quantize(oklchToRgb(0.14, Math.min(cSeed * 0.25, 0.042), h));
		const targetL = Math.min(Math.max(seed.l, 0.62), 0.78);
		primaryRgb = solveLightness(
			targetL,
			cSeed,
			h,
			1,
			(fg) =>
				contrastRatio(fg, surfaceContainer) >= 4.65 && contrastRatio(darkInk, fg) >= 4.65,
		);
		onPrimaryRgb = darkInk;
	}

	const primaryOklch = rgbToOklch(primaryRgb);
	const brand2Rgb = quantize(
		oklchToRgb(
			isLight ? Math.max(0.24, primaryOklch.l - 0.06) : Math.min(0.88, primaryOklch.l + 0.07),
			primaryOklch.c,
			h,
		),
	);
	const brand3Rgb = isLight
		? primaryRgb
		: quantize(oklchToRgb(Math.max(0.56, primaryOklch.l - 0.04), primaryOklch.c, h));

	// 4. Expressive Primary Container vs calm lower-chroma M3E TonalSpot Secondary Container
	const primaryContainer = quantize(
		oklchToRgb(
			isLight ? 0.905 : 0.3,
			isLight ? Math.min(cSeed * 0.42, 0.075) : Math.min(cSeed * 0.54, 0.105),
			h,
		),
	);
	const onPrimaryContainer = solveLightness(
		isLight ? 0.31 : 0.91,
		isLight ? Math.min(cSeed * 0.78, 0.14) : Math.min(cSeed * 0.42, 0.08),
		h,
		isLight ? -1 : 1,
		(fg) => contrastRatio(fg, primaryContainer) >= 7.5,
	);

	const secondary = solveLightness(
		isLight ? 0.46 : 0.78,
		isLight ? Math.min(cSeed * 0.24, 0.048) : Math.min(cSeed * 0.24, 0.045),
		h,
		isLight ? -1 : 1,
		(fg) => contrastRatio(fg, surfaceHigh) >= 4.65 && contrastRatio(fg, surface) >= 4.65,
	);
	const secondaryContainer = quantize(
		oklchToRgb(
			isLight ? 0.892 : 0.285,
			isLight ? Math.min(cSeed * 0.16, 0.03) : Math.min(cSeed * 0.22, 0.04),
			h,
		),
	);
	const onSecondaryContainer = solveLightness(
		isLight ? 0.26 : 0.91,
		isLight ? Math.min(cSeed * 0.24, 0.048) : Math.min(cSeed * 0.2, 0.038),
		h,
		isLight ? -1 : 1,
		(fg) => contrastRatio(fg, secondaryContainer) >= 8.0,
	);

	// 5. Seed-harmonized semantic admonitions & LuauDocs realm pills
	const important = solveSemanticPair(292, 0.16, mode, h, cSeed);
	const warning = solveSemanticPair(76, 0.15, mode, h, cSeed);
	const danger = solveSemanticPair(20, 0.17, mode, h, cSeed);
	const server = solveSemanticPair(288, 0.16, mode, h, cSeed);
	const client = solveSemanticPair(212, 0.14, mode, h, cSeed);
	const plugin = solveSemanticPair(346, 0.16, mode, h, cSeed);

	return {
		brand1: rgbToHex(primaryRgb),
		brand2: rgbToHex(brand2Rgb),
		brand3: rgbToHex(brand3Rgb),
		primary: rgbToHex(primaryRgb),
		onPrimary: rgbToHex(onPrimaryRgb),
		primaryContainer: rgbToHex(primaryContainer),
		onPrimaryContainer: rgbToHex(onPrimaryContainer),
		secondary: rgbToHex(secondary),
		secondaryContainer: rgbToHex(secondaryContainer),
		onSecondaryContainer: rgbToHex(onSecondaryContainer),
		surfaceLowest: rgbToHex(surfaceLowest),
		surface: rgbToHex(surface),
		surfaceLow: rgbToHex(surfaceLow),
		surfaceContainer: rgbToHex(surfaceContainer),
		surfaceHigh: rgbToHex(surfaceHigh),
		surfaceHighest: rgbToHex(surfaceHighest),
		text1: rgbToHex(text1),
		text2: rgbToHex(text2),
		text3: rgbToHex(text3),
		outline: rgbToHex(outline),
		outlineVariant: rgbToHex(outlineVariant),
		importantBg: important.bg,
		importantText: important.text,
		importantCodeBg: important.codeBg,
		warningBg: warning.bg,
		warningText: warning.text,
		warningCodeBg: warning.codeBg,
		dangerBg: danger.bg,
		dangerText: danger.text,
		dangerCodeBg: danger.codeBg,
		badgeWarningBg: warning.bg,
		badgeWarningText: warning.text,
		badgeDangerBg: danger.bg,
		badgeDangerText: danger.text,
		server: server.text,
		serverBg: server.bg,
		client: client.text,
		clientBg: client.bg,
		plugin: plugin.text,
		pluginBg: plugin.bg,
	};
}

/**
 * Solves full Light and Dark M3E TonalSpot schemes from either a single accent
 * color string or an explicit `{ light, dark? }` pair. Returns `undefined` when
 * the input cannot be parsed statically (caller falls back to relative CSS `oklch()`).
 */
export function solveM3EPalette(
	accent: string | { light: string; dark?: string },
): M3EPalette | undefined {
	if (typeof accent === "string") {
		const rgb = parseCssColor(accent);
		if (!rgb) return undefined;
		return {
			light: buildScheme(rgb, "light", false),
			dark: buildScheme(rgb, "dark", false),
		};
	}
	const lightRgb = parseCssColor(accent.light);
	if (!lightRgb) return undefined;
	const darkRgb = accent.dark !== undefined ? parseCssColor(accent.dark) : undefined;
	if (accent.dark !== undefined && !darkRgb) return undefined;
	return {
		light: buildScheme(lightRgb, "light", true),
		dark: darkRgb ? buildScheme(darkRgb, "dark", true) : buildScheme(lightRgb, "dark", false),
	};
}

/** Formats one solved M3E scheme into CSS custom property declarations. */
export function schemeToCssDecls(s: SchemeTokens): string[] {
	return [
		`\t--vp-c-brand-1: ${s.brand1};`,
		`\t--vp-c-brand-2: ${s.brand2};`,
		`\t--vp-c-brand-3: ${s.brand3};`,
		`\t--m3-primary: ${s.primary};`,
		`\t--m3-on-primary: ${s.onPrimary};`,
		`\t--m3-primary-container: ${s.primaryContainer};`,
		`\t--m3-on-primary-container: ${s.onPrimaryContainer};`,
		`\t--m3-secondary: ${s.secondary};`,
		`\t--m3-secondary-container: ${s.secondaryContainer};`,
		`\t--m3-on-secondary-container: ${s.onSecondaryContainer};`,
		`\t--m3-surface-lowest: ${s.surfaceLowest};`,
		`\t--m3-surface: ${s.surface};`,
		`\t--m3-surface-low: ${s.surfaceLow};`,
		`\t--m3-surface-container: ${s.surfaceContainer};`,
		`\t--m3-surface-high: ${s.surfaceHigh};`,
		`\t--m3-surface-highest: ${s.surfaceHighest};`,
		`\t--vp-c-text-1: ${s.text1};`,
		`\t--vp-c-text-2: ${s.text2};`,
		`\t--vp-c-text-3: ${s.text3};`,
		`\t--m3-outline: ${s.outline};`,
		`\t--m3-outline-variant: ${s.outlineVariant};`,
		`\t--vp-custom-block-important-bg: ${s.importantBg};`,
		`\t--vp-custom-block-important-text: ${s.importantText};`,
		`\t--vp-custom-block-important-code-bg: ${s.importantCodeBg};`,
		`\t--vp-custom-block-warning-bg: ${s.warningBg};`,
		`\t--vp-custom-block-warning-text: ${s.warningText};`,
		`\t--vp-custom-block-warning-code-bg: ${s.warningCodeBg};`,
		`\t--vp-custom-block-danger-bg: ${s.dangerBg};`,
		`\t--vp-custom-block-danger-text: ${s.dangerText};`,
		`\t--vp-custom-block-danger-code-bg: ${s.dangerCodeBg};`,
		`\t--vp-custom-block-caution-bg: ${s.dangerBg};`,
		`\t--vp-custom-block-caution-text: ${s.dangerText};`,
		`\t--vp-custom-block-caution-code-bg: ${s.dangerCodeBg};`,
		`\t--vp-badge-warning-bg: ${s.badgeWarningBg};`,
		`\t--vp-badge-warning-text: ${s.badgeWarningText};`,
		`\t--vp-badge-danger-bg: ${s.badgeDangerBg};`,
		`\t--vp-badge-danger-text: ${s.badgeDangerText};`,
		`\t--luaudocs-server: ${s.server};`,
		`\t--luaudocs-server-bg: ${s.serverBg};`,
		`\t--luaudocs-client: ${s.client};`,
		`\t--luaudocs-client-bg: ${s.clientBg};`,
		`\t--luaudocs-plugin: ${s.plugin};`,
		`\t--luaudocs-plugin-bg: ${s.pluginBg};`,
	];
}
