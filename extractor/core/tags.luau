--!strict
--- Declarative Moonwave tag parser (24 tags + `@public`, `@external`).
--- Enforces CommonMark fence rules and quote-aware `splitTypeDesc` (INV-05).

local util = require("./util")

export type FieldDoc = { name: string, type: string?, desc: string? }
export type ExternalDoc = { name: string, url: string, lineOffset: number }
export type ParamDoc = { name: string, type: string?, desc: string? }
export type ReturnDoc = { type: string?, desc: string? }
export type ErrorDoc = { type: string, desc: string? }
export type PlacingKind = "class" | "prop" | "type" | "function" | "method" | "interface"
export type Placing = { kind: PlacingKind, name: string }
export type Diagnostic = { code: string, message: string, lineOffset: number, severity: "info"? }
export type ParsedDoc = {
	desc: string,
	placing: Placing?,
	placingType: string?,
	placingDesc: string?,
	within: string?,
	params: { ParamDoc },
	returns: { ReturnDoc },
	errors: { ErrorDoc },
	fields: { FieldDoc },
	flags: { [string]: boolean },
	deprecated: { version: string?, desc: string? }?,
	since: string?,
	customTags: { string },
	externals: { ExternalDoc },
	diagnostics: { Diagnostic },
}

type Entry = { name: string, arg: string, descLines: { string }, lineOffset: number }
type ReportFn = (code: string, message: string, lineOffset: number, severity: "info"?) -> ()

local REALM_FLAGS = { "server", "client", "plugin" }
local FLAG_TAGS: { [string]: boolean } = {
	yields = true,
	unreleased = true,
	private = true,
	public = true,
	ignore = true,
	readonly = true,
	server = true,
	client = true,
	plugin = true,
}
local PLACING_TAGS: { [string]: PlacingKind } = {
	class = "class",
	prop = "prop",
	type = "type",
	["function"] = "function",
	method = "method",
	interface = "interface",
}
local IGNORED_TAGS: { [string]: string } = {
	__index = "@__index is ignored: implementation tables are detected automatically",
}
local CONTINUABLE: { [string]: boolean } = {
	param = true,
	["return"] = true,
	error = true,
	field = true,
	prop = true,
	type = true,
	deprecated = true,
}

local tags = {}

function tags.realmList(flags: { [string]: boolean }): { string }?
	local realm: { string } = {}
	for _, flag in REALM_FLAGS do
		if flags[flag] then
			table.insert(realm, flag)
		end
	end
	return if #realm > 0 then realm else nil
end

local function splitTypeDesc(rest: string): (string?, string?)
	rest = util.trim(rest)
	if rest == "" then
		return nil, nil
	end
	local leading = rest:match("^%-%-%s*(.*)$") or rest:match("^%-%s+(.*)$")
	if leading ~= nil then
		return nil, if leading ~= "" then leading else nil
	end
	local n, firstDash, firstDashEnd, i = #rest, nil :: number?, 0, 1
	while i <= n do
		local c = rest:sub(i, i)
		if c == '"' or c == "'" or c == "`" then
			i = util.closingQuote(rest, i) + 1
		elseif c == "-" and i > 1 and rest:sub(i - 1, i - 1):match("%s") ~= nil then
			if rest:sub(i + 1, i + 1) == "-" then
				local ty, desc = util.trim(rest:sub(1, i - 1)), util.trim(rest:sub(i + 2))
				return if ty ~= "" then ty else nil, if desc ~= "" then desc else nil
			elseif firstDash == nil and rest:sub(i + 1, i + 1):match("%s") ~= nil then
				firstDash, firstDashEnd = i, i + 2
			end
			i += 1
		else
			i += 1
		end
	end
	if firstDash ~= nil then
		local ty, desc = util.trim(rest:sub(1, firstDash - 1)), util.trim(rest:sub(firstDashEnd))
		return if ty ~= "" then ty else nil, if desc ~= "" then desc else nil
	end
	return rest, nil
end

local function mergeDesc(base: string?, entry: Entry): string?
	local extra = util.joinDesc(entry.descLines)
	return if extra == "" then base elseif base == nil then extra else base .. "\n" .. extra
