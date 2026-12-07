--!strict
--- Seam over Lute's `@std/syntax/parser`, linear comment lexer, `.d.luau`
--- declaration normalizer (INV-16), and `@[deprecated]` parser (INV-17).

local parser = require("@std/syntax/parser")
local util = require("./util")

export type Span = { beginLine: number, beginColumn: number, endLine: number, endColumn: number }
export type Comment = { kind: "line" | "block", text: string, span: Span, trailing: boolean }
export type DeclMeta = {
	classes: { [number]: { name: string, extends: string? } },
	functions: { [number]: { name: string } },
	globals: { [number]: { name: string } },
	classMethods: { [number]: { name: string } },
	classProps: { [number]: { name: string, readonly: boolean } },
	classIndexers: { [number]: { readonly: boolean } },
}
export type Parsed = { cst: any, lines: { string }, comments: { Comment }, decls: DeclMeta? }

local parse = {}

local LUAU_KEYWORDS: { [string]: boolean } = {}
for kw in
	("and break do else elseif end false for function if in local nil not or repeat return then true until while"):gmatch(
		"%S+"
	)
do
	LUAU_KEYWORDS[kw] = true
end
parse.LUAU_KEYWORDS = LUAU_KEYWORDS

function parse.walkNodes(root: any, visit: (node: any) -> boolean?)
	local seen: { [any]: boolean } = {}
	local function walkCst(node: any)
		if type(node) ~= "table" or seen[node] then
			return
		end
		seen[node] = true
		if visit(node) == false then
			return
		end
		for key, v in node do
			if key ~= "location" and type(v) == "table" then
				walkCst(v)
			end
		end
	end
	walkCst(root)
end

function parse.entryKind(entry: any): string
	return if type(entry) == "table" then (entry.tag or entry.kind or "") else ""
end
function parse.isTypeProperty(entry: any): boolean
	return parse.entryKind(entry) == "property"
end
function parse.isTypeIndexer(entry: any): boolean
	return parse.entryKind(entry) == "indexer"
end

function parse.unwrapExpr(node: any, includeCast: boolean?): any
	while node ~= nil do
		if node.tag == "group" then
			node = node.expression
		elseif node.tag == "instantiate" then
			node = node.expr
		elseif includeCast and node.tag == "cast" then
			node = node.operand
		else
			break
		end
	end
	return node
end

function parse.unwrapGroup(t: any): any
	while t ~= nil and t.tag == "group" do
		t = t.type
	end
	return t
end

function parse.unwrapType(node: any): any
	while node ~= nil do
		if node.tag == "group" then
			node = node.type
		elseif
			node.tag == "union"
			and node.types ~= nil
			and #node.types == 2
			and node.types[2].node ~= nil
			and node.types[2].node.tag == "optional"
		then
			node = node.types[1].node
		else
			break
		end
	end
	return node
end

function parse.sliceSpan(parsed: Parsed, span: Span?): string
	if span == nil then
		return ""
	end
	local parts: { string } = {}
	for lineNo = span.beginLine, span.endLine do
		local text = parsed.lines[lineNo] or ""
		local s = if lineNo == span.beginLine then span.beginColumn else 1
		local e = if lineNo == span.endLine then span.endColumn - 1 else #text
		table.insert(parts, text:sub(s, e))
	end
	return table.concat(parts, "\n")
end

function parse.typeSpan(typeNode: any): Span?
	if typeNode == nil or typeNode.location == nil then
		return nil
	end
	local span: Span = typeNode.location
	local close = if typeNode.kind == "typepack" and typeNode.closeParens ~= nil
		then typeNode.closeParens.location
		else nil
	if
		close ~= nil
		and (close.endLine > span.endLine or (close.endLine == span.endLine and close.endColumn > span.endColumn))
	then
		return {
			beginLine = span.beginLine,
			beginColumn = span.beginColumn,
			endLine = close.endLine,
			endColumn = close.endColumn,
		}
	end
	return span
end

