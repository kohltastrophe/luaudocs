--!strict
--- Deterministic JSON serializer with sorted object keys. Preserves `__`-prefixed user keys (INV-09).

local util = require("./util")
local emit = {}

local RECORDS: { [any]: boolean } = setmetatable({}, { __mode = "k" }) :: any
local quotedKeys: { [string]: string } = {}

local function quotedKey(k: any): string
	local s = tostring(k)
	local cached = quotedKeys[s]
	if cached == nil then
		cached = '"' .. util.escapeString(s) .. '"'
		quotedKeys[s] = cached
	end
	return cached
end

function emit.record(t: { [any]: any }): { [any]: any }
	RECORDS[t] = true
	return t
end

function emit.isRecord(t: any): boolean
	return type(t) == "table" and RECORDS[t] == true
end

local function isArray(t: { [any]: any }): boolean
	if RECORDS[t] then
		return false
	end
	local n, count = #t, 0
	for k in t do
		if type(k) ~= "number" or k < 1 or k > n or k % 1 ~= 0 then
			return false
		end
		count += 1
	end
	return count == n
end

local function isLeafObject(t: { [any]: any }, keys: { any }): boolean
	for _, k in keys do
		local v = t[k]
		if type(v) == "table" then
			for ik in v do
				if type(ik) == "string" or type(ik) == "number" then
					return false
				end
			end
		end
	end
	return true
end

local function encodeNumber(v: number): string
	if v ~= v or v == math.huge or v == -math.huge then
		return "null"
	end
	if v == 0 then
		return "0"
	end
	return if v % 1 == 0 and math.abs(v) < 2 ^ 53 then string.format("%d", v) else string.format("%.17g", v)
end

local encodeValue: (value: any, pretty: boolean, indent: string, out: { string }) -> ()

local function encodeTable(value: { [any]: any }, pretty: boolean, indent: string, out: { string })
	local nextIndent = if pretty then indent .. "\t" else ""
	local sep = if pretty then ",\n" else ","
	if isArray(value) then
		if #value == 0 then
			table.insert(out, "[]")
			return
		end
		table.insert(out, if pretty then "[\n" else "[")
		for i, item in ipairs(value) do
			if pretty then
				table.insert(out, nextIndent)
			end
			encodeValue(item, pretty, nextIndent, out)
			if i < #value then
				table.insert(out, sep)
			end
		end
		table.insert(out, if pretty then "\n" .. indent .. "]" else "]")
		return
	end
	local keys: { any } = {}
	for k in value do
		if type(k) == "string" or type(k) == "number" then
			table.insert(keys, k)
		end
	end
	if #keys == 0 then
		table.insert(out, "{}")
		return
	end
	table.sort(keys, function(a, b)
		return tostring(a) < tostring(b)
	end)
	local leaf = pretty and isLeafObject(value, keys)
	table.insert(out, if leaf then "{ " elseif pretty then "{\n" else "{")
	for i, k in keys do
		if leaf then
			if i > 1 then
				table.insert(out, ", ")
			end
			table.insert(out, quotedKey(k) .. ": ")
			encodeValue(value[k], pretty, indent, out)
		else
			if pretty then
				table.insert(out, nextIndent)
			end
			table.insert(out, quotedKey(k) .. (if pretty then ": " else ":"))
			encodeValue(value[k], pretty, nextIndent, out)
			if i < #keys then
				table.insert(out, sep)
			end
		end
	end
	table.insert(out, if leaf then " }" elseif pretty then "\n" .. indent .. "}" else "}")
end

encodeValue = function(value: any, pretty: boolean, indent: string, out: { string })
	local kind = type(value)
	if kind == "boolean" then
		table.insert(out, tostring(value))
	elseif kind == "number" then
		table.insert(out, encodeNumber(value))
	elseif kind == "string" then
		table.insert(out, '"' .. util.escapeString(value) .. '"')
	elseif kind == "table" then
		encodeTable(value, pretty, indent, out)
	else
		table.insert(out, "null")
	end
end

function emit.encode(value: any, pretty: boolean?): string
	local out: { string } = {}
	encodeValue(value, pretty == true, "", out)
	return table.concat(out)
end

return emit