end

local function addNamed(list: { any }, entry: Entry, report: ReportFn)
	local name, rest = util.trim(entry.arg):match("^(%S+)%s*(.*)$")
	if name == nil then
		report("malformed-tag", "@" .. entry.name .. " requires a name", entry.lineOffset)
		return
	end
	local ty, desc = splitTypeDesc(rest :: string)
	table.insert(list, { name = ((name :: string):gsub(":$", "")), type = ty, desc = mergeDesc(desc, entry) })
end

local DATA_HANDLERS: { [string]: (doc: ParsedDoc, entry: Entry, arg: string, report: ReportFn) -> () } = {
	within = function(doc, entry, arg, report)
		local owner = arg:match("^([%w_%.]+)")
		if owner == nil then
			report("malformed-tag", "@within requires a class name", entry.lineOffset)
		else
			doc.within = owner
		end
	end,
	param = function(doc, entry, _, report)
		addNamed(doc.params, entry, report)
	end,
	field = function(doc, entry, _, report)
		addNamed(doc.fields, entry, report)
	end,
	["return"] = function(doc, entry, arg)
		local ty, desc = splitTypeDesc(arg)
		table.insert(doc.returns, { type = ty, desc = mergeDesc(desc, entry) })
	end,
	error = function(doc, entry, arg)
		local ty, desc = splitTypeDesc(arg)
		table.insert(doc.errors, { type = ty or "unknown", desc = mergeDesc(desc, entry) })
	end,
	deprecated = function(doc, entry, arg)
		local head, desc = splitTypeDesc(arg)
		local version = if head ~= nil and head:find("%s") ~= nil then nil else head
		if head ~= nil and version == nil then
			desc = util.trim(arg)
		end
		doc.deprecated = { version = version, desc = mergeDesc(desc, entry) }
	end,
	since = function(doc, _, arg)
		doc.since = if arg ~= "" then arg else nil
	end,
	external = function(doc, entry, arg, report)
		local extName, url = arg:match("^(%S+)%s+(%S+)")
		if extName == nil or url == nil then
			report("malformed-tag", "@external requires a name and a URL", entry.lineOffset)
		else
			table.insert(doc.externals, { name = extName, url = url, lineOffset = entry.lineOffset })
		end
	end,
	tag = function(doc, _, arg)
		local value = splitTypeDesc(arg)
		if value ~= nil and value ~= "" then
			table.insert(doc.customTags, value)
		end
	end,
}

local function applyPlacing(doc: ParsedDoc, entry: Entry, kind: PlacingKind, arg: string, report: ReportFn)
	local declName: string?, rest: string? = nil, nil
	if kind == "method" or kind == "function" then
		local q, cn, cr = arg:match("^([%w_%.]+):([%w_]+)%s*(.*)$")
		if q ~= nil and cn ~= nil then
			declName, rest = q .. "." .. cn, cr
		end
	end
	if declName == nil then
		declName, rest = arg:match("^([%w_%.]+):?%s*(.*)$")
	end
	if declName == nil then
		report("malformed-tag", "@" .. kind .. " requires a name", entry.lineOffset)
		return
	end
	if doc.placing ~= nil then
		report(
			"duplicate-placing-tag",
			string.format("@%s conflicts with earlier @%s %s; ignoring", entry.name, doc.placing.kind, doc.placing.name),
			entry.lineOffset
		)
		return
	end
	local memberName, qualifiedWithin: string? = declName :: string, nil
	if kind ~= "class" then
		local cls, mem = memberName:match("^([%w_%.]+)%.([%w_]+)$")
		if cls ~= nil then
			memberName, qualifiedWithin = mem :: string, cls
		end
	end
	doc.placing = { kind = kind, name = memberName }
	if qualifiedWithin ~= nil then
		doc.within = doc.within or qualifiedWithin
	end
	if kind == "prop" or kind == "type" then
		local ty, desc = splitTypeDesc(rest or "")
		doc.placingType, doc.placingDesc = ty, mergeDesc(desc, entry)
	end
end

