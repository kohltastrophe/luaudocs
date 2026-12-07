--!strict
--- Symbolic public-surface discovery for standard Luau and `.d.luau` modules.
--- Fixes INV-08 (`table.clone` isolation) and INV-12 (`M["key"] = v`), tracks
--- service props, `Instance.new` class returns, branch values, and call args.

local comments = require("./comments")
local parseMod = require("./parse")
local requiresMod = require("./requires")
local tagsMod = require("./tags")
local util = require("./util")

type Span = parseMod.Span
type Parsed = parseMod.Parsed
type DocBlock = comments.DocBlock

export type SymValue = {
	kind: "table" | "require" | "import" | "function" | "literal" | "opaque" | "ipath",
	fields: { SymField }?,
	fieldIndex: { [string]: number }?,
	metatable: SymValue?,
	indexTarget: SymValue?,
	origin: SymValue?,
	frozen: boolean?,
	selfIndexing: boolean?,
	isEmptyLiteral: boolean?,
	arrayItemKind: string?,
	requireInfo: requiresMod.RequireInfo?,
	base: SymValue?,
	path: { string }?,
	fnNode: any?,
	returnedRequire: SymValue?,
	valueKind: string?,
	negatedGuard: SymValue?,
	segs: { string }?,
	dotted: boolean?,
	callee: string?,
	service: string?,
	serviceProp: string?,
	engineMethod: string?,
	instanceClass: string?,
	calleeValue: SymValue?,
	callArgs: { any }?,
	branches: { SymValue }?,
	guard: SymValue?,
	guarded: SymValue?,
	castType: any?,
	annotation: any?,
	defDoc: DocBlock?,
	span: Span?,
	isDeclaredRoot: boolean?,
}
export type SymField = {
	name: string,
	value: SymValue,
	isColonMethod: boolean,
	declaredType: any?,
	readonly: boolean?,
	isDeclared: boolean?,
	branchRealm: string?,
	fieldDoc: DocBlock?,
	defDoc: DocBlock?,
	trailingDesc: string?,
	keySpan: Span,
	defSpan: Span,
}
export type TypeAliasInfo =
	{ name: string, exported: boolean, kind: "alias" | "typefunction", stat: any, doc: DocBlock? }
export type DeclaredClassInfo = { name: string, value: SymValue, secondaryDoc: DocBlock? }
export type SurfaceResult = {
	result: SymValue?,
	types: { TypeAliasInfo },
	declaredClasses: { DeclaredClassInfo }?,
	requireLocals: { [string]: SymValue },
	firstStatLine: number?,
	env: { [any]: SymValue },
}

local surface = {}
local unwrapExpr = parseMod.unwrapExpr

local OPERATOR_RESULTS: { [string]: string } = {
	["not"] = "boolean",
	["=="] = "boolean",
	["~="] = "boolean",
	["<"] = "boolean",
	["<="] = "boolean",
	[">"] = "boolean",
	[">="] = "boolean",
	["#"] = "number",
}
local ARITHMETIC_OPS: { [string]: boolean } =
	{ ["+"] = true, ["-"] = true, ["*"] = true, ["/"] = true, ["//"] = true, ["%"] = true, ["^"] = true }
local GUARD_REALM: { [string]: string } = { IsServer = "server", IsClient = "client" }

function surface.isMetamethod(name: string): boolean
	return name:sub(1, 2) == "__"
end

local function newTable(span: Span?): SymValue
	return { kind = "table", fields = {}, fieldIndex = {}, span = span }
end

local function opaque(expr: any?, callee: string?): SymValue
	return { kind = "opaque", callee = callee, span = expr and expr.location }
end

local function unguard(value: SymValue): (SymValue, boolean)
	local guarded = false
	while value.guarded ~= nil do
		value, guarded = value.guarded :: SymValue, true
	end
	return value, guarded
end
surface.unguard = unguard

local function calleePath(expr: any): string?
	expr = unwrapExpr(expr)
	if expr == nil then
		return nil
	elseif expr.tag == "global" then
		return expr.name.text
	elseif expr.tag == "local" then
		return expr.token.text
	elseif expr.tag == "indexname" then
		local base = calleePath(expr.expression)
		return if base ~= nil then base .. expr.accessor.text .. expr.index.text else nil
	end
	return nil
end
surface.calleePath = calleePath

function surface.fieldOf(sym: SymValue, name: string): SymField?
	local idx = (sym.fieldIndex :: { [string]: number })[name]
	return if idx ~= nil then (sym.fields :: { SymField })[idx] else nil
end

function surface.unwrapTableType(typeNode: any, types: { TypeAliasInfo }?): any
	typeNode = parseMod.unwrapType(typeNode)
	if
		typeNode ~= nil
		and typeNode.tag == "reference"
		and typeNode.prefix == nil
		and typeNode.name ~= nil
		and types ~= nil
	then
		for _, ty in types do
			if ty.name == typeNode.name.text and ty.stat ~= nil then
				typeNode = parseMod.unwrapType(ty.stat.type)
				break
			end
		end
	end
	return if typeNode ~= nil and typeNode.tag == "table" and typeNode.entries ~= nil then typeNode else nil
end

function surface.fnNodeFromType(fnType: any): any
	local params: { any } = {}
	for i, pair in fnType.parameters or {} do
		local p = pair.node
		if p ~= nil then
			local tok = p.name or { text = "arg" .. tostring(i), location = p.type and p.type.location }
			table.insert(params, { node = { name = tok, annotation = p.type, location = tok.location } })
		end
	end
	local va = fnType.vararg
	return {
		generics = fnType.generics,
		genericPacks = fnType.genericPacks,
		parameters = params,
		vararg = va,
		varargAnnotation = if va ~= nil and va.tag == "variadic" and va.type ~= nil then va.type else va,
		returnAnnotation = fnType.returnTypes,
		location = fnType.location,
	}
