--!strict
--- Shared helpers: diagnostics, paths, globs, SHA-256, and string/scanner primitives.

local crypto = require("@lute/crypto")
local fs = require("@std/fs")
local pathlib = require("@std/path")
local sys = require("@std/system")

local util = {}

export type Severity = "error" | "warning" | "info"
export type Diagnostic = { severity: Severity, code: string, message: string, file: string?, line: number? }
export type Collector = {
	list: { Diagnostic },
	add: (self: Collector, severity: Severity, code: string, message: string, file: string?, line: number?) -> (),
	error: (self: Collector, code: string, message: string, file: string?, line: number?) -> (),
	warn: (self: Collector, code: string, message: string, file: string?, line: number?) -> (),
	info: (self: Collector, code: string, message: string, file: string?, line: number?) -> (),
}

function util.diagnostics(): Collector
	local list: { Diagnostic } = {}
	local function add(self: Collector, sev: Severity, code: string, msg: string, file: string?, line: number?)
		table.insert(self.list, { severity = sev, code = code, message = msg, file = file, line = line })
	end
	return {
		list = list,
		add = add,
		error = function(s, c, m, f, l)
			add(s, "error", c, m, f, l)
		end,
		warn = function(s, c, m, f, l)
			add(s, "warning", c, m, f, l)
		end,
		info = function(s, c, m, f, l)
			add(s, "info", c, m, f, l)
		end,
	}
end

function util.joinPath(...: string): string
	return tostring(pathlib.join(...))
end
function util.normPath(p: string): string
	return tostring(pathlib.normalize(p))
end
function util.relPath(from: string, to: string): string
	return (tostring(pathlib.relative(from, to)):gsub("\\", "/"))
end
function util.resolvePath(p: string): string
	return tostring(pathlib.resolve(p))
end
function util.dirname(p: string): string
	return tostring(pathlib.dirname(p))
end
function util.basename(p: string): string
	return tostring(pathlib.basename(p))
end
function util.isAbsolute(p: string): boolean
	return pathlib.isAbsolute(p)
end

function util.parentDir(p: string): string?
	local norm = util.normPath(p)
	local parent = util.dirname(norm)
	return if parent ~= norm then parent else nil
end

local CASE_INSENSITIVE_FS = sys.win32 or sys.macos
function util.canonicalKey(p: string): string
	local norm = util.normPath(p)
	return if CASE_INSENSITIVE_FS then norm:lower() else norm
end

function util.isOutsideRoot(root: string, abs: string): boolean
	local rel = util.relPath(root, abs)
	return rel == ".." or rel:sub(1, 3) == "../" or util.isAbsolute(rel)
end

function util.isInitFile(fileAbs: string): boolean
	local base = util.basename(fileAbs)
	return base:match("^init%.d%.luau$") ~= nil or base:match("^init%.luau?$") ~= nil
end

function util.stem(p: string): string
	local base = util.basename(p)
	return (if base:match("%.d%.luau$") ~= nil then base:gsub("%.d%.luau$", "") else base:gsub("%.luau?$", ""))
end

function util.pathType(p: string): string?
	local ok, kind = pcall(fs.type, p)
	return if ok then kind :: string else nil
end
function util.isDir(p: string): boolean
	return util.pathType(p) == "dir"
end
function util.isFile(p: string): boolean
	return util.pathType(p) == "file"
end

function util.readFileSafe(p: string): string?
	local ok, text = pcall(fs.readFileToString, p)
	return if ok then text :: string else nil
end

local function ensureDir(dir: string)
	local norm = util.normPath(dir)
	if norm == "" or util.isDir(norm) then
		return
	end
	local parent = util.parentDir(norm)
	if parent ~= nil then
		ensureDir(parent)
	end
	local okDir = pcall(fs.createDirectory, norm)
	if not okDir and not util.isDir(norm) then
		return
	end
end

local writeSeq = 0
function util.writeFile(path: string, content: string, atomic: boolean?)
	local dir = util.dirname(path)
	if dir ~= "" and dir ~= "." then
		ensureDir(dir)
	end
	if atomic then
		writeSeq += 1
		local tmp = string.format("%s.tmp.%d.%d", path, math.floor(os.clock() * 1e6), writeSeq)
		local okW = pcall(fs.writeStringToFile, tmp, content)
		if okW then
			local okL = pcall(fs.link, tmp, path)
			local okRm = pcall(fs.remove, tmp)
			if not okRm and util.isFile(tmp) then
				-- Temp cleanup failed; proceed if destination was committed.
			end
			if okL or util.isFile(path) then
				return
			end
		end
	end
	fs.writeStringToFile(path, content)
end

function util.sha256Hex(text: string): string
	local buf = crypto.digest(crypto.hash.sha256, text)
	local hex = table.create(32)
	for i = 0, 31 do
		hex[i + 1] = string.format("%02x", buffer.readu8(buf, i))
	end
	return table.concat(hex)
end

