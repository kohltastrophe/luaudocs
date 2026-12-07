/**
 * Generates `src/generated/roblox-names.json` and `extractor/generated/engine.luau`
 * from a single fetch of the pinned Roblox API dump.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DUMP_COMMIT = "473b0da05fa3f3ed397be740d08ffb294ba20b39"; // 0.736.0.7361342
const DUMP_URL = `https://raw.githubusercontent.com/MaximumADHD/Roblox-Client-Tracker/${DUMP_COMMIT}/API-Dump.json`;
const ATTEMPTS = 3;

const DATATYPES = [
	"Axes",
	"BrickColor",
	"CFrame",
	"CatalogSearchParams",
	"Color3",
	"ColorSequence",
	"ColorSequenceKeypoint",
	"Content",
	"DateTime",
	"DockWidgetPluginGuiInfo",
	"Enum",
	"EnumItem",
	"Enums",
	"Faces",
	"FloatCurveKey",
	"Font",
	"NumberRange",
	"NumberSequence",
	"NumberSequenceKeypoint",
	"OverlapParams",
	"Path2DControlPoint",
	"PathWaypoint",
	"PhysicalProperties",
	"Random",
	"Ray",
	"RaycastParams",
	"RaycastResult",
	"RBXScriptConnection",
	"RBXScriptSignal",
	"Rect",
	"Region3",
	"Region3int16",
	"RotationCurveKey",
	"Secret",
	"SharedTable",
	"TweenInfo",
	"UDim",
	"UDim2",
	"Vector2",
	"Vector2int16",
	"Vector3",
	"Vector3int16",
];

interface DumpType {
	Category: string;
	Name: string;
}

interface DumpMember {
	MemberType: string;
	Name: string;
	Tags?: string[];
	Security?: unknown;
	ReturnType?: DumpType;
	ValueType?: DumpType;
}

interface Dump {
	Classes: Array<{ Name: string; Tags?: string[]; Members?: DumpMember[] }>;
	Enums: Array<{ Name: string }>;
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(repoRoot, "src", "generated", "roblox-names.json");
const engineOut = join(repoRoot, "extractor", "generated", "engine.luau");

const ENGINE_LISTS = [
	"yieldingMethods",
	"pluginMembers",
	"methodReturns",
	"propertyTypes",
	"datatypes",
	"enums",
] as const;

const DATATYPES_HASH = createHash("sha256")
	.update(JSON.stringify([...DATATYPES].sort()))
	.digest("hex");
const ENGINE_STAMP = `-- Source: dump=${DUMP_COMMIT} datatypes=${DATATYPES_HASH}`;
const listHeader = (name: string): string => `\t${name} = {`;

const GENERIC_NAME = /^(?:Get|Set|Is|Has|Can)[A-Z][a-z0-9]*$/;
const PLUGIN_TOKEN = /Plugin|Toolbar|Ribbon|Breakpoint|DockWidget|Studio/;
const PRIMITIVE_MAP: Record<string, string> = {
	bool: "boolean",
	float: "number",
	int: "number",
	int64: "number",
	double: "number",
	string: "string",
};

function luauType(type: DumpType | undefined): string | null {
	if (!type) return null;
	if (type.Category === "Primitive") return PRIMITIVE_MAP[type.Name] ?? null;
	if (type.Category === "Enum") return `Enum.${type.Name}`;
	if (type.Category === "Class") return type.Name;
	if (type.Category === "DataType") {
		return type.Name === "Instances" || type.Name === "Objects" ? "{ Instance }" : type.Name;
	}
	return null;
}

function extractEngineTables(dump: Dump) {
	const yielding = new Set<string>();
	const nonYielding = new Set<string>();
	const plugin = new Set<string>();
	const open = new Set<string>();
	const returnsByName = new Map<string, Set<string | null>>();
	const propertyTypes: Array<[string, string]> = [];

	for (const cls of dump.Classes) {
		const recordProps =
			cls.Tags?.includes("Service") || cls.Name === "DataModel" || cls.Name === "Instance";
		for (const member of cls.Members ?? []) {
			if (member.MemberType === "Function") {
				(member.Tags?.includes("Yields") ? yielding : nonYielding).add(member.Name);
				if (member.Security === "PluginSecurity") plugin.add(member.Name);
				else if (member.Security === "None") open.add(member.Name);

				let set = returnsByName.get(member.Name);
				if (!set) {
					set = new Set<string | null>();
					returnsByName.set(member.Name, set);
				}
				set.add(luauType(member.ReturnType));
			} else if (
				recordProps &&
				member.MemberType === "Property" &&
				!member.Tags?.includes("NotScriptable")
			) {
				const ty = luauType(member.ValueType);
				if (ty !== null) propertyTypes.push([`${cls.Name}.${member.Name}`, ty]);
			}
		}
	}

	const yieldingMethods = [...yielding]
		.filter((n) => !nonYielding.has(n) && !GENERIC_NAME.test(n))
		.sort();
	const pluginMembers = [...plugin].filter((n) => !open.has(n) && PLUGIN_TOKEN.test(n)).sort();
	const methodReturns = [...returnsByName]
		.flatMap(([name, set]): Array<[string, string]> => {
			const [only] = [...set];
			return set.size === 1 && only != null ? [[name, only]] : [];
		})
		.sort(([a], [b]) => (a < b ? -1 : 1));
	propertyTypes.sort(([a], [b]) => (a < b ? -1 : 1));

	return { yieldingMethods, pluginMembers, methodReturns, propertyTypes };
}

const LUAU_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LUAU_KEYWORDS = new Set([
	"and",
	"break",
	"do",
	"else",
	"elseif",
	"end",
	"false",
	"for",
	"function",
	"if",
	"in",
	"local",
	"nil",
	"not",
	"or",
	"repeat",
	"return",
	"then",
	"true",
	"until",
	"while",
]);
const luauKey = (k: string): string =>
	LUAU_IDENT.test(k) && !LUAU_KEYWORDS.has(k) ? k : `[${JSON.stringify(k)}]`;
const luauSet = (names: string[]): string =>
	names.map((n) => `\t\t${luauKey(n)} = true,`).join("\n");
const luauMap = (entries: Array<[string, string]>): string =>
	entries.map(([k, v]) => `\t\t${luauKey(k)} = ${JSON.stringify(v)},`).join("\n");

async function fetchDump(): Promise<Dump> {
	let last: unknown;
	for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
		try {
			const response = await fetch(DUMP_URL, { signal: AbortSignal.timeout(30_000) });
			if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
			return (await response.json()) as Dump;
		} catch (error) {
			last = error;
			if (attempt < ATTEMPTS) {
				const backoff = 500 * 2 ** (attempt - 1);
				console.warn(
					`fetching the API dump failed (attempt ${attempt}/${ATTEMPTS}), retrying in ${backoff}ms`,
				);
				await new Promise((r) => setTimeout(r, backoff));
			}
		}
	}
	throw new Error(`fetching the API dump failed after ${ATTEMPTS} attempts: ${last}`);
}

function engineIsCurrent(): boolean {
	if (!existsSync(engineOut)) return false;
	const source = readFileSync(engineOut, "utf8");
	return (
		source.includes(ENGINE_STAMP) &&
		ENGINE_LISTS.every((name) => source.includes(listHeader(name)))
	);
}

export async function main(force = process.argv.includes("--force")): Promise<void> {
	if (existsSync(out) && engineIsCurrent() && !force) {
		console.log("roblox-names.json and engine.luau are present; pass --force to refetch");
		return;
	}

	const dump = await fetchDump();
	if (!Array.isArray(dump.Classes) || !Array.isArray(dump.Enums)) {
		throw new Error(
			"the API dump is missing Classes/Enums: refusing to write a truncated name list",
		);
	}

	const names = {
		datatypes: [...DATATYPES].sort(),
		classes: dump.Classes.map((cls) => cls.Name).sort(),
		enums: dump.Enums.map((enumEntry) => enumEntry.Name).sort(),
	};

	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, JSON.stringify(names, null, "\t") + "\n");
	console.log(
		`wrote ${out}: ${names.classes.length} classes, ${names.enums.length} enums, ${names.datatypes.length} datatypes`,
	);

	const engine = extractEngineTables(dump);
	const bodies: Record<(typeof ENGINE_LISTS)[number], string> = {
		yieldingMethods: luauSet(engine.yieldingMethods),
		pluginMembers: luauSet(engine.pluginMembers),
		methodReturns: luauMap(engine.methodReturns),
		propertyTypes: luauMap(engine.propertyTypes),
		datatypes: luauSet(names.datatypes),
		enums: luauSet(names.enums),
	};
	const engineSource = [
		"-- Generated by `bun run generate` from the Roblox API dump; never checked",
		"-- in (the prepare hook and CI refresh it).",
		ENGINE_STAMP,
		"return {",
		...ENGINE_LISTS.flatMap((name) => [listHeader(name), bodies[name], "\t},"]),
		"}",
		"",
	].join("\n");
	mkdirSync(dirname(engineOut), { recursive: true });
	writeFileSync(engineOut, engineSource);
	console.log(
		`wrote ${engineOut}: ${engine.yieldingMethods.length} yielding methods, ${engine.pluginMembers.length} plugin members, ${engine.methodReturns.length} method returns, ${engine.propertyTypes.length} property types`,
	);
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
	await main();
}
