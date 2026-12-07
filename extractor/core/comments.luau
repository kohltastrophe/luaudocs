--!strict
--- Segments flat comments into Moonwave/Luau doc blocks and trailing-comment indexes.

local parseMod = require("./parse")
local util = require("./util")

export type TrailingIndex = { [number]: parseMod.Comment }
export type DocBlock = {
	doc: boolean,
	content: { string },
	span: parseMod.Span,
	contentLine: number,
	claimed: boolean,
	parsed: any?,
}

local comments = {}

local function blockContent(text: string): ({ string }, number)
	local eq, rest = text:match("^%-%-%[(=*)%[(.*)$")
	if eq == nil or rest == nil then
		return {}, 0
	end
	local closing = "]" .. eq .. "]"
	if rest:sub(-#closing) == closing then
		rest = rest:sub(1, #rest - #closing):gsub("%-+$", "")
	end
	local lines = util.splitLines(rest)
	local opener: string?, start, dropped = nil, 1, 0
	if util.trim(lines[1]) ~= "" then
		opener, start = util.trim(lines[1]), 2
	end
	while opener == nil and start <= #lines and util.trim(lines[start]) == "" do
		start += 1
		dropped += 1
	end
	local body = if start == 1 then lines else table.move(lines, start, #lines, 1, {} :: { string })
	local content = util.dedent(body)
	if opener ~= nil then
		table.insert(content, 1, opener)
	end
	content = util.trimEmptyLines(content)
	if #content > 0 then
		content[#content] = (content[#content]:gsub("%s+$", ""))
	end
	return content, dropped
end

function comments.segment(parsed: parseMod.Parsed): { DocBlock }
	local blocks: { DocBlock } = {}
	local run: DocBlock? = nil
	local function flush()
		if run ~= nil then
			table.insert(blocks, run)
			run = nil
		end
	end
	for _, c in parsed.comments do
		if c.trailing then
			continue
		end
		if c.kind == "block" then
			flush()
			local closerLine = parsed.lines[c.span.endLine]
			local after = if closerLine ~= nil then closerLine:sub(c.span.endColumn) else ""
			local isDoc = not (after:match("%S") ~= nil and after:match("^%s*%-%-") == nil)
			local content, dropped = if isDoc then blockContent(c.text) else {}, 0
			table.insert(blocks, {
				doc = isDoc,
				content = content,
				span = table.clone(c.span),
				contentLine = c.span.beginLine + dropped,
				claimed = false,
				parsed = nil,
			})
		else
			local isDoc = c.text:match("^%-%-%-") ~= nil and c.text:match("^%-%-%-%-") == nil
			local text = if isDoc then (c.text:gsub("^%-%-%- ?", "")) else ""
			if run ~= nil and run.doc == isDoc and c.span.beginLine == run.span.endLine + 1 then
				run.span.endLine, run.span.endColumn = c.span.endLine, c.span.endColumn
				if isDoc then
					table.insert(run.content, text)
				end
			else
				flush()
				run = {
					doc = isDoc,
					content = if isDoc then { text } else {},
					span = table.clone(c.span),
					contentLine = c.span.beginLine,
					claimed = false,
					parsed = nil,
				}
			end
		end
	end
	flush()
	return blocks
end

function comments.claimIndex(blocks: { DocBlock }): { [number]: DocBlock }
	local index: { [number]: DocBlock } = {}
	for _, block in blocks do
		if block.doc then
			index[block.span.endLine + 1] = block
		end
	end
	return index
end

function comments.claim(index: { [number]: DocBlock }, startLine: number): DocBlock?
	local block = index[startLine]
	if block ~= nil and not block.claimed then
		block.claimed = true
		return block
	end
	return nil
end

function comments.trailingIndex(parsed: parseMod.Parsed): TrailingIndex
	local index: TrailingIndex = {}
	for _, c in parsed.comments do
		if c.trailing and index[c.span.beginLine] == nil then
			index[c.span.beginLine] = c
		end
	end
	return index
end

function comments.trailingText(index: TrailingIndex, line: number): string?
	local c = index[line]
	if c == nil then
		return nil
	end
	if c.kind == "line" then
		if c.text:match("^%-%-%-%-") ~= nil then
			return nil
		end
		local trimmed = util.trim((c.text:gsub("^%-%-%-? ?", "")))
		return if trimmed ~= "" then trimmed else nil
	end
	local content = blockContent(c.text)
	if #content == 0 then
		return nil
	end
	local trimmed = util.trim(table.concat(content, " "))
	return if trimmed ~= "" then trimmed else nil
end

function comments.moduleDoc(blocks: { DocBlock }, firstStatLine: number?): DocBlock?
	for _, block in blocks do
		if firstStatLine ~= nil and block.span.beginLine >= firstStatLine then
			break
		end
		if block.doc and not block.claimed then
			return block
		end
	end
	return nil
end

return comments
