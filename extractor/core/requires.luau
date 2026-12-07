--!strict
--- Resolves string requires, `.luaurc` aliases (sorted per INV-20), and Rojo/instance paths with FS caching.

local json = require("@std/json")
local util = require("./util")

export type RequireInfo = { kind: "string", text: string } | { kind: "ipath", segs: { string } } | { kind: "dynamic" }
export type RojoNode = { name: string, fsPath: string?, children: { [string]: RojoNode }, parent: RojoNode? }
export type Project = {
	root: string,
	rojoRoot: RojoNode?,
	rojoByPath: { [string]: RojoNode },
	luaurcCache: { [string]: { [string]: string }? },
	luaurcBroken: { [string]: boolean },
	aliases: { [string]: string | boolean },
	pathTypeCache: { [string]: string | false },
}
export type External = { spelling: string, alias: string, path: string, url: string? }
export type Resolution =
	{ ok: true, absPath: string }
	| { ok: false, reason: string, detail: string, external: External? }

local requires = {}
local isInitFile, stem, readFileSafe = util.isInitFile, util.stem, util.readFileSafe
local MODULE_EXTS = { ".luau", ".d.luau", ".lua" }

local function cachedPathType(proj: Project?, p: string): string?
	if proj == nil then
		return util.pathType(p)
	end
	local cached = proj.pathTypeCache[p]
	if cached == nil then
		local kind = util.pathType(p)
		proj.pathTypeCache[p] = if kind ~= nil then kind else false
		return kind
	end
	return if cached == false then nil else cached
end

local function luaurcToJson(text: string): string
	local out: { string }, lastNonWs, i, n = {}, 0, 1, #text
	while i <= n do
		local c, nxt = text:sub(i, i), text:sub(i + 1, i + 1)
		if c == '"' then
			local j = util.closingQuote(text, i)
			table.insert(out, text:sub(i, j))
			lastNonWs, i = #out, j + 1
		elseif c == "-" and nxt == "-" then
			i = util.commentEnd(text, i)
		elseif c == "/" and nxt == "/" then
			i = text:find("\n", i, true) or (n + 1)
		elseif c == "/" and nxt == "*" then
			local closeAt = text:find("*/", i + 2, true)
			i = if closeAt ~= nil then closeAt + 2 else n + 1
		elseif c == "," then
			table.insert(out, ",")
			lastNonWs, i = #out, i + 1
		elseif c == "}" or c == "]" then
			if lastNonWs > 0 and out[lastNonWs] == "," then
				out[lastNonWs] = ""
			end
			table.insert(out, c)
			lastNonWs, i = #out, i + 1
		else
			local hit = text:find('["%-/,}%]]', i)
			local stop = if hit == nil then n + 1 else hit
			if hit ~= nil then
				local hc, hn = text:sub(hit, hit), text:sub(hit + 1, hit + 1)
				if (hc == "-" and hn ~= "-") or (hc == "/" and hn ~= "/" and hn ~= "*") then
					stop = hit + 1
				end
			end
			local chunk = text:sub(i, stop - 1)
			table.insert(out, chunk)
			if chunk:find("%S") ~= nil then
				lastNonWs = #out
			end
			i = stop
		end
	end
	return table.concat(out)
end

local function parseJson(text: string): any?
	local ok, value = pcall(json.deserialize, text)
	return if ok then value else nil
end

local function rojoChildKeys(spec: { [string]: any }): { string }
	local keys: { string } = {}
	for k, v in spec do
		if type(k) == "string" and k:sub(1, 1) ~= "$" and type(v) == "table" then
			table.insert(keys, k)
		end
	end
	table.sort(keys)
	return keys
end

