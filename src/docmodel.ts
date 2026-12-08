/** Doc model JSON wire contract (`schemaVersion: 1`) with deep structural validation. */
import { compareCodePoints, errorMessage, isRecord } from "./config";

export type Seg = string | { text: string; id?: string };
export type Inline = Seg[];
export type Block = Seg[][];
export interface SourceSpan {
	file: string;
	line: number;
	endLine?: number;
}
export interface Badges {
	custom: string[];
	deprecated?: { version?: string; note?: string };
	since?: string;
	yields?: boolean;
	unreleased?: boolean;
	realm?: Array<"server" | "client" | "plugin">;
}
type Visibility = "public" | "private";
export interface Param {
	name: string;
	type?: Inline;
	doc?: string;
}
export interface Return {
	type?: Inline;
	doc?: string;
}
export interface Signature {
	callee: string;
	segs: Inline;
	params: Param[];
	returns: Return[];
}
export interface Fn {
	id: string;
	name: string;
	kind: "function" | "method" | "metamethod";
	doc?: string;
	tags: Badges;
	visibility: Visibility;
	signature: Signature;
	errors: Array<{ type: string; doc?: string }>;
	overload?: boolean;
	source: SourceSpan;
}
export interface Prop {
	id: string;
	name: string;
	kind: "prop";
	type?: Inline;
	doc?: string;
	tags: Badges;
	visibility: Visibility;
	readonly: boolean;
	source: SourceSpan;
}
export type Member = Fn | Prop;
export interface Generic {
	name: string;
	isPack: boolean;
	default?: Inline;
}
export interface TypeField {
	name: string;
	type?: Inline;
	doc?: string;
	line?: number;
	docInDisplay?: boolean;
}
export interface TypeDecl {
	id: string;
	name: string;
	exported: boolean;
	kind: "alias" | "interface" | "typefunction";
	generics: Generic[];
	definition?: Block;
	params?: Inline;
	fields?: TypeField[];
	doc?: string;
	tags: Badges;
	visibility: Visibility;
	source: SourceSpan;
}
export interface Class {
	id: string;
	name: string;
	doc?: string;
	tags: Badges;
	constructors: string[];
	members: Member[];
	within?: string;
	source: SourceSpan;
}
export interface Reexport {
	id: string;
	name: string;
	within?: string;
	targetModule: string;
	targetMember?: string;
	targetId?: string;
	url?: string;
	realm?: Badges["realm"];
	doc?: string;
}
export interface Module {
	id: string;
	name: string;
	instancePath: string[];
	internal?: boolean;
	doc?: string;
	aliasOf?: string;
	classes: Class[];
	members: Member[];
	types: TypeDecl[];
	reexports: Reexport[];
	source: SourceSpan;
}
export interface Diagnostic {
	severity: "error" | "warning" | "info";
	code: string;
	message: string;
	file?: string;
	line?: number;
}
export interface ExternalRef {
	url?: string;
	alias: string;
	path: string;
	name?: string;
}
export interface DocModel {
	schemaVersion: number;
	project: { entryPoints: string[] };
	options?: { includePrivate?: boolean };
	modules: Module[];
	externals?: Record<string, string | ExternalRef>;
	diagnostics: Diagnostic[];
}

type Check = (v: unknown) => boolean;
const str: Check = (v) => typeof v === "string";
const bool: Check = (v) => typeof v === "boolean";
const num: Check = (v) => typeof v === "number" && Number.isFinite(v);
const opt =
	(fn: Check): Check =>
	(v) =>
		v === undefined || fn(v);
const arr =
	(fn: Check): Check =>
	(v) =>
		Array.isArray(v) && v.every(fn);
const oneOf = (...vals: string[]): Check => {
	const set = new Set(vals);
	return (v) => typeof v === "string" && set.has(v);
};
const obj =
	(shape: Record<string, Check>): Check =>
	(v) =>
		isRecord(v) && Object.entries(shape).every(([k, fn]) => fn(v[k]));

