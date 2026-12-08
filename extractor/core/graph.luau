--!strict
--- Module graph builder with `--include`/`--exclude` pushdown, strict entry-scope
--- surfacing, lazy silent dependency loading, canonical path dedupe (INV-20),
--- and optional per-file `FileIR` caching.

local fs = require("@std/fs")
local comments = require("./comments")
local irMod = require("./ir")
local parseMod = require("./parse")
local requiresMod = require("./requires")
local surfaceMod = require("./surface")
local tagsMod = require("./tags")
local util = require("./util")

type Project = requiresMod.Project
type Collector = util.Collector
type SymValue = surfaceMod.SymValue

export type RequireFailure = { reason: string, detail: string, line: number? }
export type ModuleData = {
	id: string,
	absPath: string,
	name: string,
	instancePath: { string },
	surfaced: boolean,
	excluded: boolean?,
	outsideEntries: boolean?,
	parsed: parseMod.Parsed?,
	blocks: { comments.DocBlock }?,
	claimIndex: { [number]: comments.DocBlock }?,
	trailingIndex: comments.TrailingIndex?,
	surface: surfaceMod.SurfaceResult?,
	ir: irMod.FileIR?,
	requireTargets: { [SymValue]: string },
	reqIdTargets: { [number]: string }?,
	reqIdExternals: { [number]: requiresMod.External }?,
	requireFailures: { RequireFailure },
	localModules: { [string]: string },
	externalRequires: { [SymValue]: requiresMod.External },
	localExternals: { [string]: requiresMod.External },
	surfacedRequires: { SymValue }?,
}
export type EntryName = { dir: string, name: string }
export type BuildOpts = {
	include: { string }?,
	exclude: { string }?,
	entryNames: { EntryName }?,
	cacheDir: string?,
	irMap: { [string]: string }?,
	buildCachedModel: any?,
}
export type Graph = {
	modules: { ModuleData },
	byId: { [string]: ModuleData },
	byAbs: { [string]: ModuleData },
	ensureLoaded: ((modId: string) -> ModuleData?)?,
}

local graph = {}
graph.collectSurfacedRequires = irMod.collectSurfacedReqs

local function layoutPath(root: string, absPath: string): { string }
	local parts: { string } = {}
	for part in util.relPath(root, absPath):gmatch("[^/]+") do
		if part ~= "." then
			table.insert(parts, part)
		end
	end
	local file = table.remove(parts)
	if file ~= nil and not util.isInitFile(file) then
		table.insert(parts, util.stem(file))
	end
	return parts
end

function graph.instancePath(proj: Project, absPath: string, entryNames: { EntryName }?): { string }
	if entryNames ~= nil then
		local normAbs = util.normPath(absPath)
		local absKey = util.canonicalKey(normAbs)
		local best: EntryName? = nil
		for _, en in entryNames do
			local enKey = util.canonicalKey(en.dir)
			if absKey == enKey or not util.isOutsideRoot(en.dir, normAbs) then
				if best == nil or #en.dir > #best.dir then
					best = en
				end
			end
		end
		if best ~= nil then
			if util.canonicalKey(best.dir) == absKey then
				return { best.name }
			end
			local rel = layoutPath(best.dir, normAbs)
			local out: { string } = { best.name }
			for _, seg in rel do
				table.insert(out, seg)
			end
			return out
		end
	end
	return (if proj.rojoRoot ~= nil then requiresMod.instancePath(proj, absPath) else nil)
		or layoutPath(proj.root, absPath)
end

local function collectDluauFiles(dir: string, out: { string })
	local ok, rawItems = pcall(fs.listDirectory, dir)
	if not ok or type(rawItems) ~= "table" then
		return
	end
	local items: { { name: string, type: string } } = {}
	for _, entry in rawItems do
		if type(entry) == "table" and type(entry.name) == "string" and type(entry.type) == "string" then
			table.insert(items, { name = entry.name, type = entry.type })
		end
	end
	table.sort(items, function(a, b)
		return a.name < b.name
	end)
	for _, item in items do
		if item.name:sub(1, 1) ~= "." then
			local child = util.normPath(util.joinPath(dir, item.name))
			if item.type == "dir" then
				collectDluauFiles(child, out)
			elseif item.type == "file" and item.name:match("%.d%.luau$") ~= nil then
				table.insert(out, child)
			end
		end
	end