local function buildRojoNode(
	name: string,
	spec: { [string]: any },
	baseDir: string,
	depth: number,
	byPath: { [string]: RojoNode }
): RojoNode
	local node: RojoNode = { name = name, fsPath = nil, children = {}, parent = nil }
	local rawPath = spec["$path"]
	local specPath: string? = if type(rawPath) == "string"
		then rawPath
		elseif type(rawPath) == "table" and type(rawPath.optional) == "string" then rawPath.optional
		else nil
	if specPath ~= nil then
		local abs = util.normPath(util.joinPath(baseDir, specPath))
		local absType = util.pathType(abs)
		if type(rawPath) == "string" or absType ~= nil then
			node.fsPath = abs
			byPath[util.canonicalKey(abs)] = node
			if depth < 10 and absType ~= nil then
				local isDir = absType == "dir"
				local nestedFile = if isDir
					then util.joinPath(abs, "default.project.json")
					elseif abs:match("%.project%.json$") then abs
					else nil
				local nested = if nestedFile ~= nil then parseJson(readFileSafe(nestedFile) or "") else nil
				if nested ~= nil and type(nested.tree) == "table" then
					local sub = buildRojoNode(
						node.name,
						nested.tree,
						if isDir then abs else util.dirname(abs),
						depth + 1,
						byPath
					)
					node.fsPath = sub.fsPath or node.fsPath
					if node.fsPath ~= nil then
						byPath[util.canonicalKey(node.fsPath)] = node
					end
					for cn, c in sub.children do
						node.children[cn], c.parent = c, node
					end
				end
			end
		end
	end
	for _, key in rojoChildKeys(spec) do
		local cs: { [string]: any } = spec[key]
		local cr = cs["$path"]
		local skip = type(cr) == "table"
			and type(cr.optional) == "string"
			and cs["$className"] == nil
			and util.pathType(util.normPath(util.joinPath(baseDir, cr.optional))) == nil
			and #rojoChildKeys(cs) == 0
		if not skip then
			local child = buildRojoNode(key, cs, baseDir, depth, byPath)
			child.parent, node.children[key] = node, child
		end
	end
	return node
end

function requires.load(
	root: string,
	opts: { projectFile: string?, aliases: { [string]: string | boolean }? }?
): (Project, string?)
	local explicit = if opts ~= nil then opts.projectFile else nil
	local self: Project = {
		root = util.normPath(root),
		rojoByPath = {},
		luaurcCache = {},
		luaurcBroken = {},
		aliases = if opts ~= nil and opts.aliases ~= nil then opts.aliases else {},
		pathTypeCache = {},
	}
	local pf = explicit or util.joinPath(root, "default.project.json")
	local text = readFileSafe(pf)
	if text == nil then
		return self, if explicit ~= nil then "could not read project file: " .. pf else nil
	end
	local data = parseJson(text)
	if data == nil or type(data.tree) ~= "table" then
		return self, if explicit ~= nil then "not a rojo project file (invalid JSON or no tree): " .. pf else nil
	end
	self.rojoRoot = buildRojoNode(data.name or "root", data.tree, util.dirname(pf), 0, self.rojoByPath)
	return self, nil
end

local function loadDirAliases(self: Project, d: string): { [string]: string }
	if self.luaurcCache[d] ~= nil then
		return self.luaurcCache[d] :: { [string]: string }
	end
	local aliases: { [string]: string } = {}
	self.luaurcCache[d] = aliases
	local text = readFileSafe(util.joinPath(d, ".luaurc"))
	if text == nil then
		return aliases
	end
	local data = parseJson(luaurcToJson(text))
	if data == nil then
		self.luaurcBroken[d] = true
		return aliases
	end
	if type(data.aliases) ~= "table" then
		return aliases
	end
	local rawKeys: { string } = {}
	for name in data.aliases do
		if type(name) == "string" then
			table.insert(rawKeys, name)
		end
	end
	table.sort(rawKeys)
	for _, name in rawKeys do
		local target = data.aliases[name]
		if type(target) == "string" then
			aliases[name:lower()] = util.normPath(if util.isAbsolute(target) then target else util.joinPath(d, target))
		end
	end
	return aliases
end

local function aliasesFor(self: Project, fileAbs: string): ({ [string]: string }, { string })
	local chain: { string }, cursor: string? = {}, util.dirname(util.normPath(fileAbs))
	while cursor ~= nil do
		table.insert(chain, 1, cursor)
		if cursor == self.root then
			break
		end
		cursor = util.parentDir(cursor)
	end
	local merged: { [string]: string }, broken: { string } = {}, {}
	for _, d in chain do
		local cached = loadDirAliases(self, d)
		if self.luaurcBroken[d] then
			table.insert(broken, d)
		end
		for name, target in cached do
			merged[name] = target
		end
	end
	return merged, broken
end

local function rojoNodeAt(self: Project, absPath: string): RojoNode?
	return self.rojoByPath[util.canonicalKey(absPath)]
end