function util.argsAfterSeparator(processArgs: { string }): { string }
	local sep = table.find(processArgs, "--")
	return if sep ~= nil then table.move(processArgs, sep + 1, #processArgs, 1, {} :: { string }) else {}
end

function util.trim(s: string): string
	return (s:gsub("^%s+", ""):gsub("%s+$", ""))
end

function util.splitLines(text: string): { string }
	local lines = string.split(text, "\n")
	for i, l in lines do
		lines[i] = (l:gsub("\r$", ""))
	end
	if #lines > 1 and lines[#lines] == "" and text:sub(-1) == "\n" then
		table.remove(lines)
	end
	return lines
end

function util.trimEmptyLines(lines: { string }): { string }
	local first, last = 1, #lines
	while first <= last and util.trim(lines[first]) == "" do
		first += 1
	end
	while last >= first and util.trim(lines[last]) == "" do
		last -= 1
	end
	return if first <= last then table.move(lines, first, last, 1, {} :: { string }) else {}
end

function util.commonIndent(lines: { string }): string?
	local prefix: string? = nil
	for _, line in lines do
		if util.trim(line) == "" then
			continue
		end
		local indent = line:match("^[ \t]*") :: string
		if prefix == nil then
			prefix = indent
		else
			local shared, limit = 0, math.min(#prefix, #indent)
			while shared < limit and prefix:sub(shared + 1, shared + 1) == indent:sub(shared + 1, shared + 1) do
				shared += 1
			end
			prefix = prefix:sub(1, shared)
		end
		if prefix == "" then
			break
		end
	end
	return prefix
end

function util.dedent(lines: { string }): { string }
	local prefix = util.commonIndent(lines)
	if prefix == nil or prefix == "" then
		return lines
	end
	local out: { string } = {}
	for _, line in lines do
		table.insert(out, if util.trim(line) == "" then "" else line:sub(#prefix + 1))
	end
	return out
end

function util.joinDesc(lines: { string }): string
	return table.concat(util.trimEmptyLines(lines), "\n")
end

local ESCAPES: { [string]: string } = {
	['"'] = '\\"',
	["\\"] = "\\\\",
	["\b"] = "\\b",
	["\f"] = "\\f",
	["\n"] = "\\n",
	["\r"] = "\\r",
	["\t"] = "\\t",
}

function util.escapeString(s: string): string
	return (
		s:gsub('[%z\1-\31\\"]', function(c: string)
			return ESCAPES[c] or string.format("\\u%04x", string.byte(c) :: number)
		end)
	)
end

function util.closingQuote(text: string, i: number): number
	local quote, n, j = text:sub(i, i), #text, i + 1
	while j <= n do
		local cj = text:sub(j, j)
		if cj == "\\" then
			j += 2
		elseif cj == quote then
			break
		else
			j += 1
		end
	end
	return math.min(j, n)
end

function util.commentEnd(text: string, i: number): number
	local eq = text:match("^%[(=*)%[", i + 2)
	if eq ~= nil then
		local closeAt = text:find("]" .. eq .. "]", i + 4 + #eq, true)
		return if closeAt ~= nil then closeAt + #eq + 2 else #text + 1
	end
	return text:find("\n", i, true) or (#text + 1)
end

function util.scanBalanced(
	text: string,
	startIdx: number,
	depth: number,
	openCh: string,
	closeCh: string
): (number, number)
	local n, i = #text, startIdx
	while i <= n and depth > 0 do
		local ch = text:sub(i, i)
		if ch == '"' or ch == "'" or ch == "`" then
			i = util.closingQuote(text, i) + 1
		elseif ch == openCh then
			depth += 1
			i += 1
		elseif ch == closeCh and (closeCh ~= ">" or text:sub(i - 1, i - 1) ~= "-") then
			depth -= 1
			i += 1
		else
			i += 1
		end
	end
	return i, depth
end

function util.hasBalancedTypeArgs(rest: string): boolean
	if rest:sub(1, 1) ~= "<" then
		return false
	end
	local after, depth = util.scanBalanced(rest, 2, 1, "<", ">")
	return depth == 0 and after == #rest + 1
end

local function expandBraces(pattern: string): { string }
	local open = pattern:find("{", 1, true)
	if open == nil then
		return { pattern }
	end
	local depth, close: number?, parts: { string }, segStart = 0, nil, {}, open + 1
	for i = open, #pattern do
		local c = pattern:sub(i, i)
		if c == "{" then
			depth += 1
		elseif c == "}" then
			depth -= 1
			if depth == 0 then
				table.insert(parts, pattern:sub(segStart, i - 1))
				close = i
				break
			end
		elseif c == "," and depth == 1 then
			table.insert(parts, pattern:sub(segStart, i - 1))
			segStart = i + 1
		end
	end
	if close == nil then
		return { pattern }
	end
	local head, tail, out: { string } = pattern:sub(1, open - 1), pattern:sub(close + 1), {}
	for _, part in parts do
		for _, exp in expandBraces(head .. part .. tail) do
			table.insert(out, exp)
		end
	end
	return out
end

local function matchSingleGlob(pat: string, path: string): boolean
	local pSegs = string.split((pat:gsub("\\", "/"):gsub("^%./", "")), "/")
	local sSegs = string.split((path:gsub("\\", "/"):gsub("^%./", "")), "/")
	local pn, sn, memo: { [number]: boolean } = #pSegs, #sSegs, {}
	local function go(pi: number, si: number): boolean
		if pi > pn then
			return si > sn
		end
		local key = pi * (sn + 2) + si
		if memo[key] ~= nil then
			return memo[key]
		end
		local ok = false
		if pSegs[pi] == "**" then
			ok = go(pi + 1, si) or (si <= sn and go(pi, si + 1))
		elseif si <= sn then
			local rx = "^"
				.. (pSegs[pi]:gsub("([%^%$%(%)%%%.%[%]%+%-])", "%%%1"):gsub("%*", ".*"):gsub("%?", "."))
				.. "$"
			ok = sSegs[si]:match(rx) ~= nil and go(pi + 1, si + 1)
		end
		memo[key] = ok
		return ok
	end
	return go(1, 1)
end

function util.matchGlob(pattern: string, path: string): boolean
	for _, exp in expandBraces(pattern) do
		if matchSingleGlob(exp, path) then
			return true
		end
	end
	return false
end

function util.matchAnyGlob(patterns: { string }, path: string): boolean
	for _, pat in patterns do
		if util.matchGlob(pat, path) then
			return true
		end
	end
	return false
end

return util