end

function graph.expandEntries(root: string, entry: string): ({ string }?, string?)
	local abs = util.normPath(if util.isAbsolute(entry) then entry else util.joinPath(root, entry))
	if util.isOutsideRoot(root, abs) then
		return nil, "entry is outside the project root: " .. entry
	end
	local kind = util.pathType(abs)
	if kind == nil then
		return nil, "entry does not exist: " .. entry
	elseif kind == "dir" then
		local resolved = requiresMod.findInitFile(abs)
		if resolved ~= nil then
			return { util.normPath(resolved) }, nil
		end
		local dluauFiles: { string } = {}
		collectDluauFiles(abs, dluauFiles)
		return if #dluauFiles > 0 then dluauFiles else nil,
			if #dluauFiles > 0 then nil else "entry directory has no init.luau: " .. entry
	end
	return { abs }, nil
end

function graph.floatingClassBlock(mod: ModuleData): (comments.DocBlock?, tagsMod.ParsedDoc?)
	return irMod.floatingClassBlock(mod.surface, mod.blocks)
end

function graph.build(proj: Project, entryAbsPaths: { string }, diag: Collector, opts: BuildOpts?): Graph
	local g: Graph = { modules = {}, byId = {}, byAbs = {} }
	local queue, queued, lazyPaths = {} :: { string }, {} :: { [string]: boolean }, {} :: { [string]: string }
	local includePats = if opts ~= nil and opts.include ~= nil and #opts.include > 0 then opts.include else nil
	local excludePats = if opts ~= nil and opts.exclude ~= nil and #opts.exclude > 0 then opts.exclude else nil
	local cacheDir, irMap, buildCachedModel, entryNames =
		opts and opts.cacheDir, opts and opts.irMap, opts and opts.buildCachedModel, opts and opts.entryNames

	local entryDirs: { string } = {}
	for _, entry in entryAbsPaths do
		local dir = util.dirname(util.normPath(entry))
		if table.find(entryDirs, dir) == nil then
			table.insert(entryDirs, dir)
		end
	end

	local function isExcludedId(relId: string): boolean
		return (excludePats ~= nil and util.matchAnyGlob(excludePats, relId))
			or (includePats ~= nil and not util.matchAnyGlob(includePats, relId))
	end

	local function isOutsideEntries(absPath: string): boolean
		for _, dir in entryDirs do
			if not util.isOutsideRoot(dir, absPath) then
				return false
			end
		end
		return true
	end

	local function enqueue(absPath: string)
		local norm = util.normPath(absPath)
		local key = util.canonicalKey(norm)
		if not queued[key] then
			queued[key] = true
			table.insert(queue, norm)
		end
	end

	local function resolveInfo(
		absPath: string,
		info: requiresMod.RequireInfo?,
		line: number?
	): (string?, string?, requiresMod.External?, RequireFailure?)
		local res = requiresMod.resolve(proj, absPath, info)
		if res.ok and util.isOutsideRoot(proj.root, res.absPath) then
			return nil,
				nil,
				nil,
				{
					reason = "require-unresolved",
					detail = "module is outside the project root: " .. res.absPath,
					line = line,
				}
		elseif not res.ok then
			return nil,
				nil,
				res.external,
				if res.external == nil then { reason = res.reason, detail = res.detail, line = line } else nil
		end
		return util.relPath(proj.root, res.absPath), res.absPath, nil, nil
	end

	local function evaluateModule(absPath: string, isLazy: boolean): ModuleData
		local id = util.relPath(proj.root, absPath)
		local instPath = graph.instancePath(proj, absPath, entryNames)
		local name = if entryNames ~= nil and #instPath > 0
			then instPath[#instPath]
			else requiresMod.instanceName(proj, absPath)
		local excluded, outside = isExcludedId(id), isOutsideEntries(absPath)
		local mod: ModuleData = {
			id = id,
			absPath = absPath,
			name = name,
			instancePath = instPath,
			surfaced = false,
			excluded = if excluded then true else nil,
			outsideEntries = if outside then true else nil,
			requireTargets = {},
			requireFailures = {},
			localModules = {},
			externalRequires = {},
			localExternals = {},
		}
		table.insert(g.modules, mod)
		g.byId[id], g.byAbs[util.canonicalKey(absPath)], g.byAbs[absPath] = mod, mod, mod

		local source = util.readFileSafe(absPath)
		if source == nil then
			if not excluded then
				diag:error("parse-error", "could not read " .. id, id)
			end
			return mod
		end

		local function handleResolved(tid: string, tabs: string, surfacedReq: boolean)
			if isExcludedId(tid) or (isLazy and not surfacedReq) then
				lazyPaths[tid] = tabs
			else
				enqueue(tabs)
			end
		end

		if cacheDir ~= nil or irMap ~= nil then
			local hash = util.sha256Hex(source)
			local irPath = (if irMap ~= nil then (irMap[absPath] or irMap[id]) else nil)
				or (if cacheDir ~= nil then irMod.cachePath(cacheDir, id, name, instPath, hash) else nil)
			local fileIR = if irPath ~= nil then irMod.load(irPath, hash, id, name, instPath) else nil
			if fileIR == nil and cacheDir ~= nil then
				fileIR = irMod.load(util.joinPath(cacheDir, hash .. ".json"), hash, id, name, instPath)
			end
			if fileIR == nil then
				fileIR = irMod.extract(id, name, instPath, source, hash, buildCachedModel)
				if irPath ~= nil then
					local okSave = pcall(irMod.save, irPath, fileIR)
					if not okSave then
						-- Best-effort disk cache write; extraction proceeds with in-memory IR.
					end
				end
			end
			if fileIR ~= nil and fileIR.cachedModel ~= nil then
				mod.ir = fileIR
				if fileIR.parseError ~= nil or fileIR.extractError ~= nil then
					if not excluded then
						if fileIR.parseError ~= nil then
							diag:error("parse-error", fileIR.parseError.message, id, fileIR.parseError.line)
						else
							diag:error("extract-failed", tostring(fileIR.extractError), id)
						end
					end
					return mod
				end
				local reqIdTargets, reqIdExternals =
					{} :: { [number]: string }, {} :: { [number]: requiresMod.External }
				mod.reqIdTargets, mod.reqIdExternals = reqIdTargets, reqIdExternals
				for _, req in fileIR.requires do
					local tid, tabs, ext, failure = resolveInfo(absPath, req.info, req.line)
					if tid ~= nil and tabs ~= nil then
						reqIdTargets[req.id] = tid
						handleResolved(tid, tabs, req.surfaced)
					elseif ext ~= nil then
						reqIdExternals[req.id] = ext
					elseif req.surfaced and failure ~= nil then
						table.insert(mod.requireFailures, failure)
					end
				end
				for localName, reqId in fileIR.requireLocals do
					if reqIdTargets[reqId] ~= nil then
						mod.localModules[localName] = reqIdTargets[reqId]
					elseif reqIdExternals[reqId] ~= nil then
						mod.localExternals[localName] = reqIdExternals[reqId]
					end
				end
				return mod
			end
		end

		local parsed, parseErr, parseLine = parseMod.parse(source)
		if parsed == nil then
			if not excluded then
				diag:error("parse-error", tostring(parseErr), id, parseLine)
			end
			return mod
		end
		mod.parsed = parsed
		local okEval, evalErr = pcall(function()
			local blocks = comments.segment(parsed)
			local claimIndex, trailingIndex = comments.claimIndex(blocks), comments.trailingIndex(parsed)
			mod.blocks, mod.claimIndex, mod.trailingIndex = blocks, claimIndex, trailingIndex
			mod.surface = surfaceMod.evaluate(parsed, claimIndex, trailingIndex)
			parsed.cst = nil
		end)
		if not okEval then
			if not excluded then
				diag:error("extract-failed", tostring(evalErr), id)
			end
			return mod
		end

		local surface = mod.surface :: surfaceMod.SurfaceResult
		local surfacedRequires = irMod.collectSurfacedReqs(surface.result)
		mod.surfacedRequires = surfacedRequires
		local resolvedSyms: { [SymValue]: boolean } = {}
		for _, sym in surfacedRequires do
			resolvedSyms[sym] = true
			local tid, tabs, ext, failure = resolveInfo(absPath, sym.requireInfo, sym.span and sym.span.beginLine)
			if tid ~= nil and tabs ~= nil then
				mod.requireTargets[sym] = tid
				handleResolved(tid, tabs, true)
			elseif ext ~= nil then
				mod.externalRequires[sym] = ext
			elseif failure ~= nil then
				table.insert(mod.requireFailures, failure)
			end
		end
		local localNames: { string } = {}
		for k in surface.requireLocals do
			table.insert(localNames, k)
		end
		table.sort(localNames)
		for _, k in localNames do
			local sym = surface.requireLocals[k]
			local tid = mod.requireTargets[sym]
			if tid == nil and not resolvedSyms[sym] then
				local rtid, tabs, ext = resolveInfo(absPath, sym.requireInfo, sym.span and sym.span.beginLine)
				if rtid ~= nil and tabs ~= nil then
					mod.requireTargets[sym], tid = rtid, rtid
					handleResolved(rtid, tabs, false)
				elseif ext ~= nil then
					mod.externalRequires[sym] = ext
				end
			end
			if tid ~= nil then
				mod.localModules[k] = tid
			elseif mod.externalRequires[sym] ~= nil then
				mod.localExternals[k] = mod.externalRequires[sym]
			end
		end
		return mod
	end

	g.ensureLoaded = function(modId: string): ModuleData?
		if g.byId[modId] ~= nil then
			return g.byId[modId]
		end
		local absPath = lazyPaths[modId]
		if absPath == nil then
			return nil
		end
		lazyPaths[modId] = nil
		return evaluateModule(absPath, true)
	end

	for _, entry in entryAbsPaths do
		enqueue(entry)
	end
	local cursor = 1
	while cursor <= #queue do
		evaluateModule(queue[cursor], false)
		cursor += 1
	end

	local pending: { ModuleData } = {}
	local function seed(mod: ModuleData?)
		if mod ~= nil and not mod.surfaced and not mod.excluded and not mod.outsideEntries then
			mod.surfaced = true
			table.insert(pending, mod)
		end
	end
	for _, entry in entryAbsPaths do
		seed(g.byAbs[util.canonicalKey(entry)])
	end
	for _, mod in g.modules do
		if
			not mod.surfaced
			and (if mod.ir ~= nil then mod.ir.declaresClass else irMod.declaresClassIn(mod.surface, mod.blocks))
		then
			seed(mod)
		end
	end
	local at = 1
	while at <= #pending do
		local mod = pending[at]
		at += 1
		if mod.ir ~= nil and mod.reqIdTargets ~= nil then
			for _, req in mod.ir.requires do
				if req.surfaced and mod.reqIdTargets[req.id] ~= nil then
					seed(g.byId[mod.reqIdTargets[req.id]])
				end
			end
		else
			for _, sym in mod.surfacedRequires or {} do
				if mod.requireTargets[sym] ~= nil then
					seed(g.byId[mod.requireTargets[sym]])
				end
			end
		end
	end
	for _, mod in g.modules do
		if mod.surfaced then
			for _, f in mod.requireFailures do
				diag:add(
					if f.reason == "require-nonmodule" then "info" else "warning",
					f.reason,
					f.detail,
					mod.id,
					f.line
				)
			end
			table.clear(mod.requireFailures)
		end
	end
	return g
end

return graph