end

function surface.collectFunctionTypes(typeNode: any): { any }?
	typeNode = parseMod.unwrapGroup(typeNode)
	if typeNode == nil then
		return nil
	elseif typeNode.tag == "function" then
		return { typeNode }
	elseif typeNode.tag == "intersection" and typeNode.types ~= nil and #typeNode.types > 0 then
		local out: { any } = {}
		for _, pair in typeNode.types do
			local branch = parseMod.unwrapGroup(pair.node)
			if branch == nil or branch.tag ~= "function" then
				return nil
			end
			table.insert(out, branch)
		end
		return out
	end
	return nil
end

type Ctx = {
	parsed: Parsed,
	env: { [any]: SymValue },
	claimIndex: { [number]: DocBlock },
	trailingIndex: comments.TrailingIndex,
	types: { TypeAliasInfo },
	requireLocals: { [string]: SymValue },
	result: SymValue?,
	firstStatLine: number?,
	declRoot: SymValue?,
	declaredClasses: { DeclaredClassInfo },
	declaredClassByName: { [string]: DeclaredClassInfo },
	branchRealm: string?,
}

local evalExpr: (ctx: Ctx, expr: any) -> SymValue

local function evalRequireCall(ctx: Ctx, arg: any, span: Span?): SymValue
	local info: requiresMod.RequireInfo = { kind = "dynamic" }
	if arg ~= nil then
		if arg.tag == "string" then
			info = { kind = "string", text = arg.token.text }
		else
			local v = evalExpr(ctx, arg)
			if v.kind == "ipath" and v.segs ~= nil then
				info = { kind = "ipath", segs = v.segs }
			end
		end
	end
	return { kind = "require", requireInfo = info, span = span }
end

local function evalRequireExpr(ctx: Ctx, expr: any): SymValue?
	expr = unwrapExpr(expr, true)
	if expr ~= nil and expr.tag == "call" and calleePath(expr.func) == "require" then
		local first = expr.arguments and expr.arguments[1]
		local req = evalRequireCall(ctx, first and first.node, expr.location)
		if req.requireInfo ~= nil and req.requireInfo.kind ~= "dynamic" then
			return req
		end
	end
	return nil
end

local function newFunction(ctx: Ctx, fnNode: any, defDoc: DocBlock?, span: Span?): SymValue
	local stats = fnNode and fnNode.body and fnNode.body.statements
	local retReq: SymValue? = nil
	if
		stats ~= nil
		and #stats == 1
		and stats[1].tag == "return"
		and stats[1].expressions ~= nil
		and stats[1].expressions[1] ~= nil
	then
		retReq = evalRequireExpr(ctx, stats[1].expressions[1].node)
	end
	return { kind = "function", fnNode = fnNode, returnedRequire = retReq, defDoc = defDoc, span = span }
end

local function indexValue(base: SymValue, indexText: string, expr: any): SymValue
	if base.kind == "table" then
		local f = surface.fieldOf(base, indexText)
		return if f ~= nil then f.value else opaque(expr)
	elseif base.kind == "require" then
		return { kind = "import", base = base, path = { indexText }, span = expr.location }
	elseif base.kind == "import" or base.kind == "ipath" then
		local list = table.clone((if base.kind == "import" then base.path else base.segs) :: { string })
		table.insert(list, indexText)
		return if base.kind == "import"
			then { kind = "import", base = base.base, path = list, span = expr.location }
			else { kind = "ipath", segs = list, dotted = true, span = expr.location }
	elseif base.kind == "opaque" and base.callee == "game" then
		return { kind = "opaque", callee = "game." .. indexText, service = indexText, span = expr.location }
	elseif base.kind == "opaque" and base.service ~= nil then
		return {
			kind = "opaque",
			callee = (base.callee or base.service) .. "." .. indexText,
			service = base.service,
			serviceProp = indexText,
			span = expr.location,
		}
	elseif base.kind == "opaque" and base.callee ~= nil then
		return { kind = "opaque", callee = (base.callee :: string) .. "." .. indexText, span = expr.location }
	end
	return opaque(expr)
end

local function setField(target: SymValue, name: string, field: SymField)
	local fields, index = target.fields :: { SymField }, target.fieldIndex :: { [string]: number }
	local existing = index[name]
	if existing ~= nil then
		local prev = fields[existing]
		field.fieldDoc, field.defDoc, field.trailingDesc, field.branchRealm =
			field.fieldDoc or prev.fieldDoc,
			field.defDoc or prev.defDoc,
			field.trailingDesc or prev.trailingDesc,
			field.branchRealm or prev.branchRealm
		fields[existing] = field
	else
		table.insert(fields, field)
		index[name] = #fields
	end
end

local function setTableState(target: SymValue, apply: (t: SymValue) -> ())
	apply(target)
	if target.origin ~= nil then
		apply(target.origin)
	end
end