const isVis = oneOf("public", "private");
const isRealm = arr(oneOf("server", "client", "plugin"));
const isSpan = obj({ file: str, line: num, endLine: opt(num) });
const isInline = arr((v) => str(v) || obj({ text: str, id: opt(str) })(v));
const isBadges = obj({
	custom: arr(str),
	since: opt(str),
	yields: opt(bool),
	unreleased: opt(bool),
	realm: opt(isRealm),
	deprecated: opt(obj({ version: opt(str), note: opt(str) })),
});
const declBase = { id: str, name: str, doc: opt(str), tags: isBadges, source: isSpan };
const visDecl = { ...declBase, visibility: isVis };
const isSig = obj({
	callee: str,
	segs: isInline,
	params: arr(obj({ name: str, type: opt(isInline), doc: opt(str) })),
	returns: arr(obj({ type: opt(isInline), doc: opt(str) })),
});
const isProp = obj({ ...visDecl, kind: oneOf("prop"), type: opt(isInline), readonly: bool });
const isFn = obj({
	...visDecl,
	kind: oneOf("function", "method", "metamethod"),
	signature: isSig,
	errors: arr(obj({ type: str, doc: opt(str) })),
	overload: opt(bool),
});
const isMember: Check = (v) => isProp(v) || isFn(v);
const isTypeDecl = obj({
	...visDecl,
	exported: bool,
	kind: oneOf("alias", "interface", "typefunction"),
	generics: arr(obj({ name: str, isPack: bool, default: opt(isInline) })),
	definition: opt(arr(isInline)),
	params: opt(isInline),
	fields: opt(
		arr(
			obj({
				name: str,
				type: opt(isInline),
				doc: opt(str),
				line: opt(num),
				docInDisplay: opt(bool),
			}),
		),
	),
});
const isClass = obj({
	...declBase,
	constructors: arr(str),
	members: arr(isMember),
	within: opt(str),
});
const isReexport = obj({
	id: str,
	name: str,
	within: opt(str),
	targetModule: str,
	targetMember: opt(str),
	targetId: opt(str),
	url: opt(str),
	realm: opt(isRealm),
	doc: opt(str),
});
const isModule = obj({
	id: str,
	name: str,
	instancePath: arr(str),
	internal: opt(bool),
	doc: opt(str),
	aliasOf: opt(str),
	source: isSpan,
	classes: arr(isClass),
	members: arr(isMember),
	types: arr(isTypeDecl),
	reexports: arr(isReexport),
});
const isExternal: Check = (v) =>
	str(v) || obj({ alias: str, path: str, url: opt(str), name: opt(str) })(v);
const isDiagnostic = obj({
	severity: oneOf("error", "warning", "info"),
	code: str,
	message: str,
	file: opt(str),
	line: opt(num),
});

export function parseDocModel(jsonText: string): DocModel {
	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch (error) {
		throw new Error(`doc model is not valid JSON: ${errorMessage(error)}`);
	}
	if (!isRecord(parsed)) throw new Error("doc model is not a JSON object");
	if (parsed.schemaVersion !== 1) {
		throw new Error(
			`doc model schemaVersion is ${String(parsed.schemaVersion)}, expected 1; regenerate it with the luaudocs build that will consume it`,
		);
	}
	if (!obj({ entryPoints: arr(str) })(parsed.project)) {
		throw new Error("doc model is missing project.entryPoints (string[])");
	}
	if (!opt(obj({ includePrivate: opt(bool) }))(parsed.options)) {
		throw new Error("doc model options is malformed");
	}
	if (!arr(isModule)(parsed.modules)) throw new Error("doc model has malformed modules array");
	if (!arr(isDiagnostic)(parsed.diagnostics))
		throw new Error("doc model is missing diagnostics array");
	if (
		parsed.externals !== undefined &&
		(!isRecord(parsed.externals) || !Object.values(parsed.externals).every(isExternal))
	) {
		throw new Error("doc model externals must be a JSON object");
	}
	return parsed as unknown as DocModel;
}

export function formatDocModel(model: DocModel): string {
	const sorted = (_k: string, v: unknown): unknown =>
		!isRecord(v)
			? v
			: Object.fromEntries(Object.entries(v).sort(([a], [b]) => compareCodePoints(a, b)));
	return `${JSON.stringify(model, sorted, "\t")}\n`;
}
