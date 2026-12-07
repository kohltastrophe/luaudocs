--!strict
--- Per-file content-addressed `FileIR` extraction & JSON serialization (Layers B & C).
--- Uses a single generic recursive `pack`/`unpack` for `segs.meta` refs and empty
--- `emit.record` tables so cached and parallel worker runs stay lean and CST-free.

local json = require("@std/json")
local comments = require("./comments")
local emitMod = require("./emit")
local parseMod = require("./parse")
local requiresMod = require("./requires")
local segs = require("./segs")
local surfaceMod = require("./surface")
local tagsMod = require("./tags")
local util = require("./util")

local ir = {}
ir.VERSION = 2

export type ReqEntry = { id: number, info: requiresMod.RequireInfo, line: number?, surfaced: boolean }
export type FileIR = {
	irVersion: number,
	sourceHash: string,
	id: string,
	name: string,
	instancePath: { string },
	parseError: { message: string, line: number? }?,
	extractError: string?,
	declaresClass: boolean,
	requires: { ReqEntry },
	requireLocals: { [string]: number },
	passthroughReqId: number?,
	cachedModel: any?,
}

--- Recursively packs `segs.meta` refs (`$r`) and empty `emit.record` tables (`$e`).
function ir.pack(v: any): any
	if type(v) ~= "table" then
		return v
	end
	local m = segs.meta(v)
	if m ~= nil then
		return { ["$r"] = v.text, id = v.id, n = m.name, p = m.prefix, g = m.tag, s = m.scope }
	end
	if next(v) == nil and emitMod.isRecord(v) then
		return { ["$e"] = true }
	end
	local out: any = {}
	for k, val in v do
		out[k] = ir.pack(val)
	end
	return out
end

--- Recursively unpacks packed values back into live `Seg` / `emit.record` tables.
function ir.unpack(v: any): any
	if type(v) ~= "table" then
		return v
	end
	if v["$r"] ~= nil then
		local s: any = segs.ref(v["$r"], v.n, v.p, v.g, v.s)
		s.id = v.id
		return s
	end
	if v["$e"] == true then
		return emitMod.record({})
	end
	local out: any = {}
	for k, val in v do
		if type(k) ~= "userdata" then
			out[k] = ir.unpack(val)
		end
	end
	return out
end

function ir.collectSurfacedReqs(result: surfaceMod.SymValue?): { surfaceMod.SymValue }
	local out: { surfaceMod.SymValue }, seen: { [surfaceMod.SymValue]: boolean } = {}, {}
	local function walk(raw: surfaceMod.SymValue?)
		local v = if raw ~= nil then surfaceMod.unguard(raw) else nil
		if v == nil or seen[v] then
			return
		end
		seen[v] = true
		if v.kind == "require" then
			table.insert(out, v)
		elseif v.kind == "import" then
			walk(v.base)
		elseif v.kind == "function" then
			walk(v.returnedRequire)
		elseif v.kind == "table" then
			for _, f in v.fields or {} do
				walk(f.value)
			end
		end
	end
	walk(result)
	return out
end

function ir.floatingClassBlock(
	surf: surfaceMod.SurfaceResult?,
	blocks: { comments.DocBlock }?
): (comments.DocBlock?, tagsMod.ParsedDoc?)
	if surf == nil or blocks == nil then
		return nil, nil
	end
	local typeBlocks: { [comments.DocBlock]: boolean } = {}
	for _, ty in surf.types do
		if ty.doc ~= nil then
			typeBlocks[ty.doc] = true
		end
	end
	for _, b in blocks do
		if b.doc and (not b.claimed or typeBlocks[b]) then
			local doc = tagsMod.parseBlock(b)
			if doc.placing ~= nil and doc.placing.kind == "class" and not doc.flags.ignore then
				return b, doc
			end
		end
	end
	return nil, nil
end

function ir.declaresClassIn(surf: surfaceMod.SurfaceResult?, blocks: { comments.DocBlock }?): boolean
	if surf == nil then
		return false
	end
	for _, cls in surf.declaredClasses or {} do
		local pIgn = cls.value.defDoc ~= nil and tagsMod.parseBlock(cls.value.defDoc).flags.ignore
		local sIgn = cls.secondaryDoc ~= nil and tagsMod.parseBlock(cls.secondaryDoc).flags.ignore
		if not pIgn and not sIgn then
			return true
		end
	end
	local function hasClassTag(v: any?): boolean
		if v == nil or v.defDoc == nil then
			return false
		end
		local doc = tagsMod.parseBlock(v.defDoc)
		return tagsMod.className(doc) ~= nil and not doc.flags.ignore
	end
	if hasClassTag(surf.result) then
		return true
	end
	for _, v in surf.env do
		if v.kind == "table" and hasClassTag(v) then
			return true
		end
	end
	return ir.floatingClassBlock(surf, blocks) ~= nil