local function evalTable(ctx: Ctx, expr: any): SymValue
	local value = newTable(expr.location)
	value.isEmptyLiteral = #expr.entries == 0
	local itemKind: string?, readable = nil, true
	for _, entry in expr.entries do
		local ek = parseMod.entryKind(entry)
		local name: string?, keyTok: any = nil, nil
		if ek == "record" then
			name, keyTok = entry.key.text, entry.key
		elseif ek == "general" and entry.key ~= nil and entry.key.tag == "string" then
			name, keyTok = entry.key.token.text, entry.key.token
		end
		if name == nil then
			if ek ~= "list" or unwrapExpr(entry.value).tag == "table" then
				readable = false
			elseif readable then
				local item = evalExpr(ctx, entry.value)
				local kind = if item.kind == "literal" and item.valueKind ~= "nil" then item.valueKind else nil
				readable = kind ~= nil and (itemKind == nil or itemKind == kind)
				itemKind = kind or itemKind
			end
			continue
		end
		readable = false
		local fieldDoc = comments.claim(ctx.claimIndex, keyTok.location.beginLine)
		local fieldValue = evalExpr(ctx, entry.value)
		local rhsNode = unwrapExpr(entry.value)
		setField(value, name :: string, {
			name = name :: string,
			value = fieldValue,
			isColonMethod = false,
			declaredType = if rhsNode ~= nil and rhsNode.tag == "cast" then rhsNode.annotation else nil,
			fieldDoc = fieldDoc,
			trailingDesc = comments.trailingText(ctx.trailingIndex, keyTok.location.beginLine),
			keySpan = keyTok.location,
			defSpan = entry.value.location or keyTok.location,
		})
	end
	if readable and itemKind ~= nil then
		value.arrayItemKind = itemKind
	end
	return value
end

local function evalConditionalExpr(ctx: Ctx, expr: any): SymValue
	local thenVal, elseVal, elseifs = evalExpr(ctx, expr.thenExpr), evalExpr(ctx, expr.elseExpr), expr.elseifs or {}
	if
		#elseifs == 0
		and elseVal.kind == "literal"
		and elseVal.valueKind == "nil"
		and not (thenVal.kind == "literal" and thenVal.valueKind == "nil")
	then
		local res = opaque(expr)
		res.guard, res.guarded = evalExpr(ctx, expr.condition), thenVal
		return res
	end
	local branches: { SymValue } = { thenVal }
	for _, b in elseifs do
		table.insert(branches, evalExpr(ctx, b.thenExpr))
	end
	table.insert(branches, elseVal)
	if thenVal.kind == "literal" and thenVal.valueKind ~= "nil" then
		local same = true
		for i = 2, #branches do
			if branches[i].kind ~= "literal" or branches[i].valueKind ~= thenVal.valueKind then
				same = false
				break
			end
		end
		if same then
			return { kind = "literal", valueKind = thenVal.valueKind, span = expr.location }
		end
	end
	local res = opaque(expr)
	res.branches = branches
	return res
end

local function evalOperatorExpr(ctx: Ctx, expr: any): SymValue
	local op = expr.operator.text
	if op == "and" then
		local res = opaque(expr)
		res.guard, res.guarded = evalExpr(ctx, expr.lhsOperand), evalExpr(ctx, expr.rhsOperand)
		return res
	elseif expr.tag == "unary" then
		local operand = evalExpr(ctx, expr.operand)
		if op == "-" then
			return if operand.kind == "literal" and operand.valueKind == "number"
				then { kind = "literal", valueKind = "number", span = expr.location }
				else opaque(expr)
		elseif op == "not" then
			return {
				kind = "literal",
				valueKind = "boolean",
				negatedGuard = if operand.engineMethod ~= nil and GUARD_REALM[operand.engineMethod] ~= nil
					then operand
					else nil,
				span = expr.location,
			}
		end
	elseif expr.tag == "binary" and (ARITHMETIC_OPS[op] or op == ".." or op == "or") then
		local lhs, rhs = evalExpr(ctx, expr.lhsOperand), evalExpr(ctx, expr.rhsOperand)
		if lhs.kind == "literal" and rhs.kind == "literal" then
			local lk, rk = lhs.valueKind, rhs.valueKind
			if ARITHMETIC_OPS[op] and lk == "number" and rk == "number" then
				return { kind = "literal", valueKind = "number", span = expr.location }
			elseif op == ".." and (lk == "string" or lk == "number") and (rk == "string" or rk == "number") then
				return { kind = "literal", valueKind = "string", span = expr.location }
			elseif op == "or" and lk ~= nil and lk ~= "nil" and rk == lk then
				return { kind = "literal", valueKind = lk, span = expr.location }
			end
		end
		return opaque(expr)
	end
	local vk = OPERATOR_RESULTS[op]
	return if vk ~= nil then { kind = "literal", valueKind = vk, span = expr.location } else opaque(expr)
end

