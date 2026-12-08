--!strict
--- luaudocs extractor CLI (runs on Lute).
--- Supports single-process extraction (`--cache-dir`, `--include`, `--exclude`,
--- `--include-private`, `--out`, `--pretty`), parallel batch worker mode
--- (`--worker-manifest` / `--emit-ir`), and IR finalization (`--finalize-ir`).

local json = require("@std/json")
local process = require("@std/process")
local emitMod = require("./core/emit")
local graphMod = require("./core/graph")
local irMod = require("./core/ir")
local requiresMod = require("./core/requires")
local util = require("./core/util")
local modelMod = require("./model")

local function fail(message: string): never
	print("error: " .. message)
	process.exit(2)
	error("unreachable")
end

local function loadJsonFile(path: string, label: string): any
	local raw = util.readFileSafe(path)
	if raw == nil then
		fail("could not read " .. label .. ": " .. path)
	end
	local ok, decoded = pcall(json.deserialize, raw :: string)
	if not ok or type(decoded) ~= "table" then
		fail("invalid JSON in " .. label .. ": " .. path)
	end
	return decoded
end

local function normalizeProjectFile(rootAbs: string, projectFile: string?): string?
	return if projectFile ~= nil and not util.isAbsolute(projectFile)
		then util.normPath(util.joinPath(rootAbs, projectFile))
		else projectFile
end

local function copyAliases(src: any, dst: { [string]: string | boolean })
	if type(src) == "table" then
		for k, v in src do
			if type(k) == "string" then
				dst[k:lower()] = if type(v) == "string" then v else true
			end
		end
	end
end

local function parseEntryNames(rootAbs: string, src: any): { graphMod.EntryName }?
	if type(src) ~= "table" then
		return nil
	end
	local out: { graphMod.EntryName } = {}
	for k, v in src do
		if type(k) == "string" and type(v) == "string" and k ~= "" and v ~= "" then
			local dir = util.normPath(if util.isAbsolute(k) then k else util.joinPath(rootAbs, k))
			table.insert(out, { dir = dir, name = v })
		end
	end
	return if #out > 0 then out else nil
end