local function rojoNodeFor(self: Project, fileAbs: string): RojoNode?
	return rojoNodeAt(self, fileAbs) or (if isInitFile(fileAbs) then rojoNodeAt(self, util.dirname(fileAbs)) else nil)
end

local function isModuleFile(p: string): boolean
	local base = util.basename(p)
	return base:match("%.server%.luau?$") == nil
		and base:match("%.client%.luau?$") == nil
		and base:match("%.luau?$") ~= nil
end

local function luauOrLua(proj: Project?, base: string): string?
	for _, ext in MODULE_EXTS do
		local c = base .. ext
		if cachedPathType(proj, c) == "file" and isModuleFile(c) then
			return c
		end
	end
	return nil
end

function requires.findInitFile(dir: string, proj: Project?): string?
	return luauOrLua(proj, util.joinPath(dir, "init"))
end

local function findModuleFile(proj: Project?, p: string): string?
	local kind = cachedPathType(proj, p)
	if kind == "file" and isModuleFile(p) then
		return p
	end
	return luauOrLua(proj, p) or (if kind == "dir" then requires.findInitFile(p, proj) else nil)
end

local resolveInstancePath: (project: Project, fromFileAbs: string, segs: { string }) -> Resolution

local function relativeRojoSegs(rel: string, fromSelf: boolean): { string }
	local segs: { string } = if fromSelf then {} else { "Parent" }
	for part in rel:gmatch("[^/]+") do
		if part == ".." then
			table.insert(segs, "Parent")
		elseif part ~= "." then
			table.insert(segs, part)
		end
	end
	return segs
end