local function evalCallExpr(ctx: Ctx, expr: any): SymValue
	local callee, args = calleePath(expr.func), {} :: { any }
	for _, pair in expr.arguments do
		table.insert(args, pair.node)
	end
	if callee == "require" then
		return evalRequireCall(ctx, args[1], expr.location)
	elseif callee == "setmetatable" then
		local target = evalExpr(ctx, args[1])
		if target.kind == "table" then
			local rawMt = if args[2] ~= nil then evalExpr(ctx, args[2]) else nil
			local mt = if rawMt ~= nil and not (rawMt.kind == "literal" and rawMt.valueKind == "nil")
				then rawMt
				else nil
			setTableState(target, function(t)
				t.metatable = mt
			end)
		end
		return target
	elseif callee == "table.freeze" then
		local target = evalExpr(ctx, args[1])
		if target.kind == "table" then
			setTableState(target, function(t)
				t.frozen = true
			end)
		end
		return target
	elseif callee == "game:GetService" and args[1] ~= nil and args[1].tag == "string" then
		return { kind = "opaque", callee = callee, service = args[1].token.text, span = expr.location }
	elseif callee == "table.clone" then
		local original = evalExpr(ctx, args[1])
		if original.kind == "table" then
			local copy = table.clone(original)
			copy.fields, copy.fieldIndex, copy.span =
				table.clone(original.fields :: { SymField }),
				table.clone(original.fieldIndex :: { [string]: number }),
				expr.location
			copy.origin, copy.castType, copy.annotation, copy.frozen = nil, nil, nil, nil
			return copy
		end
		return original
	end

	local calleeValue: SymValue? = nil
	local func = unwrapExpr(expr.func)
	if func ~= nil and func.tag == "indexname" then
		local method, base = func.index.text, unguard(evalExpr(ctx, func.expression))
		if func.accessor.text == ":" then
			if
				(method == "WaitForChild" or method == "FindFirstChild")
				and base.kind == "ipath"
				and args[1] ~= nil
				and args[1].tag == "string"
			then
				local segs = table.clone(base.segs :: { string })
				table.insert(segs, args[1].token.text)
				return { kind = "ipath", segs = segs, dotted = base.dotted, span = expr.location }
			elseif base.kind == "ipath" or base.service ~= nil or base.callee == "game" then
				return { kind = "opaque", callee = callee, engineMethod = method, span = expr.location }
			end
		end
		calleeValue = indexValue(base, method, func)
	elseif func ~= nil then
		calleeValue = evalExpr(ctx, func)
	end
	local res = opaque(expr, callee)
	res.calleeValue = calleeValue
	if #args > 0 then
		res.callArgs = args
		if callee == "Instance.new" and args[1].tag == "string" then
			res.instanceClass = args[1].token.text
		end
	end
	return res
end

evalExpr = function(ctx: Ctx, expr: any): SymValue
	if expr == nil then
		return opaque(nil)
	end
	local tag = expr.tag
	if tag == "table" then
		return evalTable(ctx, expr)
	elseif tag == "local" then
		return ctx.env[expr["local"]] or opaque(expr)
	elseif tag == "global" then
		return if expr.name.text == "script"
			then { kind = "ipath", segs = {}, span = expr.location }
			else opaque(expr, expr.name.text)
	elseif tag == "string" or tag == "interpolatedstring" or tag == "number" or tag == "boolean" or tag == "nil" then
		return {
			kind = "literal",
			valueKind = if tag == "interpolatedstring" then "string" else tag,
			span = expr.location,
		}
	elseif tag == "conditional" then
		return evalConditionalExpr(ctx, expr)
	elseif tag == "unary" or tag == "binary" then
		return evalOperatorExpr(ctx, expr)
	elseif tag == "group" or tag == "instantiate" then
		return evalExpr(ctx, expr.expression or expr.expr)
	elseif tag == "cast" then
		local inner = evalExpr(ctx, expr.operand)
		local wrapped = table.clone(inner)
		wrapped.origin, wrapped.castType = inner.origin or inner, expr.annotation
		return wrapped
	elseif tag == "function" then
		return newFunction(ctx, expr, nil, expr.location)
	elseif tag == "indexname" then
		return indexValue(unguard(evalExpr(ctx, expr.expression)), expr.index.text, expr)
	elseif tag == "index" or tag == "indexexpr" then
		local keyExpr = unwrapExpr(expr.index, true)
		if keyExpr ~= nil and keyExpr.tag == "string" then
			return indexValue(unguard(evalExpr(ctx, expr.expression)), keyExpr.token.text, expr)
		end
		return opaque(expr)
	elseif tag == "call" then
		return evalCallExpr(ctx, expr)
	end
	return opaque(expr)
end

local function isRebindExpr(node: any): boolean
	node = unwrapExpr(node)
	return node ~= nil and (node.tag == "local" or node.tag == "indexname")
end

--- Resolves `T.k`, `T:k`, or string-keyed `T["k"]` (INV-12).
local function resolveAssignTarget(ctx: Ctx, lhs: any): (SymValue?, string?, string?, Span?)
	if lhs ~= nil and lhs.tag == "indexname" then
		local base = unguard(evalExpr(ctx, lhs.expression))
		if base.kind == "table" then
			return base, lhs.index.text, lhs.accessor.text, lhs.index.location
		end
	elseif lhs ~= nil and (lhs.tag == "index" or lhs.tag == "indexexpr") then
		local keyExpr = unwrapExpr(lhs.index, true)
		local base = if keyExpr ~= nil and keyExpr.tag == "string" then unguard(evalExpr(ctx, lhs.expression)) else nil
		if base ~= nil and base.kind == "table" then
			return base, keyExpr.token.text, ".", keyExpr.token.location or lhs.location
		end
	end
	return nil, nil, nil, nil
end

local function bindLocal(ctx: Ctx, cstLocal: any, value: SymValue, doc: DocBlock?, isFirst: boolean)
	if isFirst and doc ~= nil and value.defDoc == nil then
		value.defDoc = doc
	end
	ctx.env[cstLocal] = value
	if value.kind == "require" then
		ctx.requireLocals[cstLocal.name.text] = value
	end
end

