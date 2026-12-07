--!strict
--- Segment arrays of plain text interleaved with reference segments cut at CST
--- `reference` positions. Resolution metadata lives in weak `REF_META` (zero `__` keys).
--- Tracks nested function-type generic scopes (INV-07) and built-in Luau type functions.

local comments = require("./comments")
local parseMod = require("./parse")
local util = require("./util")

type Parsed = parseMod.Parsed
type Span = parseMod.Span

export type RefMeta = { name: string, prefix: string?, tag: boolean?, scope: string? }
export type Seg = string | { text: string, id: string? }
export type Generic = { name: string, isPack: boolean, default: { Seg }? }
export type Field = { name: string, type: { Seg }?, doc: string?, line: number?, docInDisplay: boolean? }
export type LineFacts = { [string]: { line: number?, docInDisplay: boolean } }

type RefSpan = { name: string, prefix: string?, line: number, column: number, endLine: number, endColumn: number }
type FieldScanState = {
	parsed: Parsed,
	typeSpan: Span,
	claimIndex: { [number]: comments.DocBlock },
	trailingIndex: comments.TrailingIndex,
	generics: { [string]: boolean }?,
	lineOf: { [number]: number },
	fields: { Field },
	facts: LineFacts,
	ambiguous: { [string]: boolean },
	usedLines: { [number]: boolean },
}

local BUILTIN_TYPE_FNS: { [string]: boolean } =
	{ keyof = true, index = true, rawget = true, union = true, intersection = true, negation = true }
local REF_META: { [any]: RefMeta } = setmetatable({}, { __mode = "k" }) :: any
local tagCache: { [string]: { Seg } } = {}

local segs = {}

function segs.ref(text: string, name: string, prefix: string?, tag: boolean?, scope: string?): Seg
	local s: any = { text = text }
	REF_META[s] = { name = name, prefix = prefix, tag = tag, scope = scope }
	return s
end

function segs.meta(seg: any): RefMeta?
	return if type(seg) == "table" then REF_META[seg] else nil
end

function segs.setScope(seg: any, scope: string)
	local m = segs.meta(seg)
	if m ~= nil and m.scope == nil then
		m.scope = scope
	end
end

function segs.text(list: { Seg }, from: number?): string
	local parts: { string } = {}
	for i = from or 1, #list do
		local seg = list[i]
		table.insert(parts, if type(seg) == "string" then seg else seg.text)
	end
	return table.concat(parts)
end

local function extendGenerics(base: { [string]: boolean }?, gList: any, pList: any): { [string]: boolean }?
	if gList == nil and pList == nil then
		return base
	end
	local merged: { [string]: boolean } = if base ~= nil then table.clone(base) else {}
	for _, list in { gList, pList } do
		if list ~= nil then
			for _, pair in list do
				if pair.node ~= nil and pair.node.name ~= nil then
					merged[pair.node.name.text] = true
				end
			end
		end
	end
	return merged
end

local function collectRefs(typeNode: any, outerGenerics: { [string]: boolean }?): { RefSpan }
	local found: { RefSpan } = {}
	local seen: { [any]: boolean } = {}
	local function walk(node: any, scopeGen: { [string]: boolean }?)
		if type(node) ~= "table" or seen[node] or node.kind == "token" then
			return
		end
		seen[node] = true
		local childGen = scopeGen
		if node.tag == "function" and (node.generics ~= nil or node.genericPacks ~= nil) then
			childGen = extendGenerics(scopeGen, node.generics, node.genericPacks)
		elseif node.tag == "reference" and node.name ~= nil then
			local name, prefix = node.name.text, if node.prefix ~= nil then node.prefix.text else nil
			local skip = prefix == nil
				and ((scopeGen ~= nil and scopeGen[name]) or (BUILTIN_TYPE_FNS[name] and node.parameters ~= nil))
			if not skip then
				local nl = node.name.location or node.location
				table.insert(found, {
					name = name,
					prefix = prefix,
					line = node.location.beginLine,
					column = node.location.beginColumn,
					endLine = nl.endLine,
					endColumn = nl.endColumn,
				})
			end
		end
		for key, v in node do
			if key ~= "location" and type(v) == "table" then
				walk(v, childGen)
			end
		end
	end
	walk(typeNode, outerGenerics)
	table.sort(found, function(a, b)
		return if a.line ~= b.line then a.line < b.line else a.column < b.column
	end)
	return found