local function runWorkerManifest(manifestPath: string)
	local m = loadJsonFile(manifestPath, "worker manifest")
	if type(m.root) ~= "string" then
		fail("worker manifest requires root")
	end
	local rootAbs, aliases = util.resolvePath(m.root), {} :: { [string]: string | boolean }
	copyAliases(m.aliases, aliases)
	local entryNames = parseEntryNames(rootAbs, m.entryNames)
	local proj, projErr =
		requiresMod.load(rootAbs, { projectFile = normalizeProjectFile(rootAbs, m.projectFile), aliases = aliases })
	if proj == nil or projErr ~= nil then
		fail(tostring(projErr))
	end
	local cacheDir: string? = if type(m.cacheDir) == "string" then util.resolvePath(m.cacheDir) else nil
	for _, item in m.files or {} do
		if type(item) == "table" and type(item.path) == "string" then
			local absPath =
				util.normPath(if util.isAbsolute(item.path) then item.path else util.joinPath(rootAbs, item.path))
			local source = util.readFileSafe(absPath)
			if source ~= nil then
				local sourceHash = util.sha256Hex(source)
				local id = util.relPath(rootAbs, absPath)
				local instPath = graphMod.instancePath(proj, absPath, entryNames)
				local name = if entryNames ~= nil and #instPath > 0
					then instPath[#instPath]
					else requiresMod.instanceName(proj, absPath)
				local fileIR = irMod.extract(id, name, instPath, source, sourceHash, modelMod.buildCachedModel)
				local cachePath = if cacheDir ~= nil
					then irMod.cachePath(cacheDir, id, name, instPath, sourceHash)
					else nil
				if type(item.irOut) == "string" then
					irMod.save(item.irOut, fileIR)
				end
				if cachePath ~= nil and cachePath ~= item.irOut then
					irMod.save(cachePath, fileIR)
				end
			end
		end
	end
	process.exit(0)
end

local args = util.argsAfterSeparator(process.args)
local root: string?, projectFile: string?, cacheDir: string?, outFile: string?, workerManifest: string?, finalizeManifest: string? =
	nil, nil, nil, nil, nil, nil
local entries: { string }, includes: { string }, excludes: { string } = {}, {}, {}
local entryNameMap: { [string]: string } = {}
local aliases: { [string]: string | boolean } = {}
local includePrivate, reportUndocumented, pretty = false, false, false

local i = 1
while i <= #args do
	local arg = args[i]
	local function nextVal(): string
		i += 1
		if args[i] == nil then
			fail(arg .. " requires a value")
		end
		return args[i]
	end
	if arg == "--root" then
		root = nextVal()
	elseif arg == "--entry" then
		table.insert(entries, nextVal())
	elseif arg == "--entry-name" then
		local spec = nextVal()
		local eq = spec:find("=", 1, true)
		if eq == nil then
			fail("invalid --entry-name: " .. spec)
		end
		local ep, en = util.trim(spec:sub(1, eq - 1)), util.trim(spec:sub(eq + 1))
		if ep == "" or en == "" then
			fail("invalid --entry-name: " .. spec)
		end
		entryNameMap[ep] = en
	elseif arg == "--project-file" or arg == "--project" then
		projectFile = nextVal()
	elseif arg == "--alias" then
		local spec = nextVal()
		local eq = spec:find("=", 1, true)
		local name = (util.trim(if eq ~= nil then spec:sub(1, eq - 1) else spec):gsub("^@", "")):lower()
		if name == "" then
			fail("invalid --alias: " .. spec)
		end
		local url = if eq ~= nil then (util.trim(spec:sub(eq + 1)):gsub("/+$", "")) else ""
		aliases[name] = if url ~= "" then url else true
	elseif arg == "--include" then
		table.insert(includes, nextVal())
	elseif arg == "--exclude" then
		table.insert(excludes, nextVal())
	elseif arg == "--cache-dir" then
		cacheDir = nextVal()
	elseif arg == "--out" then
		outFile = nextVal()
	elseif arg == "--include-private" then
		includePrivate = true
	elseif arg == "--report-undocumented" then
		reportUndocumented = true
	elseif arg == "--pretty" then
		pretty = true
	elseif arg == "--worker-manifest" or arg == "--emit-ir" then
		workerManifest = nextVal()
	elseif arg == "--finalize-ir" then
		finalizeManifest = nextVal()
	else
		fail("unknown argument: " .. arg)
	end
	i += 1
end

if workerManifest ~= nil then
	runWorkerManifest(workerManifest)
end

local irMap: { [string]: string }? = nil
if finalizeManifest ~= nil then
	local m = loadJsonFile(finalizeManifest, "finalize manifest")
	root, projectFile, cacheDir, outFile =
		root or m.root, projectFile or m.projectFile, cacheDir or m.cacheDir, outFile or m.out
	includePrivate = includePrivate or m.includePrivate == true
	reportUndocumented = reportUndocumented or m.reportUndocumented == true
	pretty = pretty or m.pretty == true
	for _, e in (if type(m.entries) == "table" then m.entries else {}) do
		table.insert(entries, e)
	end
	for _, p in (if type(m.include) == "table" then m.include else {}) do
		table.insert(includes, p)
	end
	for _, p in (if type(m.exclude) == "table" then m.exclude else {}) do
		table.insert(excludes, p)
	end
	copyAliases(m.aliases, aliases)
	if type(m.entryNames) == "table" then
		for k, v in m.entryNames do
			if type(k) == "string" and type(v) == "string" then
				entryNameMap[k] = v
			end
		end
	end
	if type(m.irFiles) == "table" then
		irMap = m.irFiles
	end
end

if root == nil then
	fail("--root is required")
elseif #entries == 0 then
	fail("--entry is required")
end

local rootAbs = util.resolvePath(root :: string)
if not util.isDir(rootAbs) then
	fail("root directory does not exist: " .. rootAbs)
end
local proj, projErr =
	requiresMod.load(rootAbs, { projectFile = normalizeProjectFile(rootAbs, projectFile), aliases = aliases })
if proj == nil or projErr ~= nil then
	fail(tostring(projErr))
end

local diag, entryAbsPaths, entryIds, seenEntry =
	util.diagnostics(), {} :: { string }, {} :: { string }, {} :: { [string]: boolean }
for _, entry in entries do
	local list, err = graphMod.expandEntries(rootAbs, entry)
	if list == nil then
		fail(tostring(err))
	end
	for _, abs in list :: { string } do
		local key = util.canonicalKey(abs)
		if not seenEntry[key] then
			seenEntry[key] = true
			table.insert(entryAbsPaths, abs)
			table.insert(entryIds, util.relPath(rootAbs, abs))
		end
	end
end

local resolvedCacheDir = if cacheDir ~= nil then util.resolvePath(cacheDir) else nil
local resolvedEntryNames = parseEntryNames(rootAbs, entryNameMap)
local g = graphMod.build(proj, entryAbsPaths, diag, {
	include = if #includes > 0 then includes else nil,
	exclude = if #excludes > 0 then excludes else nil,
	entryNames = resolvedEntryNames,
	cacheDir = resolvedCacheDir,
	irMap = irMap,
	buildCachedModel = if resolvedCacheDir ~= nil or irMap ~= nil then modelMod.buildCachedModel else nil,
})
local docModel = modelMod.assemble(
	g,
	diag,
	{ entryPoints = entryIds, reportUndocumented = reportUndocumented, includePrivate = includePrivate }
)
local encoded = emitMod.encode(docModel, pretty)
if outFile ~= nil then
	util.writeFile(outFile, encoded .. "\n")
else
	print(encoded)
end
process.exit(0)