local function syncOrigin(sym: SymValue?, seenOpt: { [SymValue]: boolean }?)
	local seen = seenOpt or {}
	if sym == nil or seen[sym] then
		return
	end
	seen[sym] = true
	syncOrigin(sym.guarded, seen)
	if sym.kind ~= "table" then
		return
	end
	if sym.origin ~= nil then
		local o = sym.origin
		sym.metatable, sym.frozen, sym.selfIndexing, sym.indexTarget =
			sym.metatable or o.metatable,
			sym.frozen or o.frozen,
			sym.selfIndexing or o.selfIndexing,
			sym.indexTarget or o.indexTarget
	end
	for _, f in sym.fields or {} do
		syncOrigin(f.value, seen)
	end
	syncOrigin(sym.metatable, seen)
	syncOrigin(sym.indexTarget, seen)
end

local function isOrphanClassProto(ctx: Ctx, result: SymValue, mt: SymValue): boolean
	if mt.defDoc ~= nil and tagsMod.className(tagsMod.parseBlock(mt.defDoc)) ~= nil then
		return true
	end
	for _, ty in ctx.types do
		local cl = if ty.stat ~= nil then parseMod.setmetatableTypeClassLocal(ty.stat.type) else nil
		if cl ~= nil and ctx.env[cl] ~= nil and ctx.env[cl].fields == mt.fields then
			return true
		end
	end
	local seen: { [SymValue]: boolean } = {}
	local function hasCtor(sym: SymValue): boolean
		if sym.kind ~= "table" or seen[sym] then
			return false
		end
		seen[sym] = true
		for _, f in (sym.fields or {}) :: { SymField } do
			if f.value.kind == "function" then
				local cl = parseMod.constructedClassLocal(f.value.fnNode)
				if cl ~= nil and ctx.env[cl] ~= nil and ctx.env[cl].fields == mt.fields then
					return true
				end
			elseif f.value.kind == "table" and hasCtor(f.value) then
				return true
			end
		end
		return false
	end
	return hasCtor(result)
end

local function postProcessResult(ctx: Ctx, result: SymValue, evalFactoryBody: (statements: any) -> SymValue?)
	local mt = result.metatable
	if mt ~= nil and mt.kind == "table" then
		local idxField = surface.fieldOf(mt, "__index")
		local proto: SymValue? = if idxField ~= nil
			then idxField.value
			elseif mt.indexTarget ~= nil then mt.indexTarget
			elseif mt.selfIndexing and not isOrphanClassProto(ctx, result, mt) then mt
			else nil
		if
			proto ~= nil
			and proto.kind == "opaque"
			and proto.calleeValue ~= nil
			and proto.calleeValue.kind == "function"
			and proto.calleeValue.fnNode
			and proto.calleeValue.fnNode.body
		then
			proto = evalFactoryBody(proto.calleeValue.fnNode.body.statements) or proto
		end
		if proto ~= nil and proto.kind == "table" and proto.fields ~= result.fields then
			for _, f in proto.fields :: { SymField } do
				if not surface.isMetamethod(f.name) and surface.fieldOf(result, f.name) == nil then
					setField(result, f.name, table.clone(f))
				end
			end
		end
	end
	local ann = surface.unwrapTableType(result.annotation or result.castType, ctx.types)
	for _, entry in (if ann ~= nil then ann.entries else {}) do
		if parseMod.isTypeProperty(entry) and entry.key ~= nil and surface.fieldOf(result, entry.key.text) == nil then
			local vt = parseMod.unwrapType(entry.value)
			local reqSym = if vt ~= nil and vt.tag == "typeof"
				then evalRequireExpr(ctx, vt.expression or vt.expr)
				else nil
			if reqSym ~= nil then
				setField(result, entry.key.text, {
					name = entry.key.text,
					value = reqSym,
					isColonMethod = false,
					fieldDoc = comments.claim(ctx.claimIndex, entry.key.location.beginLine),
					keySpan = entry.key.location,
					defSpan = entry.location or entry.key.location,
				})
			end
		end
	end
end

-- `.d.luau` ambient declaration ingestion.

local function ensureDeclRoot(ctx: Ctx, span: Span?): SymValue
	if ctx.declRoot == nil then
		local root = newTable(span)
		root.isDeclaredRoot = true
		ctx.declRoot = root
	end
	return ctx.declRoot :: SymValue
end

local function ensureDeclaredClass(ctx: Ctx, name: string, span: Span?, doc: DocBlock?, isClassBlock: boolean): SymValue
	local info = ctx.declaredClassByName[name]
	if info == nil then
		local sym = newTable(span)
		sym.selfIndexing, sym.defDoc = true, doc
		local created: DeclaredClassInfo = { name = name, value = sym, secondaryDoc = nil }
		ctx.declaredClassByName[name] = created
		table.insert(ctx.declaredClasses, created)
		return sym
	end
	if isClassBlock and span ~= nil then
		info.value.span = span
	end
	if doc ~= nil then
		if info.value.defDoc == nil then
			info.value.defDoc = doc
		elseif isClassBlock then
			info.secondaryDoc, info.value.defDoc = info.value.defDoc, doc
		else
			info.secondaryDoc = info.secondaryDoc or doc
		end
	end
	return info.value
end

local function sliceIndexerKey(parsed: Parsed, keyNode: any): string
	local span = parseMod.typeSpan(keyNode)
	return if span == nil
		then "[unknown]"
		else "[" .. util.trim((parseMod.sliceSpan(parsed, span):gsub("%s+", " "))) .. "]"
end

local function recordFnParamNames(fnNode: any, dest: { [string]: boolean })
	for _, pair in (fnNode and fnNode.parameters) or {} do
		if pair.node ~= nil and pair.node.name ~= nil and pair.node.name.text ~= nil then
			dest[pair.node.name.text] = true
		end
	end
end