local function matchFence(line: string, indent: string, closingChar: string?): string?
	if #indent > 3 or indent:find("\t", 1, true) ~= nil then
		return nil
	end
	if closingChar ~= nil then
		return line:match("^%s*(" .. closingChar .. closingChar .. closingChar .. "+)%s*$")
	end
	local bt, info = line:match("^%s*(```+)(.*)$")
	if bt ~= nil then
		return if info ~= nil and info:find("`", 1, true) == nil then bt else nil
	end
	return line:match("^%s*(~~~+)")
end

function tags.parse(content: { string }): ParsedDoc
	local doc: ParsedDoc = {
		desc = "",
		params = {},
		returns = {},
		errors = {},
		fields = {},
		flags = {},
		customTags = {},
		externals = {},
		diagnostics = {},
	}
	local function report(code: string, message: string, lineOffset: number, severity: "info"?)
		table.insert(doc.diagnostics, { code = code, message = message, lineOffset = lineOffset, severity = severity })
	end
	local proseLines: { string }, entries: { Entry }, current: Entry? = {}, {}, nil
	local sawInterface, inIndentedCode, prevBlank, fenceMarker: string? = false, false, true, nil
	local function sink(line: string)
		table.insert(if current ~= nil then current.descLines else proseLines, line)
	end

	for i, line in content do
		local blank, indent = line:match("^%s*$") ~= nil, line:match("^([ \t]*)") :: string
		local wasBlank = prevBlank
		prevBlank = blank
		if fenceMarker ~= nil then
			sink(line)
			local closer = matchFence(line, indent, fenceMarker:sub(1, 1))
			if closer ~= nil and #closer >= #fenceMarker then
				fenceMarker = nil
			end
			continue
		end
		local opener = matchFence(line, indent, nil)
		if opener ~= nil then
			fenceMarker = opener
			sink(line)
			continue
		end
		if sawInterface then
			local fieldArg = line:match("^%s*%.([%w_]+.*)$")
			if fieldArg ~= nil then
				inIndentedCode = false
				current = { name = "field", arg = fieldArg, descLines = {}, lineOffset = i }
				table.insert(entries, current)
				continue
			end
		end
		local codeIndent = not blank and (#indent >= 4 or indent:find("\t", 1, true) ~= nil)
		if inIndentedCode then
			if blank or codeIndent then
				sink(line)
				continue
			end
			inIndentedCode = false
		elseif codeIndent and wasBlank then
			inIndentedCode = true
			sink(line)
			continue
		end
		if blank then
			current = nil
		end
		local tagName, rest = line:match("^%s*@([%w_]+)%s*(.*)$")
		if tagName ~= nil and IGNORED_TAGS[tagName] ~= nil then
			report("ignored-tag", IGNORED_TAGS[tagName], i, "info")
			current = nil
		elseif tagName ~= nil and (FLAG_TAGS[tagName] or PLACING_TAGS[tagName] or DATA_HANDLERS[tagName]) then
			local entry: Entry = { name = tagName, arg = rest :: string, descLines = {}, lineOffset = i }
			table.insert(entries, entry)
			current = if CONTINUABLE[tagName] then entry else nil
			if tagName == "interface" then
				sawInterface = true
			end
		else
			sink(line)
		end
	end

	doc.desc = util.joinDesc(proseLines)
	for _, entry in entries do
		local name, arg = entry.name, util.trim(entry.arg)
		if FLAG_TAGS[name] then
			doc.flags[name] = true
			if arg ~= "" then
				report("unknown-tag-arg", string.format("@%s takes no arguments (got %q)", name, arg), entry.lineOffset)
			end
		elseif PLACING_TAGS[name] ~= nil then
			applyPlacing(doc, entry, PLACING_TAGS[name], arg, report)
		elseif DATA_HANDLERS[name] ~= nil then
			DATA_HANDLERS[name](doc, entry, arg, report)
		end
	end
	return doc
end

function tags.parseBlock(block: any): ParsedDoc
	if block.parsed == nil then
		block.parsed = tags.parse(block.content)
	end
	return block.parsed
end

function tags.className(doc: ParsedDoc): string?
	return if doc.placing ~= nil and doc.placing.kind == "class" then doc.placing.name else nil
end

return tags