end

local function cutLines(
	parsed: Parsed,
	typeNode: any,
	generics: { [string]: boolean }?
): ({ { Seg } }, { [number]: boolean })
	local span = parseMod.typeSpan(typeNode) :: Span
	local refs, refIndex, out, midRef =
		collectRefs(typeNode, generics), 1, {} :: { { Seg } }, {} :: { [number]: boolean }
	local pendingEndLine: number?, pendingEndCol = nil, 0
	for lineNo = span.beginLine, span.endLine do
		local lineText = parsed.lines[lineNo] or ""
		local startCol = if lineNo == span.beginLine then span.beginColumn else 1
		local trimmed = lineText:sub(startCol, if lineNo == span.endLine then span.endColumn - 1 else #lineText)
		local pieces, cursor, outIdx = {} :: { Seg }, 1, lineNo - span.beginLine + 1
		if pendingEndLine ~= nil then
			if lineNo < pendingEndLine then
				cursor, midRef[outIdx] = #trimmed + 1, true
			else
				cursor, pendingEndLine, pendingEndCol = math.max(1, pendingEndCol - startCol + 1), nil, 0
			end
		end
		while refIndex <= #refs and refs[refIndex].line == lineNo do
			local ref = refs[refIndex]
			refIndex += 1
			local pos = ref.column - startCol + 1
			local sameLine = ref.endLine == lineNo
			local endPos = ref.endColumn - startCol + 1
			if
				pos < cursor
				or (sameLine and (endPos - 1 > #trimmed or endPos <= pos))
				or (
					not sameLine
					and (
						pos > #trimmed
						or ref.endLine > span.endLine
						or (ref.endLine == span.endLine and ref.endColumn > span.endColumn)
					)
				)
			then
				continue
			end
			if pos > cursor then
				table.insert(pieces, trimmed:sub(cursor, pos - 1))
			end
			table.insert(
				pieces,
				segs.ref(if ref.prefix ~= nil then ref.prefix .. "." .. ref.name else ref.name, ref.name, ref.prefix)
			)
			if sameLine then
				cursor = endPos
			else
				cursor, pendingEndLine, pendingEndCol, midRef[outIdx] = #trimmed + 1, ref.endLine, ref.endColumn, true
			end
		end
		if cursor <= #trimmed then
			table.insert(pieces, trimmed:sub(cursor))
		end
		table.insert(out, pieces)
	end
	return out, midRef
end

--- Single-pass comment strip and whitespace collapse outside quoted literals.
local function cleanInlineSafe(text: string): string
	if text:find("[\"'`]") == nil and text:find("--", 1, true) == nil then
		return (text:gsub("%s+", " "))
	end
	local parts, n, runStart, i = {} :: { string }, #text, 1, 1
	local function flush(toIdx: number)
		if toIdx >= runStart then
			local chunk = (text:sub(runStart, toIdx):gsub("%s+", " "))
			local prev = parts[#parts]
			if prev ~= nil and prev:sub(-1) == " " and chunk:sub(1, 1) == " " then
				chunk = chunk:sub(2)
			end
			table.insert(parts, chunk)
		end
	end
	while i <= n do
		local c = text:sub(i, i)
		if c == '"' or c == "'" or c == "`" then
			flush(i - 1)
			local closeAt = util.closingQuote(text, i)
			table.insert(parts, text:sub(i, closeAt))
			i, runStart = closeAt + 1, closeAt + 1
		elseif c == "-" and text:sub(i + 1, i + 1) == "-" then
			flush(i - 1)
			i = util.commentEnd(text, i)
			runStart = i
		else
			i += 1
		end
	end
	flush(n)
	return table.concat(parts)
end

function segs.canonical(list: { Seg }): { Seg }
	local out: { Seg } = {}
	for _, seg in list do
		if type(seg) == "string" then
			if seg ~= "" then
				local last = out[#out]
				if type(last) == "string" then
					out[#out] = last .. seg
				else
					table.insert(out, seg)
				end
			end
		else
			table.insert(out, seg)
		end
	end
	return out
end

local function joinLines(lines: { { Seg } }, midRef: { [number]: boolean }?): { Seg }
	local flat: { Seg } = {}
	for i, line in lines do
		if i > 1 and (midRef == nil or not midRef[i - 1]) then
			table.insert(flat, "\n")
		end
		table.move(line, 1, #line, #flat + 1, flat)
	end
	return flat
end

function segs.inline(parsed: Parsed?, typeNode: any, generics: { [string]: boolean }?): { Seg }?
	if parsed == nil or typeNode == nil or typeNode.location == nil then
		return nil
	end
	local lines, midRef = cutLines(parsed, typeNode, generics)
	local out = segs.canonical(joinLines(lines, midRef))
	for i, seg in out do
		if type(seg) == "string" then
			out[i] = cleanInlineSafe(seg)
		end
	end
	if type(out[1]) == "string" then
		out[1] = (out[1] :: string):gsub("^%s+", "")
	end
	if type(out[#out]) == "string" then
		out[#out] = (out[#out] :: string):gsub("%s+$", "")
	end
	return segs.canonical(out)
end

function segs.block(
	parsed: Parsed?,
	typeNode: any,
	generics: { [string]: boolean }?,
	declLine: number?
): ({ { Seg } }?, { [number]: number })
	if parsed == nil or typeNode == nil or typeNode.location == nil then
		return nil, {}
	end
	local rawLines, midRef = cutLines(parsed, typeNode, generics)
	local lines, srcLines = {} :: { { Seg } }, {} :: { { number } }
	for k, rawLine in rawLines do
		local srcLine = typeNode.location.beginLine + k - 1
		if k > 1 and midRef[k - 1] then
			table.move(rawLine, 1, #rawLine, #lines[#lines] + 1, lines[#lines])
			table.insert(srcLines[#srcLines], srcLine)
		else
			table.insert(lines, rawLine)
			table.insert(srcLines, { srcLine })
		end
	end
	if #lines > 1 then
		local texts: { string } = {}
		for i = 2, #lines do
			table.insert(texts, segs.text(lines[i]))
		end
		local prefix = util.commonIndent(texts)
		if declLine ~= nil and prefix ~= nil then
			local declIndent = ((parsed.lines[declLine] or ""):match("^[ \t]*")) :: string
			if prefix:sub(1, #declIndent) == declIndent then
				prefix = declIndent
			end
		end
		if prefix ~= nil and prefix ~= "" then
			for i = 2, #lines do
				if type(lines[i][1]) == "string" then
					lines[i][1] = (lines[i][1] :: string):sub(#prefix + 1)
				end
			end
		end
	end
	if lines[1] ~= nil and type(lines[1][1]) == "string" then
		lines[1][1] = (lines[1][1] :: string):gsub("^%s+", "")
	end
	local out, lineOf = {} :: { { Seg } }, {} :: { [number]: number }
	for i, line in lines do
		if util.trim(segs.text(line)) ~= "" then
			table.insert(out, segs.canonical(line))
			for _, srcLine in srcLines[i] do
				lineOf[srcLine] = #out
			end
		end
	end
	return out, lineOf
end

local function lexicalSegs(display: string): { Seg }
	local out, cursor, i, n = {} :: { Seg }, 1, 1, #display
	while i <= n do
		local c = display:sub(i, i)
		if c == '"' or c == "'" or c == "`" then
			i = util.closingQuote(display, i) + 1
		elseif c:match("[%a_]") ~= nil then
			local start, stop = display:find("^[%w_]+", i)
			local prefixText: string?, name = nil, display:sub(start :: number, stop :: number)
			if display:sub((stop :: number) + 1, (stop :: number) + 1) == "." then
				local s2, e2 = display:find("^[%a_][%w_]*", (stop :: number) + 2)
				if s2 ~= nil then
					prefixText, name, stop = name, display:sub(s2, e2 :: number), e2
				end
			end
			if display:match("^%s*%??%s*:", (stop :: number) + 1) == nil then
				if start :: number > cursor then
					table.insert(out, display:sub(cursor, (start :: number) - 1))
				end
				table.insert(
					out,
					segs.ref(if prefixText ~= nil then prefixText .. "." .. name else name, name, prefixText)
				)
				cursor = (stop :: number) + 1
			end
			i = (stop :: number) + 1
		elseif c:match("%d") ~= nil then
			i = (select(2, display:find("^[%w_%.]+", i)) :: number) + 1
		else
			i += 1
		end
	end
	if cursor <= n then
		table.insert(out, display:sub(cursor))
	end
	return segs.canonical(out)
end

function segs.clone(list: { Seg }, generics: { [string]: boolean }?, asTag: boolean?): { Seg }
	local out: { Seg } = {}
	for _, seg in list do
		if type(seg) == "string" then
			table.insert(out, seg)
		else
			local m = segs.meta(seg)
			if m ~= nil and m.prefix == nil and generics ~= nil and generics[m.name] then
				table.insert(out, seg.text)
			elseif m ~= nil then
				table.insert(out, segs.ref(seg.text, m.name, m.prefix, if asTag ~= nil then asTag else m.tag, m.scope))
			else
				table.insert(out, { text = seg.text, id = seg.id })
			end
		end
	end
	return segs.canonical(out)
end

function segs.fromTag(display: string, generics: { [string]: boolean }?): { Seg }
	local cached = tagCache[display]
	if cached == nil then
		local parsed = parseMod.parse("type _ = " .. display)
		local stat: any = if parsed ~= nil and #parsed.cst.root.statements == 1
			then parsed.cst.root.statements[1]
			else nil
		if parsed ~= nil and stat ~= nil and stat.tag == "typealias" and stat.type ~= nil then
			local lines, midRef = cutLines(parsed, stat.type, nil)
			cached = segs.canonical(joinLines(lines, midRef))
		end
		cached = cached or lexicalSegs(display)
		tagCache[display] = cached
	end
	return segs.clone(cached, generics, true)
end

local function recordLineFact(st: FieldScanState, name: string, keyLine: number, inDisplay: boolean)
	if st.ambiguous[name] then
		return
	end
	if st.facts[name] ~= nil then
		st.facts[name], st.ambiguous[name] = nil, true
		return
	end
	if not st.usedLines[keyLine] then
		st.usedLines[keyLine] = true
		st.facts[name] = { line = st.lineOf[keyLine], docInDisplay = inDisplay }
	end
end

local function gatherTableFieldFacts(st: FieldScanState, rawNode: any, own: boolean)
	local node = parseMod.unwrapType(rawNode)
	if node == nil then
		return
	end
	if node.tag == "table" and node.entries ~= nil then
		local propEntries: { any } = {}
		for _, entry in node.entries do
			if parseMod.isTypeProperty(entry) and entry.key ~= nil then
				table.insert(propEntries, entry)
			end
		end
		for idx, entry in propEntries do
			local name, keyLine = entry.key.text, entry.key.location.beginLine
			local endLine = if entry.value ~= nil and entry.value.location ~= nil
				then entry.value.location.endLine
				else keyLine
			local prevLine = if propEntries[idx - 1] ~= nil then propEntries[idx - 1].key.location.beginLine else nil
			local nextLine = if propEntries[idx + 1] ~= nil then propEntries[idx + 1].key.location.beginLine else nil
			local tr = if prevLine ~= endLine
					and nextLine ~= endLine
					and endLine <= st.typeSpan.endLine
				then st.trailingIndex[endLine]
				else nil
			local hasTrailing = tr ~= nil
				and not (endLine == st.typeSpan.endLine and tr.span.beginColumn >= st.typeSpan.endColumn)
			if not own then
				recordLineFact(st, name, keyLine, st.claimIndex[keyLine] ~= nil or hasTrailing)
				continue
			end
			local block = comments.claim(st.claimIndex, keyLine)
			local doc = if block ~= nil
				then util.joinDesc(block.content)
				elseif hasTrailing then comments.trailingText(st.trailingIndex, endLine)
				else nil
			local inDisplay = block ~= nil or hasTrailing
			table.insert(st.fields, {
				name = name,
				type = segs.inline(st.parsed, entry.value, st.generics),
				doc = doc,
				line = st.lineOf[keyLine],
				docInDisplay = if inDisplay then true else nil,
			})
			recordLineFact(st, name, keyLine, inDisplay)
		end
	elseif (node.tag == "intersection" or node.tag == "union") and node.types ~= nil then
		for _, pair in node.types do
			gatherTableFieldFacts(st, pair.node, false)
		end
	end
end

function segs.fields(
	parsed: Parsed,
	typeNode: any,
	claimIndex: { [number]: comments.DocBlock },
	trailingIndex: comments.TrailingIndex,
	generics: { [string]: boolean }?,
	declLine: number?
): ({ Field }?, LineFacts, { { Seg } }?)
	local facts: LineFacts = {}
	if typeNode == nil or typeNode.location == nil then
		return nil, facts, nil
	end
	local blockLines, lineOf = segs.block(parsed, typeNode, generics, declLine)
	local st: FieldScanState = {
		parsed = parsed,
		typeSpan = parseMod.typeSpan(typeNode) :: Span,
		claimIndex = claimIndex,
		trailingIndex = trailingIndex,
		generics = generics,
		lineOf = lineOf,
		fields = {},
		facts = facts,
		ambiguous = {},
		usedLines = {},
	}
	gatherTableFieldFacts(st, typeNode, true)
	return if #st.fields > 0 then st.fields else nil, facts, blockLines
end

function segs.generics(parsed: Parsed?, genericsList: any, packsList: any): ({ Generic }, { [string]: boolean })
	local names: { [string]: boolean } = {}
	local nodes: { { node: any, isPack: boolean } } = {}
	for _, spec in { { list = genericsList, pack = false }, { list = packsList, pack = true } } do
		for _, pair in spec.list or {} do
			if pair.node ~= nil and pair.node.name ~= nil then
				names[pair.node.name.text] = true
				table.insert(nodes, { node = pair.node, isPack = spec.pack })
			end
		end
	end
	local out: { Generic } = {}
	for _, entry in nodes do
		table.insert(out, {
			name = entry.node.name.text,
			isPack = entry.isPack,
			default = segs.inline(parsed, entry.node.default, names),
		})
	end
	return out, names
end

function segs.paramEntries(
	parsedFile: Parsed?,
	fnNode: any,
	genericNames: { [string]: boolean }?
): ({ { name: string, type: { Seg }?, doc: string? } }, { [number]: number })
	local params: { { name: string, type: { Seg }?, doc: string? } }, paramLines: { [number]: number } = {}, {}
	local function add(name: string, ann: any, fallback: any)
		table.insert(params, { name = name, type = segs.inline(parsedFile, ann, genericNames) })
		local span = if ann ~= nil then ann.location else fallback.location
		if span ~= nil then
			paramLines[#params] = span.endLine
		end
	end
	for _, pair in fnNode.parameters or {} do
		if pair.node ~= nil and pair.node.name ~= nil then
			add(pair.node.name.text, pair.node.annotation, pair.node.name)
		end
	end
	if fnNode.vararg ~= nil then
		add("...", fnNode.varargAnnotation, fnNode.vararg)
	end
	return params, paramLines
end

function segs.pushParamList(sig: { Seg }, params: { any })
	table.insert(sig, "(")
	for i, p in params do
		if i > 1 then
			table.insert(sig, ", ")
		end
		table.insert(sig, p.name)
		if p.type ~= nil then
			table.insert(sig, ": ")
			table.move(p.type, 1, #p.type, #sig + 1, sig)
		end
	end
	table.insert(sig, ")")
end

function segs.signature(generics: { Generic }, params: { any }, returnTail: { Seg }?): { Seg }
	local sig: { Seg } = {}
	if #generics > 0 then
		table.insert(sig, "<")
		for i, gp in generics do
			if i > 1 then
				table.insert(sig, ", ")
			end
			table.insert(sig, gp.name .. (if gp.isPack then "..." else ""))
			if gp.default ~= nil then
				table.insert(sig, " = ")
				table.move(gp.default, 1, #gp.default, #sig + 1, sig)
			end
		end
		table.insert(sig, ">")
	end
	segs.pushParamList(sig, params)
	if returnTail ~= nil and segs.text(returnTail) ~= "" then
		table.insert(sig, ": ")
		table.move(returnTail, 1, #returnTail, #sig + 1, sig)
	end
	return sig
end

return segs