local function addDeclaredFn(
	ctx: Ctx,
	target: SymValue,
	name: string,
	fnNode: any,
	doc: DocBlock?,
	trail: string?,
	keySpan: Span,
	defSpan: Span,
	isTableEntry: boolean?
)
	local fields, index = target.fields :: { SymField }, target.fieldIndex :: { [string]: number }
	local firstField = if index[name] ~= nil then fields[index[name]] else nil
	if firstField ~= nil and firstField.value.kind == "function" and firstField.value.fnNode ~= nil then
		local firstFn = firstField.value.fnNode
		if table.isfrozen(firstFn) then
			firstFn = table.clone(firstFn)
			firstField.value.fnNode = firstFn
		end
		if table.isfrozen(fnNode) then
			fnNode = table.clone(fnNode)
		end
		local shared: { [string]: boolean } = firstFn.overloadParams or {}
		if firstFn.overloadParams == nil then
			recordFnParamNames(firstFn, shared)
			firstFn.overloadParams = shared
		end
		if fnNode.overloadParams ~= nil and fnNode.overloadParams ~= shared then
			for pn in fnNode.overloadParams do
				shared[pn] = true
			end
		end
		recordFnParamNames(fnNode, shared)
		fnNode.overloadParams = shared
		if doc == nil then
			fnNode.isSecondaryOverload = true
		end
	end
	local field: SymField = {
		name = name,
		value = newFunction(ctx, fnNode, doc, defSpan),
		isColonMethod = false,
		fieldDoc = if isTableEntry then doc else nil,
		defDoc = if isTableEntry then nil else doc,
		trailingDesc = trail,
		keySpan = keySpan,
		defSpan = defSpan,
		isDeclared = true,
	}
	if firstField ~= nil and firstField.value.kind == "function" then
		table.insert(fields, field)
	else
		setField(target, name, field)
	end
end

local function addDeclaredTypedMember(
	ctx: Ctx,
	target: SymValue,
	name: string,
	typeNode: any,
	readonly: boolean?,
	doc: DocBlock?,
	trail: string?,
	keySpan: Span,
	defSpan: Span,
	isTableEntry: boolean?
)
	local fnTypes = surface.collectFunctionTypes(typeNode)
	if fnTypes ~= nil then
		local fnNodes, overloadParams: { [string]: boolean }? = {} :: { any }, if #fnTypes > 1 then {} else nil
		for _, ft in fnTypes do
			local fnNode = surface.fnNodeFromType(ft)
			table.insert(fnNodes, fnNode)
			if overloadParams ~= nil then
				recordFnParamNames(fnNode, overloadParams)
			end
		end
		for i, fnNode in fnNodes do
			fnNode.overloadParams, fnNode.isSecondaryOverload = overloadParams, i > 1
			addDeclaredFn(
				ctx,
				target,
				name,
				fnNode,
				doc,
				if i == 1 then trail else nil,
				keySpan,
				fnTypes[i].location or defSpan,
				isTableEntry
			)
		end
	else
		setField(target, name, {
			name = name,
			value = opaque(nil),
			isColonMethod = false,
			declaredType = typeNode,
			readonly = readonly,
			fieldDoc = doc,
			trailingDesc = trail,
			keySpan = keySpan,
			defSpan = defSpan,
			isDeclared = true,
		})
	end
end

