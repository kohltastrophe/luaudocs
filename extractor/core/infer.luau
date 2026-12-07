--!strict
--- Conservative property type inference (literals, tables, engine methods/props, datatypes, enums, if-exprs).

local engineMod = require("./engine")
local segsMod = require("./segs")
local surfaceMod = require("./surface")
local util = require("./util")

type Seg = segsMod.Seg
local ENGINE = engineMod.lists
local LUAU_LIBS: { [string]: boolean } = { vector = true, buffer = true }
local CTOR_NAMES: { [string]: boolean } =
	{ new = true, create = true, fromstring = true, now = true, Angles = true, lookAt = true }
local CONST_NAMES: { [string]: boolean } = { identity = true, zero = true, one = true }
local PRIMITIVES: { [string]: boolean } = { boolean = true, number = true, string = true }

local infer = {}

local function ref(text: string, prefix: string?): Seg
	return segsMod.ref(if prefix ~= nil then prefix .. "." .. text else text, text, prefix)
end

local function engineSegs(text: string): { Seg }
	if PRIMITIVES[text] then
		return { text }
	end
	local inner = text:match("^{ (.+) }$")
	if inner ~= nil then
		return { "{ ", ref(inner), " }" }
	end
	local enum = text:match("^Enum%.(.+)$")
	return if enum ~= nil then { ref(enum, "Enum") } else { ref(text) }
end

local function fromStaticPath(callee: string, called: boolean): { Seg }?
	local parts = string.split(callee, ".")
	if #parts == 3 and parts[1] == "Enum" and ENGINE ~= nil and ENGINE.enums[parts[2]] then
		return { ref(parts[2], "Enum") }
	end
	if #parts ~= 2 then
		return nil
	end
	local root, member = parts[1], parts[2]
	local ok = if called then (CTOR_NAMES[member] or member:match("^[Ff]rom%u") ~= nil) else CONST_NAMES[member] == true
	if not ok then
		return nil
	end
	if LUAU_LIBS[root] then
		return { root }
	end
	return if root == "Instance" or (ENGINE ~= nil and ENGINE.datatypes[root]) then { ref(root) } else nil
end

local function scanPrecedence(text: string): (boolean, boolean)
	local n, depth, i, needsP, hasNil, partStart = #text, 0, 1, false, false, 1
	while i <= n do
		local c = text:sub(i, i)
		if c == '"' or c == "'" or c == "`" then
			i = util.closingQuote(text, i) + 1
		elseif c == "(" or c == "{" or c == "[" or c == "<" then
			depth += 1
			i += 1
		elseif c == ")" or c == "}" or c == "]" or (c == ">" and text:sub(i - 1, i - 1) ~= "-") then
			depth = math.max(0, depth - 1)
			i += 1
		elseif depth == 0 and c == "-" and text:sub(i + 1, i + 1) == ">" then
			needsP, i = true, i + 2
		elseif depth == 0 and c == "&" then
			needsP, i = true, i + 1
		elseif depth == 0 and c == "|" then
			if util.trim(text:sub(partStart, i - 1)) == "nil" then
				hasNil = true
			end
			partStart, i = i + 1, i + 1
		else
			i += 1
		end
	end
	if util.trim(text:sub(partStart)) == "nil" then
		hasNil = true
	end
	return needsP, not needsP and hasNil
end

function infer.isBoolean(list: { Seg }?): boolean
	return list ~= nil and #list == 1 and segsMod.text(list) == "boolean"
end

function infer.optional(list: { Seg }?): { Seg }?
	if list == nil or infer.isBoolean(list) then
		return list
	end
	local needsP, hasNil = scanPrecedence(segsMod.text(list))
	if hasNil then
		return list
	end
	if needsP then
		local out = table.clone(list)
		table.insert(out, 1, "(")
		table.insert(out, ")")
		table.insert(out, "?")
		return segsMod.canonical(out)
	end
	local last = list[#list]
	if type(last) == "string" and last:sub(-1) == "?" then
		return list
	end
	local out = table.clone(list)
	table.insert(out, "?")
	return segsMod.canonical(out)
end

function infer.fromServiceMember(service: string?, member: string?): { Seg }?
	if service == nil or member == nil then
		return nil
	end
	if ENGINE ~= nil then
		local propTy = ENGINE.propertyTypes[service .. "." .. member] or ENGINE.propertyTypes["Instance." .. member]
		if propTy ~= nil then
			return engineSegs(propTy)
		end
	end
	return if service == "Players" and member == "LocalPlayer" then { ref("Player") } else nil
end

function infer.fromValue(value: surfaceMod.SymValue): { Seg }?
	local unguarded, guarded = surfaceMod.unguard(value)
	if guarded then
		return infer.optional(infer.fromValue(unguarded))
	end
	if value.kind == "literal" then
		return if value.valueKind ~= nil and value.valueKind ~= "nil" then { value.valueKind } else nil
	elseif value.kind == "ipath" then
		return if value.dotted then nil else { ref("Instance") }
	elseif value.kind == "table" then
		if value.arrayItemKind ~= nil then
			return { "{ " .. value.arrayItemKind .. " }" }
		end
		return if value.metatable == nil
				and value.isEmptyLiteral
				and (value.fields == nil or #value.fields == 0)
			then { "{}" }
			else nil
	elseif value.kind ~= "opaque" then
		return nil
	end
	if value.branches ~= nil then
		local common: { Seg }?, commonText: string?, hasNil = nil, nil, false
		for _, b in value.branches do
			if b.kind == "literal" and b.valueKind == "nil" then
				hasNil = true
				continue
			end
			local ty = infer.fromValue(b)
			if ty == nil then
				return nil
			end
			local txt = segsMod.text(ty)
			if commonText == nil then
				common, commonText = ty, txt
			elseif commonText ~= txt then
				return nil
			end
		end
		return if common == nil then nil elseif hasNil then infer.optional(common) else common
	end
	if value.engineMethod ~= nil then
		local ret = if ENGINE ~= nil then ENGINE.methodReturns[value.engineMethod] else nil
		return if ret ~= nil then engineSegs(ret) else nil
	end
	if value.serviceProp ~= nil and value.service ~= nil then
		return infer.fromServiceMember(value.service, value.serviceProp)
	end
	if value.service ~= nil and value.callee == "game:GetService" then
		return { ref(value.service) }
	end
	if value.callee == nil or (value.calleeValue ~= nil and value.calleeValue.kind ~= "opaque") then
		return nil
	end
	return fromStaticPath(value.callee, value.calleeValue ~= nil)
end

return infer