function requires.resolveString(project: Project, fromFileAbs: string, text: string): Resolution
	local fromInit, fileDir = isInitFile(fromFileAbs), util.dirname(fromFileAbs)
	local baseDir = if fromInit then util.dirname(fileDir) else fileDir
	local target: string?, rojoSegs: { string }? = nil, nil
	if text:sub(1, 2) == "./" then
		target, rojoSegs = util.joinPath(baseDir, text:sub(3)), relativeRojoSegs(text:sub(3), false)
	elseif text:sub(1, 3) == "../" then
		target, rojoSegs = util.joinPath(baseDir, text), relativeRojoSegs(text, false)
	elseif text:sub(1, 1) == "@" then
		local alias, rest = text:match("^@([%w_%-%.]+)/?(.*)$")
		if alias == nil or rest == nil then
			return { ok = false, reason = "require-unresolved", detail = "malformed alias " .. text }
		end
		local lower = alias:lower()
		if lower == "self" then
			local selfDir = if fromInit then fileDir else util.joinPath(fileDir, stem(fromFileAbs))
			target, rojoSegs =
				if rest ~= "" then util.joinPath(selfDir, rest) else selfDir, relativeRojoSegs(rest, true)
		else
			local aliases, broken = aliasesFor(project, fromFileAbs)
			local aliasTarget = aliases[lower]
			local isHidden = aliasTarget ~= nil
				and not util.isOutsideRoot(project.root, aliasTarget)
				and util.relPath(project.root, aliasTarget):match("^%.[^/]") ~= nil
			local runtime = if aliasTarget == nil or isHidden then (project.aliases[lower] or isHidden) else false
			if runtime then
				local url = if type(runtime) == "string"
					then (if rest ~= "" then runtime .. "/" .. rest else runtime)
					else nil
				return {
					ok = false,
					reason = "require-external",
					detail = "runtime module " .. text,
					external = { spelling = text, alias = lower, path = rest, url = url },
				}
			end
			if aliasTarget == nil then
				local detail = "unknown alias @"
					.. alias
					.. (if #broken > 0 then " (malformed .luaurc in " .. table.concat(broken, ", ") .. ")" else "")
				return { ok = false, reason = "require-unresolved", detail = detail }
			end
			target = if rest ~= "" then util.joinPath(aliasTarget, rest) else aliasTarget
		end
	else
		return { ok = false, reason = "require-unresolved", detail = "bare require path " .. string.format("%q", text) }
	end
	local resolved = findModuleFile(project, util.normPath(target :: string))
	if resolved == nil and project.rojoRoot ~= nil and rojoSegs ~= nil then
		local viaRojo = resolveInstancePath(project, fromFileAbs, rojoSegs)
		if viaRojo.ok then
			return viaRojo
		end
	end
	if resolved == nil then
		return { ok = false, reason = "require-unresolved", detail = "no module at " .. tostring(target) }
	end
	return { ok = true, absPath = util.normPath(resolved) }
end

type VNode = { fsPath: string?, rojo: RojoNode?, isFile: boolean }

local function vnodeFromRojo(project: Project, node: RojoNode): VNode
	return {
		fsPath = node.fsPath,
		rojo = node,
		isFile = node.fsPath ~= nil and cachedPathType(project, node.fsPath) == "file",
	}
end

resolveInstancePath = function(project: Project, fromFileAbs: string, segs: { string }): Resolution
	local rojo = rojoNodeFor(project, fromFileAbs)
	local v: VNode? = if isInitFile(fromFileAbs)
		then { fsPath = util.dirname(fromFileAbs), rojo = rojo, isFile = false }
		else { fsPath = util.normPath(fromFileAbs), rojo = rojo, isFile = true }
	for _, seg in segs do
		if v == nil then
			break
		end
		if seg == "Parent" then
			if v.rojo ~= nil and v.rojo.parent ~= nil then
				v = vnodeFromRojo(project, v.rojo.parent)
			elseif v.fsPath ~= nil then
				local pDir = util.parentDir(v.fsPath)
				v = if pDir ~= nil then { fsPath = pDir, rojo = rojoNodeAt(project, pDir), isFile = false } else nil
			else
				v = nil
			end
		elseif v.rojo ~= nil and v.rojo.children[seg] ~= nil then
			v = vnodeFromRojo(project, v.rojo.children[seg])
		elseif v.fsPath ~= nil then
			local base = if v.isFile then util.joinPath(util.dirname(v.fsPath), stem(v.fsPath)) else v.fsPath :: string
			local cand = luauOrLua(project, util.joinPath(base, seg))
			if cand ~= nil then
				v = { fsPath = util.normPath(cand), rojo = rojoNodeAt(project, cand), isFile = true }
			else
				local sub = util.joinPath(base, seg)
				v = if cachedPathType(project, sub) == "dir"
					then { fsPath = util.normPath(sub), rojo = rojoNodeAt(project, sub), isFile = false }
					else nil
			end
		else
			v = nil
		end
	end
	if v == nil then
		return { ok = false, reason = "require-unresolved", detail = "instance path script." .. table.concat(segs, ".") }
	end
	local mf = if v.fsPath == nil
		then nil
		elseif v.isFile then (if isModuleFile(v.fsPath) then v.fsPath else nil)
		else findModuleFile(project, v.fsPath)
	if mf == nil then
		return {
			ok = false,
			reason = "require-nonmodule",
			detail = "instance path script." .. table.concat(segs, ".") .. " is not a module file",
		}
	end
	return { ok = true, absPath = util.normPath(mf) }
end

function requires.instanceName(project: Project, fileAbs: string): string
	local node = rojoNodeFor(project, fileAbs)
	if node ~= nil and node.name ~= nil and node.name ~= "" then
		return node.name
	end
	return if isInitFile(fileAbs) then util.basename(util.dirname(fileAbs)) else stem(fileAbs)
end

function requires.instancePath(project: Project, fileAbs: string): { string }?
	local node, below: { string } = rojoNodeFor(project, fileAbs), {}
	if node == nil then
		local current = if isInitFile(fileAbs) then util.dirname(fileAbs) else util.normPath(fileAbs)
		while node == nil do
			table.insert(below, 1, stem(current))
			local parent = util.parentDir(current)
			if parent == nil then
				return nil
			end
			current = parent
			node = rojoNodeAt(project, current)
		end
	end
	local path: { string }, anc: RojoNode? = {}, node
	while anc ~= nil do
		table.insert(path, 1, anc.name)
		anc = anc.parent
	end
	for _, n in below do
		table.insert(path, n)
	end
	return path
end

function requires.resolve(project: Project, fromFileAbs: string, info: RequireInfo?): Resolution
	if info == nil or info.kind == "dynamic" then
		return { ok = false, reason = "require-unresolved", detail = "dynamic require argument" }
	end
	if info.kind == "string" then
		return requires.resolveString(project, fromFileAbs, info.text)
	end
	if info.kind == "ipath" then
		return resolveInstancePath(project, fromFileAbs, info.segs)
	end
	return { ok = false, reason = "require-unresolved", detail = "unknown require kind" }
end

return requires