local function processDeclaredTopLevel(ctx: Ctx, stat: any): boolean
	local decls = ctx.parsed.decls
	if decls == nil then
		return false
	end
	local tag, statLine = stat.tag, stat.location.beginLine
	local fnLine = if stat.name ~= nil and stat.name.location ~= nil then stat.name.location.beginLine else statLine
	local fnMeta = decls.functions[statLine] or decls.functions[fnLine]

	if tag == "do" and decls.classes[statLine] ~= nil then
		local classSym = ensureDeclaredClass(
			ctx,
			decls.classes[statLine].name,
			stat.location,
			comments.claim(ctx.claimIndex, statLine),
			true
		)
		for _, inner in (stat.body and stat.body.statements) or {} do
			local il = inner.location.beginLine
			local ifl = if inner.name ~= nil and inner.name.location ~= nil then inner.name.location.beginLine else il
			local iDoc = comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(inner))
			local iTrail = comments.trailingText(ctx.trailingIndex, inner.location.endLine)
			local mMeta, pMeta, xMeta =
				decls.classMethods[il] or decls.classMethods[ifl], decls.classProps[il], decls.classIndexers[il]
			if inner.tag == "function" and mMeta ~= nil then
				addDeclaredFn(
					ctx,
					classSym,
					mMeta.name,
					inner.func,
					iDoc,
					iTrail,
					inner.location,
					inner.location,
					false
				)
			elseif inner.tag == "typealias" and pMeta ~= nil then
				addDeclaredTypedMember(
					ctx,
					classSym,
					pMeta.name,
					inner.type,
					pMeta.readonly,
					iDoc,
					iTrail,
					inner.location,
					inner.location,
					false
				)
			elseif inner.tag == "typealias" and xMeta ~= nil then
				local entry = inner.type and inner.type.entries and inner.type.entries[1]
				if entry ~= nil and entry.key ~= nil then
					addDeclaredTypedMember(
						ctx,
						classSym,
						sliceIndexerKey(ctx.parsed, entry.key),
						entry.value,
						xMeta.readonly,
						iDoc,
						iTrail,
						inner.location,
						inner.location,
						false
					)
				end
			end
		end
		return true
	elseif tag == "localfunction" and fnMeta ~= nil then
		addDeclaredFn(
			ctx,
			ensureDeclRoot(ctx, stat.location),
			fnMeta.name,
			stat.func,
			comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat)),
			comments.trailingText(ctx.trailingIndex, stat.location.endLine),
			stat.location,
			stat.location,
			false
		)
		return true
	elseif tag == "local" and decls.globals[statLine] ~= nil then
		local gMeta, doc = decls.globals[statLine], comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat))
		local typeNode = stat.variables
			and stat.variables[1]
			and stat.variables[1].node
			and stat.variables[1].node.annotation
		local unwrapped = parseMod.unwrapType(typeNode)
		if unwrapped ~= nil and unwrapped.tag == "table" and unwrapped.entries ~= nil and #unwrapped.entries > 0 then
			local classSym = ensureDeclaredClass(ctx, gMeta.name, stat.location, doc, false)
			for _, entry in unwrapped.entries do
				local head = entry.access or entry.key or entry.indexerOpen
				local eLine = if head ~= nil and head.location ~= nil then head.location.beginLine else nil
				local vEnd = if entry.value ~= nil and entry.value.location ~= nil
					then entry.value.location.endLine
					else eLine
				local eDoc, eTrail =
					if eLine ~= nil then comments.claim(ctx.claimIndex, eLine) else nil,
					if vEnd ~= nil then comments.trailingText(ctx.trailingIndex, vEnd) else nil
				local isRead = entry.access ~= nil and entry.access.text == "read"
				if parseMod.isTypeProperty(entry) and entry.key ~= nil then
					addDeclaredTypedMember(
						ctx,
						classSym,
						entry.key.text,
						entry.value,
						isRead,
						eDoc,
						eTrail,
						entry.key.location,
						(entry.value and entry.value.location) or entry.key.location,
						true
					)
				elseif parseMod.isTypeIndexer(entry) and entry.key ~= nil then
					local sp = entry.location or entry.key.location
					addDeclaredTypedMember(
						ctx,
						classSym,
						sliceIndexerKey(ctx.parsed, entry.key),
						entry.value,
						isRead,
						eDoc,
						eTrail,
						sp,
						(entry.value and entry.value.location) or sp,
						true
					)
				end
			end
		else
			addDeclaredTypedMember(
				ctx,
				ensureDeclRoot(ctx, stat.location),
				gMeta.name,
				typeNode,
				nil,
				doc,
				comments.trailingText(ctx.trailingIndex, stat.location.endLine),
				stat.location,
				stat.location,
				false
			)
		end
		return true
	end
	return false
end

local function branchRealmOf(ctx: Ctx, condExpr: any): string?
	local v = evalExpr(ctx, condExpr)
	if v.engineMethod ~= nil and GUARD_REALM[v.engineMethod] ~= nil then
		return GUARD_REALM[v.engineMethod]
	elseif
		v.negatedGuard ~= nil
		and v.negatedGuard.engineMethod ~= nil
		and GUARD_REALM[v.negatedGuard.engineMethod] ~= nil
	then
		return if GUARD_REALM[v.negatedGuard.engineMethod] == "server" then "client" else "server"
	end
	return nil
end

local processStatements: (ctx: Ctx, stats: any, topLevel: boolean) -> ()

