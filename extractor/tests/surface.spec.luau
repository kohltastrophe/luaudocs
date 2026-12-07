local fs = require("@std/fs")
local util = require("../core/util")
local parseMod = require("../core/parse")
local t = require("./harness")
local surface = require("../core/surface")

local eval = t.eval
local field = surface.fieldOf

local function fieldNames(sym: any): { string }
	local names = {}
	for _, f in sym.fields do
		table.insert(names, f.name)
	end
	return names
end

return function()
	t.suite("surface: module table members and classification")

	local root = eval(
		"local M = {}\n--- doc for f\nfunction M.f(x: number): string return tostring(x) end\nfunction M:g() end\nM.x = 5 -- the x constant\nM.__index = M\nreturn M"
	).result :: any
	t.eq(root.kind, "table", "returns table")
	t.eq(fieldNames(root), { "f", "g", "x" }, "field names in source order (__index excluded)")
	t.eq({
		field(root, "f").isColonMethod,
		field(root, "f").defDoc ~= nil,
		field(root, "g").isColonMethod,
		field(root, "x").value.kind,
		field(root, "x").trailingDesc,
		surface.classify(root, false),
	}, { false, true, true, "literal", "the x constant", true }, "member properties and class classification")

	local selfIdx = eval("local M = {}\nM.__index = M\nfunction M.only() end\nreturn M").result :: any
	local otherIdx = eval("local M = {}\nlocal MT = {}\nM.__index = MT\nreturn M").result :: any
	t.eq({
		surface.classify(selfIdx, false),
		fieldNames(selfIdx),
		surface.isSelfIndexing(selfIdx),
		surface.isSelfIndexing(otherIdx),
	}, { false, { "only" }, true, false }, "self-indexing alone does not classify as class")

	local explicitSelf = eval("local M = {}\nfunction M.f(self: M, n: number) end\nreturn M").result :: any
	local nonFirstSelf = eval("local M = {}\nfunction M.f(n: number, self) end\nreturn M").result :: any
	t.eq({
		surface.isSelfMethod(field(explicitSelf, "f").value.fnNode),
		surface.classify(explicitSelf, false),
		surface.isSelfMethod(field(nonFirstSelf, "f").value.fnNode),
		surface.classify(nonFirstSelf, false),
	}, { true, true, false, false }, "explicit self first parameter classification")

	t.suite("surface: literal fields, quotes, and list items")

	root = eval(table.concat({
		"local SYM = {}",
		"local M = {",
		"\t--- symbol prop",
		"\tClean = table.freeze({ type = 'Symbol' }) :: Symbol,",
		"\t['quoted-key'] = 1,",
		"\t[SYM] = 2,",
		"\t3,",
		"\tinline = function(v: boolean?) end,",
		"}",
		"return M",
	}, "\n")).result :: any
	t.eq(fieldNames(root), { "Clean", "quoted-key", "inline" }, "record + string-general keys only")
	t.eq({
		field(root, "Clean").declaredType ~= nil,
		field(root, "Clean").fieldDoc ~= nil,
		field(root, "Clean").value.kind,
		field(root, "inline").value.kind,
	}, { true, true, "table", "function" }, "cast, field doc, freeze, and inline function")

	root = eval('return { [\'"\'] = 1, ["[[x]]"] = 2 }').result :: any
	t.eq(fieldNames(root), { '"', "[[x]]" }, "quote- and long-bracket-shaped keys preserved")

	local parsed, claimIndex, trailingIndex = t.parseWithComments(
		'local M = {}\nM.presets = {\n\t--- @class Preset\n\t--- One preset.\n\t{ name = "dark" },\n}\nreturn M'
	)
	surface.evaluate(parsed, claimIndex, trailingIndex)
	t.eq(claimIndex[5] and claimIndex[5].claimed, false, "nested list item does not claim doc block")

	t.suite("surface: assignments, requires, and conditional mounts")

	root = eval("local Config\n--- Maximum retries.\nConfig = { maxRetries = 3 }\nreturn Config").result :: any
	t.eq({ root.kind, root.defDoc ~= nil }, { "table", true }, "forward-declared assignment attaches doc")

	root = eval("local a = {}\nlocal b = 1\na, b = b, a\nreturn { x = a, y = b }").result :: any
	t.eq({ field(root, "x").value.kind, field(root, "y").value.kind }, { "literal", "table" }, "parallel assignment")

	local res = eval('local State = require("./State")\nreturn { State = State, raw = State.raw }')
	root = res.result :: any
	t.eq({
		field(root, "State").value.kind,
		field(root, "raw").value.kind,
		field(root, "raw").value.path,
		res.requireLocals["State"] ~= nil,
		(eval('return require("./impl")').result :: any).kind,
	}, { "require", "import", { "raw" }, true, "require" }, "requires, imports, and passthrough")

	root = eval(table.concat({
		"local M = {}",
		'if IS_CLIENT then M.UI = require("./UI")',
		'elseif IS_SERVER then M.Net = require("./Net")',
		'else M.Fallback = require("./Fallback") end',
		"do M.Scoped = 2 end",
		"while IS_CLIENT do M.Skipped = 3 end",
		"return M",
	}, "\n")).result :: any
	t.eq(fieldNames(root), { "UI", "Net", "Fallback", "Scoped" }, "if/elseif/else and do surface; loops skipped")
	t.eq(
		{ field(root, "UI").value.kind, field(root, "Net").value.kind, field(root, "Fallback").value.kind },
		{ "require", "require", "require" },
		"branch require mounts"
	)

	root = eval("--- A function module\nlocal function go() end\nreturn go").result :: any
	t.eq(
		{ root.kind, root.defDoc ~= nil, (eval("return nil").result :: any).valueKind },
		{ "function", true, "nil" },
		"function and nil modules"
	)

	t.suite("surface: freeze, services, metatables, ipaths, and clone")

	t.eq({
		(eval("local M = { limit = 5 }\ntable.freeze(M)\nreturn M").result :: any).frozen,
		(eval("local M = { limit = 5 }\nreturn table.freeze(M)").result :: any).frozen,
		(eval("local M = { limit = 5 }\nreturn M").result :: any).frozen,
	}, { true, true, nil }, "table.freeze tracking")

	root =
		eval('local ds = game:GetService("DataStoreService")\nreturn { ds = ds, players = game.Players }').result :: any
	t.eq(
		{ field(root, "ds").value.service, field(root, "players").value.service },
		{ "DataStoreService", "Players" },
		"service names"
	)

	root = eval("local M = setmetatable({}, { __call = function() end })\nfunction M.f() end\nreturn M").result :: any
	t.eq({ root.metatable ~= nil, fieldNames(root) }, { true, { "f" } }, "setmetatable + fields")

	root = eval(
		'local Shared = script.Parent\nreturn { dep = require(Shared.Mod), found = Shared:FindFirstChild("Mod") }'
	).result :: any
	t.eq(
		{ field(root, "dep").value.kind, field(root, "found").value.segs },
		{ "require", { "Parent", "Mod" } },
		"instance require and FindFirstChild"
	)

	root = eval(
		"local Base = { a = 1 }\nlocal Copy = table.clone(Base)\nCopy.b = 2\nreturn { orig = Base, copy = Copy }"
	).result :: any
	t.eq(
		{ fieldNames(field(root, "copy").value), fieldNames(field(root, "orig").value) },
		{ { "a", "b" }, { "a" } },
		"table.clone isolates fields"
	)

	t.suite("surface: lazy require loaders, __index delegation, and typeof(require) mounts")

	-- Lazy loader functions capture `returnedRequire` from a single `return require(...)` statement,
	-- while dynamic `return require(param)` helpers stay plain functions without false require mounts.
	root = eval(table.concat({
		"local M = {}",
		"function M.server()",
		'\treturn require("@self/Server")',
		"end",
		"function M.load(mod)",
		"\treturn require(mod)",
		"end",
		"M.bad = require(unknownTarget)",
		"return M",
	}, "\n")).result :: any
	local loader = field(root, "server").value
	local dynHelper = field(root, "load").value
	local dynMount = field(root, "bad").value
	t.eq({
		loader.kind,
		loader.returnedRequire and loader.returnedRequire.requireInfo,
		dynHelper.kind,
		dynHelper.returnedRequire,
		dynMount.kind,
		dynMount.requireInfo,
	}, {
		"function",
		{ kind = "string", text = "@self/Server" },
		"function",
		nil,
		"require",
		{ kind = "dynamic" },
	}, "returnedRequire ignores dynamic helper requires while top-level dynamic require stays a mount")

	-- Non-`@class` `Proto.__index = Proto` delegates cloned fields, while `@class`-documented
	-- self-indexing metatables and `setmetatable(t, nil)` do not.
	local selfProtoEval = eval(table.concat({
		"local Proto = { shared = 1 }",
		"Proto.__index = Proto",
		"function Proto.helper() end",
		"return Proto",
	}, "\n")).result :: any
	local selfProtoMod = eval(table.concat({
		"local Proto = { shared = 1 }",
		"Proto.__index = Proto",
		"function Proto.helper() end",
		"return setmetatable({ own = 2 }, Proto)",
	}, "\n")).result :: any
	local classProtoMod = eval(table.concat({
		"--- @class Singleton",
		"local Class = { method = function() end }",
		"Class.__index = Class",
		"return setmetatable({ own = 2 }, Class)",
	}, "\n")).result :: any
	local clearedMt = eval(table.concat({
		"local Proto = { shared = 1 }",
		"Proto.__index = Proto",
		"local M = setmetatable({ own = 2 }, Proto)",
		"setmetatable(M, nil)",
		"return M",
	}, "\n")).result :: any
	t.eq(
		{
			fieldNames(selfProtoMod),
			field(selfProtoMod, "shared") ~= field(selfProtoMod.metatable, "shared"),
			fieldNames(selfProtoEval),
			fieldNames(classProtoMod),
			clearedMt.metatable,
			fieldNames(clearedMt),
		},
		{
			{ "own", "shared", "helper" },
			true,
			{ "shared", "helper" },
			{ "own" },
			nil,
			{ "own" },
		},
		"Proto.__index = Proto delegates cloned fields when undocumented, skips @class metatables, and clears on setmetatable(M, nil)"
	)

	-- `__index` delegation copies fields from a prototype table or factory function call.
	root = eval(table.concat({
		"local function make()",
		"\tlocal R = { a = 1, extra = 0 }",
		"\tfunction R.run() end",
		"\treturn R",
		"end",
		"local base = make()",
		"return table.freeze(setmetatable({ extra = 1 }, { __index = base }))",
	}, "\n")).result :: any
	t.eq(
		{ root.frozen, fieldNames(root), field(root, "extra").value.kind, field(root, "run").value.kind },
		{ true, { "extra", "a", "run" }, "literal", "function" },
		"__index factory delegation merges unshadowed prototype fields"
	)

	-- `Key: typeof(require(...))` entries on the returned table's type annotation synthesize module mounts.
	root = eval(table.concat({
		"type Z = {",
		"\t--- Submodule doc",
		'\tSub: typeof(require("@self/Sub")),',
		"\t num: number,",
		"}",
		"local api: Z = { num = 1 } :: any",
		"return api",
	}, "\n")).result :: any
	local subField = field(root, "Sub")
	t.eq(
		{ fieldNames(root), subField.value.kind, subField.value.requireInfo, subField.fieldDoc ~= nil },
		{ { "num", "Sub" }, "require", { kind = "string", text = "@self/Sub" }, true },
		"typeof(require(...)) synthesized from table type annotation"
	)

	res = eval(table.concat({
		"local Proto = { shared = 1 }",
		"local MT = {}",
		"MT.__index = Proto",
		"local M = { own = 2 }",
		"setmetatable(M :: any, MT)",
		"table.freeze(M :: any)",
		"return M",
	}, "\n"))
	root = res.result :: any
	t.eq(
		{ fieldNames(root), root.frozen },
		{ { "own", "shared" }, true },
		"cast setmetatable/freeze and MT.__index = Proto"
	)

	t.suite("surface: sample-project modules")

	local SAMPLE = util.joinPath(t.projectFixtures, "sample-project", "src")
	local function evalFile(name: string)
		return eval(fs.readFileToString(util.joinPath(SAMPLE, name)))
	end

	res = evalFile("init.luau")
	root = res.result :: any
	t.check(root.kind == "table", "Sample init.luau returns table")
	local names = fieldNames(root)
	t.eq({
		table.find(names, "Clean"),
		(table.find(names, "Color") :: number) > (table.find(names, "Clean") :: number),
		table.find(names, "new") == #names,
		surface.classify(root, false),
		root.defDoc ~= nil,
		field(root, "new").isColonMethod,
		field(root, "new").declaredType ~= nil,
	}, { 1, true, true, false, true, false, true }, "Sample init.luau surface")

	res = evalFile("State.luau")
	root = res.result :: any
	local exportedTypes = {}
	for _, ty in res.types do
		if ty.exported then
			table.insert(exportedTypes, ty.name)
		end
	end
	t.eq({
		surface.classify(root, false),
		field(root, "deferUpdates") ~= nil,
		field(root, "Connect").isColonMethod,
		field(root, "__call").isColonMethod,
		exportedTypes,
	}, { true, true, true, false, { "StateData", "State", "Stateful" } }, "State.luau surface")

	t.eq((evalFile("Interpolate.luau").result :: any).kind, "function", "Interpolate returns function")
	t.eq((evalFile("Type.luau").result :: any).valueKind, "nil", "Type returns nil")

	root = evalFile("Color.luau").result :: any
	t.eq(
		{ fieldNames(root), fieldNames(field(root, "Linear").value) },
		{ { "Linear", "Polar" }, { "fromGamma", "toGamma" } },
		"Color nested sections"
	)

	t.suite("surface: operator folding, origin sync, return docs, and factory scope")

	res = eval(table.concat({
		"local unknown = get()",
		"local M = {",
		"\tadd = 1 + 2,",
		"\tsub = 10 - 3,",
		"\tmul = 4 * 5,",
		"\tdiv = 8 / 2,",
		"\tidiv = 9 // 2,",
		"\tmod = 7 % 3,",
		"\tpow = 2 ^ 8,",
		'\tcatStr = "a" .. "b",',
		'\tcatNum = "v" .. 1,',
		"\torBool = false or true,",
		'\torStr = "a" or "b",',
		"\topaqueAdd = unknown + 1,",
		'\topaqueCat = unknown .. "x",',
		"}",
		"return M",
	}, "\n"))
	root = res.result :: any
	t.eq({
		field(root, "add").value.valueKind,
		field(root, "sub").value.valueKind,
		field(root, "mul").value.valueKind,
		field(root, "div").value.valueKind,
		field(root, "idiv").value.valueKind,
		field(root, "mod").value.valueKind,
		field(root, "pow").value.valueKind,
		field(root, "catStr").value.valueKind,
		field(root, "catNum").value.valueKind,
		field(root, "orBool").value.valueKind,
		field(root, "orStr").value.valueKind,
		field(root, "opaqueAdd").value.kind,
		field(root, "opaqueCat").value.kind,
	}, {
		"number",
		"number",
		"number",
		"number",
		"number",
		"number",
		"number",
		"string",
		"string",
		"boolean",
		"string",
		"opaque",
		"opaque",
	}, "binary arithmetic, concat, and or literal folding")

	res = eval(table.concat({
		"type Shape = { own: number }",
		"type SubShape = { x: number }",
		"local Proto = { shared = 1 }",
		"local MT = { __index = Proto }",
		"local sub = { x = 1 }",
		"local raw = { own = 2, Sub = sub :: SubShape }",
		"local M = raw :: Shape",
		"raw.Self = M",
		"raw.__index = raw",
		"setmetatable(raw, MT)",
		"table.freeze(raw)",
		"table.freeze(sub)",
		"return M",
	}, "\n"))
	root = res.result :: any
	t.eq(
		{ fieldNames(root), root.frozen, root.selfIndexing, root.metatable ~= nil, field(root, "Sub").value.frozen },
		{ { "own", "Sub", "Self", "shared" }, true, true, true, true },
		"mutations on raw and nested cast tables sync through cyclic references"
	)

	local sharedLeaf = { tag = "leaf" }
	t.eq(
		{ first = sharedLeaf, second = sharedLeaf },
		{ first = { tag = "leaf" }, second = { tag = "leaf" } },
		"harness deepEqual handles shared DAG subtrees"
	)

	local depPlain = t.parse('@[deprecated] local function f(reason: string) end -- reason = "spoof", use = "bad"')
	local depSibling = t.parse('@[deprecated { reason = "real" }, native] local function g() end -- use = "spoof"')
	t.eq({
		parseMod.extractDeprecationAttr(depPlain, depPlain.cst.root.statements[1].func),
		parseMod.extractDeprecationAttr(depSibling, depSibling.cst.root.statements[1].func),
	}, {
		{ note = nil },
		{ note = "real" },
	}, "extractDeprecationAttr clamps to attribute span without spoofing from params or trailing comments")

	local fnRet = eval("--- Callable module doc.\nreturn function(x: number): number\n\treturn x\nend").result :: any
	local tblRet = eval("--- Direct table return doc.\nreturn { a = 1 }").result :: any
	t.eq(
		{ fnRet.kind, fnRet.defDoc ~= nil, tblRet.kind, tblRet.defDoc ~= nil },
		{ "function", true, "table", true },
		"doc block on top-level return statement attaches to result.defDoc"
	)

	local factory = eval(table.concat({
		"local function makeProto()",
		"\tlocal leaked = { secret = 1 }",
		"\ttype InnerType = number",
		"\treturn { public = 2 }",
		"end",
		"local M = { own = 1 }",
		"setmetatable(M, { __index = makeProto() })",
		"return M",
	}, "\n"))
	local envCount = 0
	for _ in factory.env do
		envCount += 1
	end
	t.eq(
		{ fieldNames(factory.result), envCount, #factory.types },
		{ { "own", "public" }, 2, 0 },
		"factory body delegation does not leak locals or types into module scope"
	)

	t.suite("surface: .d.luau ambient declarations")

	local dluau = eval(table.concat({
		"declare _VERSION: string",
		"declare function print<T...>(...: T...): ()",
		"declare math: {",
		"\tpi: number,",
		"\tabs: ((x: number) -> number) & ((x: vector) -> vector),",
		"}",
		"declare Vec: {",
		"\tnew: (() -> Vec) & ((x: number, y: number) -> Vec),",
		"\tzero: Vec,",
		"}",
		"--- 2D vector class.",
		"declare class Vec extends BaseVec",
		"\tread X: number",
		"\twrite Y: number",
		"\tread [number]: number",
		"\tfunction Lerp(self, other: Vec, alpha: number): Vec",
		"\tfunction __add(self, other: Vec): Vec",
		"end",
		"declare extern type Channel with",
		"\tread Closed: boolean",
		"\tfunction Close(self): ()",
		"end",
		"declare extern type EmptyExtern with end",
	}, "\n"))
	local dluauRoot = dluau.result :: any
	local classNames = {}
	for _, cls in dluau.declaredClasses do
		table.insert(classNames, cls.name)
	end
	local vecClass = dluau.declaredClasses[2]
	t.eq({
		dluauRoot.kind,
		dluauRoot.isDeclaredRoot,
		surface.classify(dluauRoot, false),
		fieldNames(dluauRoot),
		classNames,
		vecClass.name,
		vecClass.value.defDoc ~= nil,
		fieldNames(vecClass.value),
		field(vecClass.value, "X").readonly,
		field(vecClass.value, "Y").readonly,
		field(vecClass.value, "[number]").readonly,
		surface.isSelfMethod(field(vecClass.value, "Lerp").value.fnNode),
		surface.isSelfMethod(field(vecClass.value, "__add").value.fnNode),
	}, {
		"table",
		true,
		false,
		{ "_VERSION", "print" },
		{ "math", "Vec", "Channel", "EmptyExtern" },
		"Vec",
		true,
		{ "new", "new", "zero", "X", "Y", "[number]", "Lerp", "__add" },
		true,
		false,
		true,
		true,
		true,
	}, ".d.luau declarations merge companion tables and preserve class/indexer/overload metadata")

	local dluauEdge = eval(table.concat({
		"--[=[",
		"\tdeclare ignoredBlock: string",
		"]=] -- end block",
		"declare and: boolean",
		'declare Mode: --[[ inline block ]] "dev" |',
		'\t"prod--mode"',
		"declare function repeat<",
		"\tT,",
		"\tU",
		">(",
		"\txs: { T }",
		"): { U }",
		"declare function fire(x: number)",
		'declare function kind(): "fast" | "slow"',
		"declare function makeConfig(): {",
		"\tenabled: boolean,",
		"}",
		"--- Primary Box class doc.",
		"declare class Box",
		"\tread [string]: {",
		"\t\tcount: number,",
		"\t}",
		"\tfunction end(self): ()",
		"\tfunction reset(self)",
		"end",
		"--- Secondary Box table doc.",
		"declare Box: {",
		"\tcb: (number, ...string) -> boolean,",
		"\thybrid: (() -> ()) & { tag: string },",
		"}",
		"declare class EmptyClass end",
	}, "\n"))
	local edgeRoot = dluauEdge.result :: any
	local edgeClasses = {}
	for _, cls in dluauEdge.declaredClasses do
		table.insert(edgeClasses, cls.name)
	end
	local boxClass = dluauEdge.declaredClasses[1]
	local cbFn = field(boxClass.value, "cb").value.fnNode
	t.eq(
		{
			fieldNames(edgeRoot),
			edgeClasses,
			boxClass.value.defDoc ~= nil,
			boxClass.secondaryDoc ~= nil,
			fieldNames(boxClass.value),
			field(boxClass.value, "[string]").readonly,
			field(boxClass.value, "cb").value.kind,
			cbFn.parameters[1].node.name.text,
			cbFn.vararg ~= nil,
			field(boxClass.value, "hybrid").value.kind,
			surface.isSelfMethod(field(boxClass.value, "end").value.fnNode),
			surface.isSelfMethod(field(boxClass.value, "reset").value.fnNode),
		},
		{
			{ "and", "Mode", "repeat", "fire", "kind", "makeConfig" },
			{ "Box", "EmptyClass" },
			true,
			true,
			{ "[string]", "end", "reset", "cb", "hybrid" },
			true,
			"function",
			"arg1",
			true,
			"opaque",
			true,
			true,
		},
		".d.luau normalizer handles block comments, keyword names, multi-line generics/returns/indexers, unnamed/vararg fn types, and class-first doc merging"
	)

	local dluauCont = eval(table.concat({
		"declare function unionRet(x: number)",
		'\t: "a"',
		'\t| "b"',
		"declare ArrowFn: (a: number)",
		"\t-> string",
		"declare MultiFn: ((a: number) -> string)",
		"\t& ((b: string) -> number)",
		"declare Callbacks: {",
		"\toptionalCb: ((x: number) -> ())?,",
		"\tgroupedCb: ((x: number) -> ()),",
		"}",
		"declare class MultiClass",
		"\t[",
		"\t\tstring",
		"\t]",
		"\t\t: number",
		"\t\t| boolean",
		"\tfunction Add(self, x: number): MultiClass",
		"\tfunction Add(self, v: MultiClass): MultiClass",
		"\tMix: ((self: MultiClass, a: number) -> ()) & ((self: MultiClass, b: string) -> ())",
		"end",
	}, "\n"))
	local contRoot = dluauCont.result :: any
	local cbClass = dluauCont.declaredClasses[1]
	local multiClass = dluauCont.declaredClasses[2]
	local addFn = field(multiClass.value, "Add").value.fnNode
	local mixFn = field(multiClass.value, "Mix").value.fnNode
	t.eq({
		fieldNames(contRoot),
		field(cbClass.value, "optionalCb").value.kind,
		field(cbClass.value, "optionalCb").declaredType ~= nil,
		field(cbClass.value, "groupedCb").value.kind,
		fieldNames(multiClass.value),
		addFn.overloadParams,
		mixFn.overloadParams,
	}, {
		{ "unionRet", "ArrowFn", "MultiFn", "MultiFn" },
		"opaque",
		true,
		"function",
		{ "[string]", "Add", "Add", "Mix", "Mix" },
		{ self = true, x = true, v = true },
		{ self = true, a = true, b = true },
	}, ".d.luau leading continuations (|, &, ->, :), nullable grouped callbacks, and declare class method overloads")

	-- INV-08: table.clone(Base :: any) + table.freeze(Clone) does not freeze Base
	local cloneSurf = eval(table.concat({
		"local Base = { a = 1 }",
		"local Cast = Base :: any",
		"local Clone = table.freeze(table.clone(Cast))",
		"return { Base = Base, Clone = Clone }",
	}, "\n"))
	local baseVal = field(cloneSurf.result, "Base").value
	local cloneVal = field(cloneSurf.result, "Clone").value
	t.eq(
		{ baseVal.frozen == true, cloneVal.frozen == true },
		{ false, true },
		"INV-08: table.clone clears cast origin so table.freeze on clone does not freeze original"
	)

	-- INV-12: string-keyed indexexpr assignments `M["end"] = 42`
	local idxSurf = eval('local M = {}\nM["end"] = 42\nM["a b"] = "ok"\nreturn M')
	t.eq(
		{ fieldNames(idxSurf.result), field(idxSurf.result, "end").value.valueKind },
		{ { "end", "a b" }, "number" },
		'INV-12: string-keyed indexexpr assignments (M["end"] = 42) are recorded'
	)

	-- INV-16: .d.luau extends, generic class <T>, end;, and inline block comments
	local dluauInv16 = eval(table.concat({
		"--[[ inline header ]] declare class Child<T> extends Base<T>",
		"\t--[[ inline prop ]] read value: T;",
		"\tfunction get(self): T;",
		"end;",
		"declare class Empty extends Base end;",
	}, "\n"))
	t.eq(
		{
			#dluauInv16.declaredClasses,
			dluauInv16.declaredClasses[1].name,
			fieldNames(dluauInv16.declaredClasses[1].value),
			field(dluauInv16.declaredClasses[1].value, "value").readonly,
			dluauInv16.declaredClasses[2].name,
		},
		{ 2, "Child", { "value", "get" }, true, "Empty" },
		"INV-16: .d.luau normalizer handles extends, <T>, end;, and inline --[[ ... ]] comments"
	)

	-- INV-17: @[deprecated { ... }] Luau string literal parser resists escapes & spoofing
	local depParsed = t.parse(table.concat({
		'@[deprecated { reason = "Avoid \\"old\\"; see use = \'spoof\'", use = [[newFn]] }]',
		"local function f() end",
		'@[deprecated { -- use = "comment"\n reason = "Single with use = \'fake\'" }]',
		"local function g() end",
	}, "\n"))
	local depF = parseMod.extractDeprecationAttr(depParsed, depParsed.cst.root.statements[1].func)
	local depG = parseMod.extractDeprecationAttr(depParsed, depParsed.cst.root.statements[2].func)
	t.eq(
		{ depF and depF.note, depG and depG.note },
		{ "Avoid \"old\"; see use = 'spoof' (use `newFn` instead)", "Single with use = 'fake'" },
		"INV-17: @[deprecated] parses escaped/long strings and ignores spoofed keys in strings/comments"
	)
end