--- Fast linear Luau comment lexer (handles line/block comments & quoted/long/interp strings).
local function scanComments(source: string): { Comment }
	local out: { Comment } = {}
	local n, i, line, lineStart = #source, 1, 1, 1
	local hasCode, inInterp = false, false
	local braceStack: { number } = {}

	local function advanceNewlines(fromIdx: number, toIdx: number)
		local nl = source:find("\n", fromIdx, true)
		while nl ~= nil and nl <= toIdx do
			line += 1
			lineStart = nl + 1
			nl = source:find("\n", nl + 1, true)
		end
	end

	local function skipEscape(hit: number): number
		if source:sub(hit + 1, hit + 1) == "\n" then
			line += 1
			lineStart = hit + 2
			return hit + 2
		elseif source:sub(hit + 1, hit + 2) == "\r\n" then
			line += 1
			lineStart = hit + 3
			return hit + 3
		end
		return hit + 2
	end

	local function skipLongBracket(startIdx: number, eq: string): number
		local closePat = "]" .. eq .. "]"
		local closeAt = source:find(closePat, startIdx + 2 + #eq, true)
		local endIdx = if closeAt ~= nil then closeAt + #closePat - 1 else n
		advanceNewlines(startIdx, endIdx)
		return endIdx
	end

	while i <= n do
		if inInterp then
			local hit = source:find("[\\`{\n]", i)
			if hit == nil then
				break
			end
			local c = source:sub(hit, hit)
			if c == "\\" then
				i = skipEscape(hit)
			elseif c == "\n" then
				line, lineStart, hasCode, i = line + 1, hit + 1, true, hit + 1
			elseif c == "{" then
				table.insert(braceStack, 0)
				inInterp, hasCode, i = false, true, hit + 1
			else
				inInterp, i = false, hit + 1
			end
			continue
		end

		local hit = source:find("[\"'`%-%[%]{}\n]", i)
		if hit == nil then
			break
		end
		if not hasCode and hit > i then
			local nonWs = source:find("%S", i)
			if nonWs ~= nil and nonWs < hit then
				hasCode = true
			end
		end
		i = hit
		local c = source:sub(i, i)
		if c == "\n" then
			line, lineStart, hasCode, i = line + 1, i + 1, false, i + 1
		elseif c == '"' or c == "'" then
			hasCode, i = true, i + 1
			local pat = if c == '"' then '[\\"\n]' else "[\\'\n]"
			while i <= n do
				local h = source:find(pat, i)
				if h == nil then
					i = n + 1
					break
				end
				local ch = source:sub(h, h)
				if ch == "\\" then
					i = skipEscape(h)
				elseif ch == "\n" then
					line, lineStart, hasCode, i = line + 1, h + 1, false, h + 1
					break
				else
					i = h + 1
					break
				end
			end
		elseif c == "`" then
			hasCode, inInterp, i = true, true, i + 1
		elseif c == "{" then
			hasCode, i = true, i + 1
			if #braceStack > 0 then
				braceStack[#braceStack] += 1
			end
		elseif c == "}" then
			hasCode, i = true, i + 1
			if #braceStack > 0 then
				if braceStack[#braceStack] > 0 then
					braceStack[#braceStack] -= 1
				else
					table.remove(braceStack)
					inInterp = true
				end
			end
		elseif c == "-" and source:sub(i + 1, i + 1) == "-" then
			local beginLine, beginCol, trailing = line, i - lineStart + 1, hasCode
			local eq = source:match("^%[(=*)%[", i + 2)
			if eq ~= nil then
				local endIdx = skipLongBracket(i + 2, eq)
				table.insert(out, {
					kind = "block",
					text = source:sub(i, endIdx),
					span = {
						beginLine = beginLine,
						beginColumn = beginCol,
						endLine = line,
						endColumn = endIdx - lineStart + 2,
					},
					trailing = trailing,
				})
				i = endIdx + 1
			else
				local nl = source:find("\n", i + 2, true)
				local endIdx = if nl ~= nil then nl - 1 else n
				if endIdx >= i and source:sub(endIdx, endIdx) == "\r" then
					endIdx -= 1
				end
				table.insert(out, {
					kind = "line",
					text = source:sub(i, endIdx),
					span = {
						beginLine = beginLine,
						beginColumn = beginCol,
						endLine = beginLine,
						endColumn = endIdx - lineStart + 2,
					},
					trailing = trailing,
				})
				i = if nl ~= nil then nl else n + 1
			end
		elseif c == "[" then
			hasCode = true
			local eq = source:match("^%[(=*)%[", i)
			i = if eq ~= nil then skipLongBracket(i, eq) + 1 else i + 1
		else
			hasCode, i = true, i + 1
		end
	end
	return out
end

local function describeParseError(raw: string): (string, number?)
	local body = raw:match("parsing failed:%s*(.*)$") or raw:gsub("^[^\n]-:%d+: ", "")
	local lines: { string } = {}
	local first: number? = nil
	for _, text in util.splitLines(body) do
		local l, col, msg = text:match("^%((%d+), (%d+)%) %- %(%d+, %d+%): (.*)$")
		if l ~= nil and col ~= nil and msg ~= nil then
			local oneBased = (tonumber(l) :: number) + 1
			first = first or oneBased
			table.insert(lines, string.format("%d:%d: %s", oneBased, (tonumber(col) :: number) + 1, msg))
		elseif util.trim(text) ~= "" then
			table.insert(lines, text)
		end
	end
	return table.concat(lines, "\n"), first
end

local function safeIdent(name: string): string
	return if LUAU_KEYWORDS[name] then string.rep("_", #name) else name
end

--- Splits `line` into `(code, comment, nextBlockEq)`, blanking inline `--[[...]]` to spaces (INV-16).
local function splitCodeAndComment(line: string, inBlock: string?): (string, string, string?)
	local n, i, runStart, parts = #line, 1, 1, {} :: { string }
	if inBlock ~= nil then
		local closePat = "]" .. inBlock .. "]"
		local closeAt = line:find(closePat, 1, true)
		if closeAt == nil then
			return "", line, inBlock
		end
		local after = closeAt + #closePat
		table.insert(parts, string.rep(" ", after - 1))
		i, runStart = after, after
	end
	while i <= n do
		local hit = line:find("[\"'%-]", i)
		if hit == nil then
			break
		end
		i = hit
		local c = line:sub(i, i)
		if c == '"' or c == "'" then
			i = util.closingQuote(line, i) + 1
		elseif line:sub(i + 1, i + 1) == "-" then
			local eq = line:match("^%[(=*)%[", i + 2)
			if i > runStart then
				table.insert(parts, line:sub(runStart, i - 1))
			end
			if eq ~= nil then
				local closePat = "]" .. eq .. "]"
				local closeAt = line:find(closePat, i + 4 + #eq, true)
				if closeAt ~= nil then
					local after = closeAt + #closePat
					table.insert(parts, string.rep(" ", after - i))
					i, runStart = after, after
				else
					return table.concat(parts), line:sub(i), eq
				end
			else
				return table.concat(parts), line:sub(i), nil
			end
		else
			i += 1
		end
	end
	if runStart <= n then
		table.insert(parts, line:sub(runStart))
	end
	return table.concat(parts), "", nil
end

local function updateBracketDepth(code: string, startIdx: number, depth: number): number
	local n, i = #code, startIdx
	while i <= n do
		local c = code:sub(i, i)
		if c == '"' or c == "'" then
			i = util.closingQuote(code, i) + 1
		else
			if c == "(" or c == "{" or c == "[" or c == "<" then
				depth += 1
			elseif c == ")" or c == "}" or c == "]" or (c == ">" and code:sub(i - 1, i - 1) ~= "-") then
				depth = math.max(0, depth - 1)
			end
			i += 1
		end
	end
	return depth
end

local function isTypeContinuation(code: string, nextCode: string?): boolean
	return code:match("[,|&:]%s*$") ~= nil
		or code:match("%->%s*$") ~= nil
		or (nextCode ~= nil and (nextCode:match("^%s*[|&:]") ~= nil or nextCode:match("^%s*%->") ~= nil))
end

local function advanceFnScan(
	code: string,
	stage: string,
	depth: number,
	seenRet: boolean,
	nextCode: string?
): (boolean, string, number, boolean)
	local n, i = #code, 1
	while i <= n do
		local c = code:sub(i, i)
		if c == '"' or c == "'" then
			seenRet = seenRet or stage == "return"
			i = util.closingQuote(code, i) + 1
		elseif stage == "generics" then
			if depth > 0 or c == "<" then
				i, depth =
					util.scanBalanced(code, if depth > 0 then i else i + 1, if depth > 0 then depth else 1, "<", ">")
				if depth == 0 then
					stage = "params"
				end
			elseif c:match("%s") then
				i += 1
			else
				stage = "params"
			end
		elseif stage == "params" then
			if depth > 0 or c == "(" then
				i, depth =
					util.scanBalanced(code, if depth > 0 then i else i + 1, if depth > 0 then depth else 1, "(", ")")
				if depth == 0 then
					stage = "afterParams"
				end
			else
				i += 1
			end
		elseif stage == "afterParams" then
			if c:match("%s") then
				i += 1
			elseif c == ":" then
				stage, depth, seenRet, i = "return", 0, false, i + 1
			else
				return true, "done", 0, false
			end
		else
			seenRet = seenRet or code:find("%S", i) ~= nil
			depth = updateBracketDepth(code, i, depth)
			break
		end
	end
	if stage == "afterParams" and (nextCode == nil or nextCode:match("^%s*:") == nil) then
		return true, "done", 0, false
	elseif stage == "return" and seenRet and depth == 0 and not isTypeContinuation(code, nextCode) then
		return true, "done", 0, true
	end
	return false, stage, depth, seenRet
end

local function normalizeDeclarations(lines: { string }): (string, { string }, DeclMeta, boolean)
	local codeLines, commentParts, nextCodes = {} :: { string }, {} :: { string }, {} :: { [number]: string }
	local inBlock: string? = nil
	for idx, l in lines do
		local c, cm, nb = splitCodeAndComment(l, inBlock)
		inBlock, codeLines[idx], commentParts[idx] = nb, c, cm
	end
	local upcoming: string? = nil
	for idx = #lines, 1, -1 do
		nextCodes[idx] = upcoming :: any
		if util.trim(codeLines[idx]) ~= "" then
			upcoming = codeLines[idx]
		end
	end

	local outLines, sliceLines = table.clone(lines), table.clone(lines)
	local decls: DeclMeta =
		{ classes = {}, functions = {}, globals = {}, classMethods = {}, classProps = {}, classIndexers = {} }
	local anyDeclared, inClass, pendingIndexer, pendingType = false, false, false, false
	local typeDepth, fnDepth, fnSeenRet = 0, 0, false
	local fnStage: string? = nil

	local function finishFn(idx: number, rewritten: string, tail: string, comment: string)
		local cleanTail, cleanRew = (tail:gsub(";%s*$", "")), (rewritten:gsub(";%s*$", ""))
		sliceLines[idx] = cleanRew .. comment
		local done, stage, depth, seen = advanceFnScan(cleanTail, "generics", 0, false, nextCodes[idx])
		if done then
			outLines[idx] = cleanRew .. " end" .. comment
		else
			outLines[idx], fnStage, fnDepth, fnSeenRet = cleanRew .. comment, stage, depth, seen
		end
	end

	for idx = 1, #lines do
		local code, comment, nextCode = codeLines[idx], commentParts[idx], nextCodes[idx]
		if util.trim(code) == "" then
			continue
		end
		if fnStage ~= nil then
			local clean = (code:gsub(";%s*$", ""))
			local done, stage, depth, seen = advanceFnScan(clean, fnStage, fnDepth, fnSeenRet, nextCode)
			if done then
				outLines[idx], fnStage = clean .. " end" .. comment, nil
			else
				fnStage, fnDepth, fnSeenRet = stage, depth, seen
			end
		elseif pendingIndexer then
			local clean = (code:gsub(";%s*$", ""))
			typeDepth = updateBracketDepth(clean, 1, typeDepth)
			if typeDepth == 0 and not isTypeContinuation(clean, nextCode) then
				outLines[idx], pendingIndexer = clean .. "}" .. comment, false
			end
		elseif typeDepth > 0 or pendingType then
			typeDepth = updateBracketDepth(code, 1, typeDepth)
			pendingType = typeDepth == 0 and isTypeContinuation(code, nextCode)
		elseif not inClass then
			local pre, _, name, rest = code:match("^(%s*)declare%s+(class)%s+([A-Za-z_][A-Za-z0-9_]*)(.*)$")
			if pre == nil then
				pre, _, name, rest = code:match("^(%s*)declare%s+(extern%s+type)%s+([A-Za-z_][A-Za-z0-9_]*)(.*)$")
			end
			if pre ~= nil and name ~= nil and rest ~= nil then
				anyDeclared = true
				local tail = rest
				if tail:match("^%s*<") ~= nil then
					local openIdx = tail:find("<", 1, true) :: number
					local after = util.scanBalanced(tail, openIdx + 1, 1, "<", ">")
					tail = tail:sub(after)
				end
				decls.classes[idx] = { name = name, extends = tail:match("^%s*extends%s+([A-Za-z_][A-Za-z0-9_%.]*)") }
				local oneLine = rest:match("%send%s*;?%s*$") ~= nil or rest:match("^end%s*;?%s*$") ~= nil
				inClass = not oneLine
				outLines[idx] = pre .. (if oneLine then "do end" else "do") .. comment
				continue
			end
			local aPre, fnName, fnAfter = code:match("^(.-)declare%s+function%s+([A-Za-z_][A-Za-z0-9_]*)(.*)$")
			if aPre ~= nil and fnName ~= nil and fnAfter ~= nil then
				anyDeclared, decls.functions[idx] = true, { name = fnName }
				finishFn(idx, aPre .. "local   function " .. safeIdent(fnName) .. fnAfter, fnAfter, comment)
				continue
			end
			local gPre, gName, gRest = code:match("^(%s*)declare%s+([A-Za-z_][A-Za-z0-9_]*)(%s*:.*)$")
			if gPre ~= nil and gName ~= nil and gRest ~= nil then
				anyDeclared, decls.globals[idx] = true, { name = gName }
				local clean = (gRest:gsub(";%s*$", ""))
				local rew = gPre .. "local   " .. safeIdent(gName) .. clean .. comment
				outLines[idx], sliceLines[idx] = rew, rew
				typeDepth = updateBracketDepth(clean, 1, 0)
				pendingType = typeDepth == 0 and isTypeContinuation(clean, nextCode)
			end
		elseif code:match("^%s*end%s*;?%s*$") ~= nil then
			inClass, outLines[idx] = false, (code:gsub(";%s*$", "")) .. comment
		else
			local fPre, fnName, fnAfter = code:match("^(.-function%s+)([A-Za-z_][A-Za-z0-9_]*)(.*)$")
			if fPre ~= nil and fnName ~= nil and fnAfter ~= nil then
				decls.classMethods[idx] = { name = fnName }
				finishFn(idx, fPre .. safeIdent(fnName) .. fnAfter, fnAfter, comment)
				continue
			end
			local _, endMod = code:find("^%s*read%s+")
			local isRead = endMod ~= nil
			if endMod == nil then
				_, endMod = code:find("^%s*write%s+")
				if endMod == nil then
					_, endMod = code:find("^%s*")
				end
			end
			local restPos = (endMod or 0) + 1
			if code:sub(restPos, restPos) == "[" then
				local body = (code:sub(restPos):gsub(";%s*$", ""))
				decls.classIndexers[idx], sliceLines[idx] = { readonly = isRead }, "type _={" .. body .. comment
				local d = updateBracketDepth(body, 1, 0)
				if d == 0 and not isTypeContinuation(body, nextCode) then
					outLines[idx] = "type _={" .. body .. "}" .. comment
				else
					outLines[idx], typeDepth, pendingIndexer = "type _={" .. body .. comment, d, true
				end
			else
				local propName, colonPos, propRest = code:match("^([A-Za-z_][A-Za-z0-9_]*)%s*:()(.*)$", restPos)
				if propName ~= nil and colonPos ~= nil and propRest ~= nil then
					decls.classProps[idx] = { name = propName, readonly = isRead }
					local col, clean = (colonPos :: number) - 1, (propRest:gsub(";%s*$", ""))
					local rew = "type _=" .. (if col >= 7 then string.rep(" ", col - 7) else "") .. clean .. comment
					outLines[idx], sliceLines[idx] = rew, rew
					typeDepth = updateBracketDepth(clean, 1, 0)
					pendingType = typeDepth == 0 and isTypeContinuation(clean, nextCode)
				else
					typeDepth = updateBracketDepth(code, 1, typeDepth)
					pendingType = typeDepth == 0 and isTypeContinuation(code, nextCode)
				end
			end
		end
	end
	return table.concat(outLines, "\n"), sliceLines, decls, anyDeclared
end

function parse.parse(source: string): (Parsed?, string?, number?)
	local ok, result = pcall(parser.parse, source)
	local lines = util.splitLines(source)
	local decls: DeclMeta? = nil
	if not ok and source:find("declare", 1, true) ~= nil then
		local normalized, sliceLines, meta, anyDeclared = normalizeDeclarations(lines)
		if anyDeclared then
			local okNorm, normResult = pcall(parser.parse, normalized)
			result = normResult
			if okNorm then
				ok, lines, decls = true, sliceLines, meta
			end
		end
	end
	if not ok then
		local errMsg, errLine = describeParseError(tostring(result))
		return nil, errMsg, errLine
	end
	return { cst = result, lines = lines, comments = scanComments(source), decls = decls }, nil, nil
end

function parse.effectiveStartLine(stat: any): number
	local line = stat.location.beginLine
	local attrs = if stat ~= nil and type(stat.func) == "table" then stat.func.attributes else nil
	local first = if type(attrs) == "table" then attrs[1] else nil
	if first ~= nil then
		if first.location and first.location.beginLine < line then
			line = first.location.beginLine
		end
		for _, tr in
			(if first.token ~= nil and type(first.token.leadingTrivia) == "table" then first.token.leadingTrivia else {})
		do
			if tr.text ~= nil and tr.text:sub(1, 2) == "@[" and tr.location.beginLine < line then
				return tr.location.beginLine
			end
		end
	end
	return line
end

local UNESCAPE: { [string]: string } =
	{ a = "\a", b = "\b", f = "\f", n = "\n", r = "\r", t = "\t", v = "\v", ["\\"] = "\\", ['"'] = '"', ["'"] = "'" }

local function parseLuauString(raw: string, i: number): (string?, number)
	local n, c = #raw, raw:sub(i, i)
	if c == '"' or c == "'" then
		local out: { string } = {}
		local j = i + 1
		while j <= n do
			local ch = raw:sub(j, j)
			if ch == c then
				return table.concat(out), j + 1
			elseif ch == "\\" and j < n then
				local nxt = raw:sub(j + 1, j + 1)
				if UNESCAPE[nxt] ~= nil or nxt == "\n" then
					table.insert(out, UNESCAPE[nxt] or "\n")
					j += 2
				elseif nxt == "x" and tonumber(raw:sub(j + 2, j + 3), 16) ~= nil then
					table.insert(out, string.char(tonumber(raw:sub(j + 2, j + 3), 16) :: number))
					j += 4
				elseif nxt == "u" and raw:sub(j + 2, j + 2) == "{" then
					local closeB = raw:find("}", j + 3, true)
					local cp = if closeB ~= nil then tonumber(raw:sub(j + 3, closeB - 1), 16) else nil
					if cp ~= nil and closeB ~= nil then
						local ok, u = pcall(utf8.char, cp)
						if ok then
							table.insert(out, u)
						end
						j = closeB + 1
					else
						j += 2
					end
				elseif nxt:match("%d") then
					local digits = raw:match("^%d%d?%d?", j + 1) :: string
					local byte = tonumber(digits)
					if byte ~= nil and byte <= 255 then
						table.insert(out, string.char(byte))
					end
					j += 1 + #digits
				else
					table.insert(out, nxt)
					j += 2
				end
			else
				table.insert(out, ch)
				j += 1
			end
		end
		return nil, n + 1
	elseif c == "[" then
		local eq = raw:match("^%[(=*)%[", i)
		if eq ~= nil then
			local bodyStart, closePat = i + 2 + #eq, "]" .. eq .. "]"
			local closeAt = raw:find(closePat, bodyStart, true)
			if closeAt ~= nil then
				local body = raw:sub(bodyStart, closeAt - 1):gsub("^\r?\n", "")
				return body, closeAt + #closePat
			end
		end
	end
	return nil, i
end

--- Parses top-level `key = <string>` pairs inside `@[deprecated { ... }]` (INV-17).
local function parseDeprecatedTable(raw: string): (string?, string?)
	local brace = raw:find("{", 1, true)
	if brace == nil then
		return nil, nil
	end
	local n, i, fields = #raw, brace + 1, {} :: { [string]: string }
	local function skip()
		while i <= n do
			local wsEnd = select(2, raw:find("^%s+", i))
			if wsEnd ~= nil then
				i = wsEnd + 1
			elseif raw:sub(i, i + 1) == "--" then
				i = util.commentEnd(raw, i)
			else
				break
			end
		end
	end
	while i <= n do
		skip()
		if i > n or raw:sub(i, i) == "}" then
			break
		end
		local kStart, kEnd = raw:find("^[%a_][%w_]*", i)
		if kStart == nil or kEnd == nil then
			break
		end
		local key = raw:sub(kStart, kEnd)
		i = kEnd + 1
		skip()
		if raw:sub(i, i) ~= "=" then
			break
		end
		i += 1
		skip()
		local val, nextI = parseLuauString(raw, i)
		if val ~= nil then
			fields[key], i = val, nextI
		else
			local depth = 0
			while i <= n do
				local ch = raw:sub(i, i)
				if ch == '"' or ch == "'" then
					i = util.closingQuote(raw, i) + 1
				elseif ch == "-" and raw:sub(i + 1, i + 1) == "-" then
					i = util.commentEnd(raw, i)
				elseif ch == "{" or ch == "(" or ch == "[" then
					depth, i = depth + 1, i + 1
				elseif ch == "}" or ch == ")" or ch == "]" then
					if depth == 0 then
						break
					end
					depth, i = depth - 1, i + 1
				elseif (ch == "," or ch == ";") and depth == 0 then
					break
				else
					i += 1
				end
			end
		end
		skip()
		if raw:sub(i, i) == "," or raw:sub(i, i) == ";" then
			i += 1
		end
	end
	return fields.reason, fields.use
end

function parse.extractDeprecationAttr(parsed: Parsed?, fnNode: any): { note: string? }?
	local attrs = if fnNode ~= nil then fnNode.attributes else nil
	if type(attrs) ~= "table" then
		return nil
	end
	for _, attr in attrs do
		local tokText = if attr.token ~= nil then attr.token.text else nil
		if tokText ~= "@deprecated" and tokText ~= "deprecated" then
			continue
		end
		local note: string? = nil
		if parsed ~= nil and attr.location ~= nil then
			local reason, use = parseDeprecatedTable(parse.sliceSpan(parsed, attr.location))
			if reason ~= nil and use ~= nil then
				note = string.format("%s (use `%s` instead)", reason, use)
			elseif reason ~= nil then
				note = reason
			elseif use ~= nil then
				note = string.format("Use `%s` instead.", use)
			end
		end
		return { note = note }
	end
	return nil
end

local function setmetatableClassLocal(callNode: any): any?
	callNode = parse.unwrapExpr(callNode, true)
	local func = if callNode ~= nil and callNode.tag == "call" then parse.unwrapExpr(callNode.func, true) else nil
	if func == nil or func.tag ~= "global" or func.name.text ~= "setmetatable" then
		return nil
	end
	local second: any = if callNode.arguments ~= nil and callNode.arguments[2] ~= nil
		then parse.unwrapExpr(callNode.arguments[2].node, true)
		else nil
	return if second ~= nil and second.tag == "local" then second["local"] else nil
end

function parse.setmetatableTypeClassLocal(typeNode: any): any?
	typeNode = parse.unwrapType(typeNode)
	if typeNode == nil then
		return nil
	end
	if typeNode.tag == "typeof" then
		return setmetatableClassLocal(typeNode.expression)
	end
	if
		typeNode.tag ~= "reference"
		or typeNode.prefix ~= nil
		or typeNode.name == nil
		or typeNode.name.text ~= "setmetatable"
		or typeNode.parameters == nil
	then
		return nil
	end
	local arg: any = if typeNode.parameters[2] ~= nil then parse.unwrapType(typeNode.parameters[2].node) else nil
	local expr: any = if arg ~= nil and arg.tag == "typeof" then parse.unwrapExpr(arg.expression, true) else nil
	return if expr ~= nil and expr.tag == "local" then expr["local"] else nil
end

function parse.constructedClassLocal(fnNode: any): any?
	local stats = fnNode and fnNode.body and fnNode.body.statements
	local last = if stats ~= nil then stats[#stats] else nil
	local first = if last ~= nil and last.tag == "return" and last.expressions ~= nil then last.expressions[1] else nil
	if first == nil or first.node == nil then
		return nil
	end
	local retExpr = parse.unwrapExpr(first.node, true)
	local classLocal = setmetatableClassLocal(retExpr)
	if classLocal == nil and retExpr ~= nil and retExpr.tag == "local" then
		for _, stat in stats do
			if stat.tag == "local" and stat.values ~= nil then
				for i, varPair in stat.variables do
					if varPair.node == retExpr["local"] and stat.values[i] ~= nil then
						return setmetatableClassLocal(stat.values[i].node)
					end
				end
			end
		end
	end
	return classLocal
end

return parse