local function processStatement(ctx: Ctx, stat: any, topLevel: boolean)
	local tag = stat.tag
	if ctx.firstStatLine == nil then
		ctx.firstStatLine = parseMod.effectiveStartLine(stat)
	end
	if topLevel and processDeclaredTopLevel(ctx, stat) then
		return
	elseif tag == "local" then
		local doc, values = comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat)), stat.values or {}
		for i, varPair in stat.variables do
			local cstLocal, valuePair = varPair.node, values[i]
			local value = if valuePair ~= nil then evalExpr(ctx, valuePair.node) else opaque(nil)
			if
				cstLocal.annotation ~= nil
				and value.annotation == nil
				and not isRebindExpr(if valuePair ~= nil then valuePair.node else nil)
			then
				value.annotation = cstLocal.annotation
			end
			value.span = value.span or stat.location
			bindLocal(ctx, cstLocal, value, doc, i == 1)
		end
	elseif tag == "localfunction" then
		ctx.env[stat.name] = newFunction(
			ctx,
			stat.func,
			comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat)),
			stat.location
		)
	elseif tag == "function" then
		local doc, nameExpr = comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat)), stat.name
		if nameExpr ~= nil and nameExpr.tag == "indexname" then
			local target, fieldName, accessor, keySpan = resolveAssignTarget(ctx, nameExpr)
			if target ~= nil and fieldName ~= nil then
				setField(target, fieldName, {
					name = fieldName,
					value = newFunction(ctx, stat.func, nil, stat.location),
					isColonMethod = accessor == ":",
					branchRealm = ctx.branchRealm,
					defDoc = doc,
					keySpan = keySpan or stat.location,
					defSpan = stat.location,
				})
			end
		elseif nameExpr ~= nil and nameExpr.tag == "local" then
			ctx.env[nameExpr["local"]] = newFunction(ctx, stat.func, doc, stat.location)
		end
	elseif tag == "assign" then
		local doc, values, rhsValues =
			comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat)), stat.values or {}, {} :: { SymValue }
		for i in stat.variables do
			rhsValues[i] = if values[i] ~= nil then evalExpr(ctx, values[i].node) else opaque(nil)
		end
		for i, varPair in stat.variables do
			local lhs, rhs = varPair.node, rhsValues[i]
			if lhs.tag == "local" then
				bindLocal(ctx, lhs["local"], rhs, doc, i == 1)
				continue
			end
			local target, fieldName, _, keySpan = resolveAssignTarget(ctx, lhs)
			if target == nil or fieldName == nil then
				continue
			elseif fieldName == "__index" then
				if rhs.kind == "table" and rhs.fields == target.fields then
					setTableState(target, function(t)
						t.selfIndexing = true
					end)
				elseif rhs.kind == "table" or rhs.kind == "opaque" then
					setTableState(target, function(t)
						t.indexTarget = rhs
					end)
				end
			else
				local rhsNode: any = if values[i] ~= nil then unwrapExpr(values[i].node) else nil
				local span = keySpan or stat.location
				setField(target, fieldName, {
					name = fieldName,
					value = rhs,
					isColonMethod = false,
					declaredType = if rhsNode ~= nil and rhsNode.tag == "cast" then rhsNode.annotation else nil,
					branchRealm = ctx.branchRealm,
					defDoc = if i == 1 then doc else nil,
					trailingDesc = comments.trailingText(ctx.trailingIndex, span.beginLine),
					keySpan = span,
					defSpan = stat.location,
				})
			end
		end
	elseif tag == "typealias" or tag == "typefunction" then
		table.insert(ctx.types, {
			name = stat.name.text,
			exported = stat.export ~= nil,
			kind = if tag == "typealias" then "alias" else "typefunction",
			stat = stat,
			doc = comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat)),
		})
	elseif tag == "return" and topLevel then
		local firstNode = if stat.expressions ~= nil and stat.expressions[1] ~= nil
			then stat.expressions[1].node
			else nil
		local doc = if firstNode ~= nil and not isRebindExpr(firstNode)
			then comments.claim(ctx.claimIndex, parseMod.effectiveStartLine(stat))
			else nil
		local res: SymValue = if firstNode ~= nil
			then evalExpr(ctx, firstNode)
			else { kind = "literal", valueKind = "nil", span = stat.location }
		res.defDoc = res.defDoc or doc
		ctx.result = res
	elseif tag == "expression" then
		evalExpr(ctx, stat.expression)
	elseif tag == "conditional" then
		local prev = ctx.branchRealm
		local function runBranch(cond: any?, block: any?)
			if block == nil then
				return
			end
			local r = if cond ~= nil and prev == nil then branchRealmOf(ctx, cond) else nil
			ctx.branchRealm = r or prev
			processStatements(ctx, block.statements, false)
			ctx.branchRealm = prev
		end
		runBranch(stat.condition, stat.thenBlock)
		for _, b in stat.elseifs or {} do
			runBranch(b.condition, b.thenBlock)
		end
		runBranch(nil, stat.elseBlock)
	elseif tag == "do" and stat.body ~= nil then
		processStatements(ctx, stat.body.statements, false)
	end
end

processStatements = function(ctx: Ctx, stats: any, topLevel: boolean)
	for _, stat in stats or {} do
		processStatement(ctx, stat, topLevel)
	end
end

function surface.evaluate(
	parsed: Parsed,
	claimIndex: { [number]: DocBlock },
	trailingIndex: comments.TrailingIndex
): SurfaceResult
	local ctx: Ctx = {
		parsed = parsed,
		env = {},
		claimIndex = claimIndex,
		trailingIndex = trailingIndex,
		types = {},
		requireLocals = {},
		result = nil,
		firstStatLine = nil,
		declRoot = nil,
		declaredClasses = {},
		declaredClassByName = {},
		branchRealm = nil,
	}
	processStatements(ctx, parsed.cst.root.statements, true)
	local synced: { [SymValue]: boolean } = {}
	syncOrigin(ctx.result, synced)
	for _, sym in ctx.env do
		syncOrigin(sym, synced)
	end
	if ctx.result ~= nil and ctx.result.kind == "table" then
		postProcessResult(ctx, ctx.result, function(statements: any): SymValue?
			local sRes, sEnv, sReq, sTypes = ctx.result, ctx.env, ctx.requireLocals, ctx.types
			ctx.result, ctx.env, ctx.requireLocals, ctx.types =
				nil, table.clone(sEnv), table.clone(sReq), table.clone(sTypes)
			processStatements(ctx, statements, true)
			local evaluated = ctx.result
			syncOrigin(evaluated)
			ctx.result, ctx.env, ctx.requireLocals, ctx.types = sRes, sEnv, sReq, sTypes
			return evaluated
		end)
	end
	return {
		result = ctx.result or ctx.declRoot,
		types = ctx.types,
		declaredClasses = if #ctx.declaredClasses > 0 then ctx.declaredClasses else nil,
		requireLocals = ctx.requireLocals,
		firstStatLine = ctx.firstStatLine,
		env = ctx.env,
	}
end

function surface.isSelfMethod(fnNode: any): boolean
	local first = fnNode ~= nil and fnNode.parameters ~= nil and fnNode.parameters[1]
	return first and first.node ~= nil and first.node.name ~= nil and first.node.name.text == "self"
end

function surface.classify(sym: SymValue, hasClassTag: boolean): boolean
	if sym.kind ~= "table" or (sym.isDeclaredRoot and not hasClassTag) then
		return false
	elseif hasClassTag then
		return true
	end
	for _, f in sym.fields or {} do
		if
			f.isColonMethod
			or (
				f.value.kind == "function"
				and not surface.isMetamethod(f.name)
				and surface.isSelfMethod(f.value.fnNode)
			)
		then
			return true
		end
	end
	return false
end

function surface.isSelfIndexing(sym: SymValue): boolean
	return sym.kind == "table" and sym.selfIndexing == true
end

return surface