end

function ir.extract(
	id: string,
	name: string,
	instancePath: { string },
	source: string,
	sourceHash: string?,
	buildCachedModel: any?
): FileIR
	local base: FileIR = {
		irVersion = ir.VERSION,
		sourceHash = sourceHash or util.sha256Hex(source),
		id = id,
		name = name,
		instancePath = instancePath,
		declaresClass = false,
		requires = {},
		requireLocals = {},
	}
	local parsed, parseErr, parseLine = parseMod.parse(source)
	if parsed == nil then
		base.parseError = { message = tostring(parseErr), line = parseLine }
		return base
	end
	local okEval, evalErr = pcall(function()
		local blocks = comments.segment(parsed)
		local claimIndex, trailingIndex = comments.claimIndex(blocks), comments.trailingIndex(parsed)
		local surf = surfaceMod.evaluate(parsed, claimIndex, trailingIndex)
		parsed.cst = nil
		base.declaresClass = ir.declaresClassIn(surf, blocks)

		local reqIdOf: { [any]: number } = {}
		local function intern(sym: surfaceMod.SymValue, surfaced: boolean): number
			local idNum = reqIdOf[sym]
			if idNum ~= nil then
				if surfaced then
					base.requires[idNum].surfaced = true
				end
				return idNum
			end
			idNum = #base.requires + 1
			reqIdOf[sym] = idNum
			table.insert(base.requires, {
				id = idNum,
				info = sym.requireInfo or { kind = "dynamic" },
				line = sym.span and sym.span.beginLine,
				surfaced = surfaced,
			})
			return idNum
		end
		for _, sym in ir.collectSurfacedReqs(surf.result) do
			intern(sym, true)
		end
		local localNames: { string } = {}
		for k in surf.requireLocals do
			table.insert(localNames, k)
		end
		table.sort(localNames)
		for _, k in localNames do
			base.requireLocals[k] = intern(surf.requireLocals[k], false)
		end
		if surf.result ~= nil and surf.result.kind == "require" then
			base.passthroughReqId = intern(surf.result, true)
		end
		if buildCachedModel ~= nil then
			base.cachedModel =
				buildCachedModel(id, name, instancePath, parsed, blocks, claimIndex, trailingIndex, surf, reqIdOf)
		end
	end)
	if not okEval then
		base.extractError = tostring(evalErr)
	end
	return base
end

function ir.cachePath(cacheDir: string, id: string, name: string, instancePath: { string }, sourceHash: string): string
	local key = util.sha256Hex(
		string.format("v%d\0%s\0%s\0%s\0%s", ir.VERSION, id, name, table.concat(instancePath, "/"), sourceHash)
	)
	return util.joinPath(cacheDir, key .. ".json")
end

function ir.save(path: string, data: FileIR)
	util.writeFile(path, emitMod.encode(data, false), true)
end

local function stripMarkers(node: any)
	if type(node) ~= "table" then
		return
	end
	local rm: { any }? = nil
	for k, v in node do
		if type(k) == "userdata" then
			rm = rm or {}
			table.insert(rm :: { any }, k)
		elseif type(v) == "table" then
			stripMarkers(v)
		end
	end
	for _, k in rm or {} do
		node[k] = nil
	end
end

function ir.load(
	path: string,
	expectedHash: string,
	expectedId: string?,
	expectedName: string?,
	expectedInst: { string }?
): FileIR?
	local raw = util.readFileSafe(path)
	if raw == nil then
		return nil
	end
	local ok, dec = pcall(json.deserialize, raw)
	if not ok or type(dec) ~= "table" then
		return nil
	end
	stripMarkers(dec)
	if
		dec.irVersion ~= ir.VERSION
		or dec.sourceHash ~= expectedHash
		or (expectedId ~= nil and dec.id ~= expectedId)
		or (expectedName ~= nil and dec.name ~= expectedName)
	then
		return nil
	end
	if expectedInst ~= nil then
		if type(dec.instancePath) ~= "table" or #dec.instancePath ~= #expectedInst then
			return nil
		end
		for i = 1, #expectedInst do
			if dec.instancePath[i] ~= expectedInst[i] then
				return nil
			end
		end
	end
	return dec :: FileIR
end

return ir
