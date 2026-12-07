--- Property-based test suites for the Luau extractor (Families F1-F6).
---
--- Covers all 34 historical Luau bugs and Luau invariants INV-01, INV-05,
--- INV-07..14, INV-16..18, and INV-20 using the zero-dep ChoiceStream engine
--- in `./prop.luau`.

local fs = require("@std/fs")
local json = require("@std/json")
local t = require("./harness")
local prop = require("./prop")
local util = require("../core/util")
local parseMod = require("../core/parse")
local comments = require("../core/comments")
local tags = require("../core/tags")
local segs = require("../core/segs")
local infer = require("../core/infer")
local surface = require("../core/surface")
local detect = require("../core/detect")
local requiresMod = require("../core/requires")
local graphMod = require("../core/graph")
local modelMod = require("../model")
local membersMod = require("../model/members")
local emit = require("../core/emit")

type Stream = prop.ChoiceStream

local RESERVED_WORDS: { [string]: boolean } = {
	["and"] = true,
	["break"] = true,
	["do"] = true,
	["else"] = true,
	["elseif"] = true,
	["end"] = true,
	["false"] = true,
	["for"] = true,
	["function"] = true,
	["if"] = true,
	["in"] = true,
	["local"] = true,
	["nil"] = true,
	["not"] = true,
	["or"] = true,
	["repeat"] = true,
	["return"] = true,
	["then"] = true,
	["true"] = true,
	["until"] = true,
	["while"] = true,
}

local SAFE_IDENTS = { "alpha", "beta", "gamma", "delta", "item", "node", "state", "value", "cfg", "opts", "key", "res" }
local SAFE_TYPE_NAMES = { "Alpha", "Beta", "Gamma", "Widget", "Options", "Item", "Node", "State", "Box", "Handle" }
local WORD_ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789_"

local function safeIdent(s: Stream, prefix: string?): string
	local id = if prefix ~= nil then prefix .. s:drawString(1, 5, WORD_ALPHA) else s:drawOneOf(SAFE_IDENTS)
	if RESERVED_WORDS[id] then
		id = id .. "_"
	end
	return id
end

local function rmTree(p: string)
	local kind = util.pathType(p)
	if kind == "file" then
		pcall(fs.remove, p)
	elseif kind == "dir" then
		local ok, items = pcall(fs.listDirectory, p)
		if ok and type(items) == "table" then
			for _, item in items :: { any } do
				rmTree(util.joinPath(p, item.name))
			end
		end
		pcall(fs.removeDirectory, p)
	end
end

local function assembleInline(
	specs: { { id: string, src: string, surfaced: boolean? } },
	reportUndoc: boolean?
): (any, any, any)
	local diag = util.diagnostics()
	local g: any = { modules = {}, byId = {}, byAbs = {} }
	for _, spec in specs do
		local parsed, claimIndex, trailingIndex, blocks = t.parseWithComments(spec.src)
		local surf = surface.evaluate(parsed, claimIndex, trailingIndex)
		local requireTargets: { [any]: string } = {}
		local localModules: { [string]: string } = {}
		local function linkReq(sym: any): string?
			if sym == nil or sym.kind ~= "require" or sym.requireInfo == nil or sym.requireInfo.text == nil then
				return nil
			end
			local targetId = sym.requireInfo.text:gsub("^[%.@%w_]+/", "") .. ".luau"
			requireTargets[sym] = targetId
			return targetId
		end
		for _, reqSym in graphMod.collectSurfacedRequires(surf.result) do
			linkReq(reqSym)
		end
		for name, sym in surf.requireLocals do
			local targetId = linkReq(sym)
			if targetId ~= nil then
				localModules[name] = targetId
			end
		end
		local name = util.stem(spec.id)
		local mod = {
			id = spec.id,
			absPath = "/" .. spec.id,
			name = name,
			instancePath = { name },
			surfaced = spec.surfaced ~= false,
			parsed = parsed,
			blocks = blocks,
			claimIndex = claimIndex,
			trailingIndex = trailingIndex,
			surface = surf,
			requireTargets = requireTargets,
			requireFailures = {},
			localModules = localModules,
			externalRequires = {},
			localExternals = {},
		}
		table.insert(g.modules, mod)
		g.byId[spec.id] = mod
	end
	local dm = modelMod.assemble(g, diag, { entryPoints = { specs[1].id }, reportUndocumented = reportUndoc })
	return dm, diag, g
end

-- ============================================================================
-- Suite 1: F1 — Comments, Tags & Fence Boundary Discipline (INV-05, B01/02/21/23/34)
-- ============================================================================

local function propCommentsTags()
	t.suite("pbt: F1 comments and tags")

	prop.forAll("commentEnd bounds, block dedent, and divider trailers", function(s: Stream)
		local eqLevel = s:drawRange(0, 3)
		local eqs = string.rep("=", eqLevel)
		local decoHyphens = string.rep("-", s:drawRange(0, 6))
		local indent = if s:drawBool() then "\t" else string.rep(" ", s:drawRange(0, 4))
		local openerText = if s:drawBool() then s:drawString(1, 10, "abcdefghijklmnopqrstuvwxyz ") else ""
		local bodyText = s:drawString(1, 12, "abcdefghijklmnopqrstuvwxyz0123456789 ")
		local paramName = safeIdent(s)
		local dividerLen = s:drawRange(3, 12)
		local blankTrailer = s:drawOneOf({ "--", "-- ", "---", "---   ", string.rep("-", dividerLen) })
		local trailingAfterBlock = s:drawOneOf({ "local x = 1", "local y = 2", "" })
		return {
			eqs = eqs,
			decoHyphens = decoHyphens,
			indent = indent,
			openerText = openerText,
			bodyText = bodyText,
			paramName = paramName,
			blankTrailer = blankTrailer,
			trailingAfterBlock = trailingAfterBlock,
		}
	end, function(c: any)
		-- Exact commentEnd landing past block closer (B23).
		local openTok = "--[" .. c.eqs .. "["
		local closeTok = "]" .. c.eqs .. "]"
		local probe = openTok .. c.bodyText .. c.decoHyphens .. closeTok .. "TAIL"
		local endPos = util.commentEnd(probe, 1)
		local expectedPos = #openTok + #c.bodyText + #c.decoHyphens + #closeTok + 1
		if endPos ~= expectedPos then
			return false, string.format("commentEnd expected %d got %d on %q", expectedPos, endPos, probe)
		end

		-- Opener-line block comments dedent body so @param is never swallowed as indented code (B01).
		local src = table.concat({
			openTok .. c.openerText,
			c.indent .. c.bodyText,
			c.indent .. "@param " .. c.paramName .. " number -- desc",
			c.decoHyphens .. closeTok,
			"local function f(" .. c.paramName .. ": number) end",
			"local M = { f = f, v = 1 } " .. c.blankTrailer,
			"return M",
		}, "\n")
		local parsed = t.parse(src)
		local blocks = comments.segment(parsed)
		if #blocks < 1 or not blocks[1].doc then
			return false, "expected doc block from block comment"
		end
		local doc = tags.parse(blocks[1].content)
		if #doc.params ~= 1 or doc.params[1].name ~= c.paramName then
			return false,
				string.format("opener-line block dedent lost @param %s (got %d params)", c.paramName, #doc.params)
		end

		-- Blank/divider trailing comments never return "" or divider text (B23).
		local tIdx = comments.trailingIndex(parsed)
		local trailer = comments.trailingText(tIdx, 6)
		if trailer ~= nil then
			return false, string.format("blank/divider trailer %q returned %q instead of nil", c.blankTrailer, trailer)
		end
		return true
	end)

	prop.forAll("tags.parse CommonMark fence fidelity and inline backticks (INV-05)", function(s: Stream)
		local fenceChar = s:drawOneOf({ "`", "~" })
		local otherFence = if fenceChar == "`" then "~~~" else "```"
		local fenceLen = s:drawRange(3, 5)
		local fence = string.rep(fenceChar, fenceLen)
		local fakeParam = safeIdent(s, "fake_")
		local realParam = safeIdent(s, "real_")
		local hasTrailingOnCloser = s:drawBool(0.6)
		local hasInlineBackticksLead = s:drawBool(0.6)
		local innerFenceLine = if hasTrailingOnCloser then fence .. " trailing text" else otherFence
		local inlineLine = string.rep("`", s:drawRange(3, 4)) .. "inline" .. string.rep("`", 3) .. " starts a line."
		return {
			fence = fence,
			fakeParam = fakeParam,
			realParam = realParam,
			innerFenceLine = innerFenceLine,
			hasTrailingOnCloser = hasTrailingOnCloser,
			hasInlineBackticksLead = hasInlineBackticksLead,
			inlineLine = inlineLine,
		}
	end, function(c: any)
		-- 1. Tags inside a valid fence (even after a closer line carrying trailing text) stay prose.
		local fencedLines = {
			"Example:",
			c.fence .. "luau",
			"@param " .. c.fakeParam .. " number -- fake",
			c.innerFenceLine,
			"@ignore",
			c.fence,
			"@param " .. c.realParam .. " string -- real",
		}
		local doc1 = tags.parse(fencedLines)
		if doc1.flags.ignore then
			return false, "fenced @ignore leaked out (trailing-text closer closed fence prematurely)"
		end
		if #doc1.params ~= 1 or doc1.params[1].name ~= c.realParam then
			return false,
				string.format("expected only real param %s after fence, got %d params", c.realParam, #doc1.params)
		end

		-- 2. Inline backtick code span at start of line MUST NOT open a fenced code block (INV-05).
		if c.hasInlineBackticksLead then
			local inlineLines = {
				c.inlineLine,
				"@param " .. c.realParam .. " number -- value",
				"@ignore",
			}
			local doc2 = tags.parse(inlineLines)
			if not doc2.flags.ignore then
				return false, "inline backtick span opened a fence and swallowed @ignore (INV-05)"
			end
			if #doc2.params ~= 1 or doc2.params[1].name ~= c.realParam then
				return false, "inline backtick span swallowed @param (INV-05)"
			end
		end
		return true
	end)

	prop.forAll("tags.parse preserves quoted literal types and freeform @deprecated (B34)", function(s: Stream)
		local pname = safeIdent(s)
		local left = s:drawString(1, 5, "abcdef")
		local right = s:drawString(1, 5, "abcdef")
		local dashSep = s:drawOneOf({ " - ", " -- " })
		local quotedType = '"' .. left .. dashSep .. right .. '"'
		local addDesc = s:drawBool()
		local line = "@param " .. pname .. " " .. quotedType .. (if addDesc then " -- mode option" else "")
		local depText = "Use " .. safeIdent(s) .. " - faster path"
		return {
			pname = pname,
			quotedType = quotedType,
			line = line,
			depText = depText,
		}
	end, function(c: any)
		local doc = tags.parse({ c.line, "@deprecated " .. c.depText })
		if #doc.params ~= 1 then
			return false, "expected 1 param"
		end
		if doc.params[1].type ~= c.quotedType then
			return false,
				string.format(
					"splitTypeDesc mangled quoted literal type: expected %q, got %q (desc=%q)",
					c.quotedType,
					tostring(doc.params[1].type),
					tostring(doc.params[1].desc)
				)
		end
		if doc.deprecated == nil or doc.deprecated.version ~= nil then
			return false, "freeform @deprecated text misparsed as version string"
		end
		return true
	end)
end

-- ============================================================================
-- Suite 2: F2 — Type Expressions, Segments & Inference (INV-07, INV-10, B05/27/33)
-- ============================================================================

local function genTypeExpr(s: Stream, depth: number): { text: string, isTopFn: boolean, alreadyNilUnion: boolean }
	if depth <= 0 then
		local kind = s:drawRange(1, 6)
		if kind == 1 then
			return {
				text = s:drawOneOf({ "number", "string", "boolean", "Foo", "Bar" }),
				isTopFn = false,
				alreadyNilUnion = false,
			}
		elseif kind == 2 then
			return { text = '"a -> b & c"', isTopFn = false, alreadyNilUnion = false }
		elseif kind == 3 then
			return { text = "{ close: () -> () }", isTopFn = false, alreadyNilUnion = false }
		elseif kind == 4 then
			return { text = "Signal<() -> ()>", isTopFn = false, alreadyNilUnion = false }
		elseif kind == 5 then
			return { text = "keyof<{ a: number, b: string }>", isTopFn = false, alreadyNilUnion = false }
		else
			return { text = "<T>(x: T) -> T", isTopFn = true, alreadyNilUnion = false }
		end
	end
	local kind = s:drawRange(1, 7)
	if kind == 1 then
		local ret = genTypeExpr(s, depth - 1)
		local retText = ret.text
		if s:drawBool(0.6) and retText:sub(-1) ~= "?" and not ret.isTopFn and not ret.alreadyNilUnion then
			retText = "(" .. retText .. ")?"
		end
		return { text = "(x: number) -> " .. retText, isTopFn = true, alreadyNilUnion = false }
	elseif kind == 2 then
		local retPrim = s:drawOneOf({ "string?", "number?", "Foo?" })
		return { text = "() -> " .. retPrim, isTopFn = true, alreadyNilUnion = false }
	elseif kind == 3 then
		local inner = s:drawOneOf({ "T", "U" })
		return {
			text = "<" .. inner .. ">(x: " .. inner .. ") -> " .. inner .. "?",
			isTopFn = true,
			alreadyNilUnion = false,
		}
	elseif kind == 4 then
		local a = s:drawOneOf({ "Foo", "number", "string" })
		return { text = a .. " | nil", isTopFn = false, alreadyNilUnion = true }
	elseif kind == 5 then
		local a = s:drawOneOf({ "Foo", "number" })
		local b = s:drawOneOf({ "Bar", "string" })
		return { text = a .. " | " .. b, isTopFn = false, alreadyNilUnion = false }
	elseif kind == 6 then
		local a = s:drawOneOf({ "Foo", "{ a: number }" })
		local b = s:drawOneOf({ "Bar", "{ b: string }" })
		return { text = a .. " & " .. b, isTopFn = false, alreadyNilUnion = false }
	else
		return genTypeExpr(s, 0)
	end
end

local function propTypesSegsInfer()
	t.suite("pbt: F2 types, segs, and infer")

	prop.forAll("infer.optional parses back, is idempotent, and parenthesizes fn types (INV-10)", function(s: Stream)
		return genTypeExpr(s, s:drawRange(0, 2))
	end, function(c: any)
		local opt1 = infer.optional({ c.text })
		if opt1 == nil then
			return false, "infer.optional returned nil for " .. c.text
		end
		local txt1 = segs.text(opt1)

		-- 1. Result must parse back as a valid Luau type.
		local parsed, parseErr = parseMod.parse("type _ = " .. txt1)
		if parsed == nil then
			return false,
				string.format("infer.optional(%q) -> %q failed Luau parse: %s", c.text, txt1, tostring(parseErr))
		end

		-- 2. Idempotence: optional(optional(T)) == optional(T).
		local opt2 = infer.optional(opt1)
		local txt2 = if opt2 ~= nil then segs.text(opt2) else "<nil>"
		if txt2 ~= txt1 then
			return false, string.format("infer.optional not idempotent: %q -> %q -> %q", c.text, txt1, txt2)
		end

		-- 3. Top-level function types MUST be wrapped in parens before `?` (INV-10).
		if c.isTopFn then
			if txt1:sub(1, 1) ~= "(" or txt1:sub(-2) ~= ")?" then
				return false,
					string.format(
						"fn type %q was not wrapped as (fn)? by infer.optional: got %q (INV-10)",
						c.text,
						txt1
					)
			end
		end

		-- 4. `A | nil` must never become invalid `A | nil?`.
		if txt1:find("nil%?") ~= nil then
			return false, string.format("infer.optional(%q) produced invalid `nil?`: %q", c.text, txt1)
		end
		return true
	end)

	prop.forAll("segs preserves string internals and shadows nested generic params (INV-07)", function(s: Stream)
		local gName = s:drawOneOf({ "T", "U", "K", "V" })
		local spaces = string.rep(" ", s:drawRange(2, 5))
		local strLit = '"' .. s:drawString(1, 4, "abc") .. spaces .. "--" .. spaces .. s:drawString(1, 4, "xyz") .. '"'
		return {
			gName = gName,
			strLit = strLit,
		}
	end, function(c: any)
		-- 1. String literal singleton types keep internal spaces and `--` verbatim (B33).
		local parsedStr = t.parse("type S = " .. c.strLit .. " | Foo")
		local statStr = parsedStr.cst.root.statements[1]
		local inlineStr = segs.inline(parsedStr, statStr.type)
		local outStr = segs.text(inlineStr :: any)
		if outStr ~= c.strLit .. " | Foo" then
			return false,
				string.format("segs.inline altered string literal: expected %q, got %q", c.strLit .. " | Foo", outStr)
		end

		-- 2. Nested generic function params shadow outer exported types of the same name (INV-07).
		local src = table.concat({
			"export type " .. c.gName .. " = { tag: string }",
			"local M = {}",
			"function M.apply(cb: <" .. c.gName .. ">(x: " .. c.gName .. ") -> " .. c.gName .. "): number",
			"\treturn 1",
			"end",
			"return M",
		}, "\n")
		local dm = assembleInline({ { id = "init.luau", src = src } })
		local fn = t.byName(dm.modules[1].members, "apply")
		if fn == nil then
			return false, "missing M.apply"
		end
		local cbType = fn.signature.params[1].type
		for _, seg in cbType do
			if type(seg) == "table" and seg.text == c.gName and seg.id ~= nil then
				return false,
					string.format(
						"nested generic param %s falsely linked to outer type id %q (INV-07)",
						c.gName,
						tostring(seg.id)
					)
			end
		end
		return true
	end)
end

-- ============================================================================
-- Suite 3: F3 — Surface Evaluation, Scope Isolation, Deprecation & .d.luau
-- (INV-08, INV-12, INV-16, INV-17, B07/12/13/14/15/30/31)
-- ============================================================================

local function genNumExpr(s: Stream, depth: number): string
	if depth <= 0 then
		return tostring(s:drawRange(1, 20))
	end
	local op = s:drawOneOf({ "+", "-", "*", "/", "//", "%", "^" })
	local l = genNumExpr(s, depth - 1)
	local r = tostring(s:drawRange(1, 7))
	return "(" .. l .. " " .. op .. " " .. r .. ")"
end

local function propSurfaceDluau()
	t.suite("pbt: F3 surface and d.luau")

	prop.forAll(
		"binary literal folding, cast syncOrigin, and factory scope isolation (B07/12/13/15)",
		function(s: Stream)
			local numExpr = genNumExpr(s, s:drawRange(1, 2))
			local strExpr = string.format("%q .. %q", s:drawString(1, 4, "abcd"), s:drawString(1, 4, "wxyz"))
			local factorySecret = safeIdent(s, "secret_")
			return {
				numExpr = numExpr,
				strExpr = strExpr,
				factorySecret = factorySecret,
			}
		end,
		function(c: any)
			local src = table.concat({
				"local function makeProto()",
				"\tlocal " .. c.factorySecret .. " = 99",
				"\ttype " .. c.factorySecret .. "T = number",
				"\treturn { ping = function() return 1 end }",
				"end",
				"local raw = { v = 1 }",
				"local M = raw :: any",
				"raw.self = raw",
				"M.numVal = " .. c.numExpr,
				"M.strVal = " .. c.strExpr,
				"M.__index = makeProto()",
				"table.freeze(raw)",
				"return M",
			}, "\n")
			local res = t.eval(src)
			local root = res.result :: any
			local numField = surface.fieldOf(root, "numVal")
			local strField = surface.fieldOf(root, "strVal")
			if numField == nil or segs.text(infer.fromValue(numField.value) :: any) ~= "number" then
				return false, "binary number literal tree did not fold to number: " .. c.numExpr
			end
			if strField == nil or segs.text(infer.fromValue(strField.value) :: any) ~= "string" then
				return false, "concat string literal did not fold to string: " .. c.strExpr
			end
			if res.env[c.factorySecret] ~= nil or res.types[c.factorySecret .. "T"] ~= nil then
				return false, "factory-internal local/type leaked into module scope (B15)"
			end
			return true
		end
	)

	prop.forAll("table.clone(cast) + table.freeze isolates original table (INV-08)", function(s: Stream)
		return { baseKey = safeIdent(s, "b_") }
	end, function(c: any)
		local cloneSrc = table.concat({
			"local Base = { " .. c.baseKey .. " = 1 }",
			"local Cast = Base :: any",
			"local Clone = table.clone(Cast)",
			"table.freeze(Clone)",
			"return { Base = Base, Clone = Clone }",
		}, "\n")
		local cloneEval = t.eval(cloneSrc)
		local baseSym = surface.fieldOf(cloneEval.result :: any, "Base").value
		local cloneSym = surface.fieldOf(cloneEval.result :: any, "Clone").value
		if baseSym.frozen then
			return false, "table.freeze(table.clone(Base :: any)) mutated Base.frozen (INV-08)"
		end
		if not cloneSym.frozen then
			return false, "table.freeze(Clone) failed to mark Clone.frozen (INV-08)"
		end
		return true
	end)

	prop.forAll("string-keyed M[key] = v assignments are surfaced (INV-12)", function(s: Stream)
		return {
			keyName = s:drawOneOf({ "end", "my-prop", "local", "has space", "k_" .. s:drawString(1, 4, "abcd") }),
		}
	end, function(c: any)
		local src = string.format("local M = {}\nM[%q] = 42\nreturn M", c.keyName)
		local res = t.eval(src)
		if surface.fieldOf(res.result :: any, c.keyName) == nil then
			return false, string.format("string-keyed assignment M[%q] = 42 was dropped (INV-12)", c.keyName)
		end
		return true
	end)

	prop.forAll("@[deprecated] parses escaped quotes without spoofing (INV-17)", function(s: Stream)
		return {
			word = s:drawString(2, 6, "abcdef"),
			fakeUse = safeIdent(s, "fake_"),
			hasSpoofInsideReason = s:drawBool(0.6),
			hasEscapedQuote = s:drawBool(0.6),
		}
	end, function(c: any)
		local expectedReason = if c.hasEscapedQuote then string.format('Avoid "%s"', c.word) else "Avoid " .. c.word
		if c.hasSpoofInsideReason then
			expectedReason = expectedReason .. string.format("; see use = '%s'", c.fakeUse)
		end
		local escapedLuauStr = expectedReason:gsub("\\", "\\\\"):gsub('"', '\\"')
		local attrSrc = string.format(
			'local M = {}\n@[deprecated { reason = "%s" }]\nfunction M.old() end -- use = "%s"\nreturn M',
			escapedLuauStr,
			c.fakeUse
		)
		local parsedAttr = t.parse(attrSrc)
		local evalAttr = surface.evaluate(
			parsedAttr,
			comments.claimIndex(comments.segment(parsedAttr)),
			comments.trailingIndex(parsedAttr)
		)
		local fnField = surface.fieldOf(evalAttr.result :: any, "old")
		local dep = parseMod.extractDeprecationAttr(parsedAttr, fnField.value.fnNode)
		if dep == nil or dep.note ~= expectedReason then
			return false,
				string.format(
					"extractDeprecationAttr corrupted note: expected %q, got %q (INV-17)",
					expectedReason,
					tostring(dep and dep.note)
				)
		end
		return true
	end)

	prop.forAll(
		".d.luau declarations with extends, end;, continuations, and inline block comments (INV-16)",
		function(s: Stream)
			return {
				className = s:drawOneOf(SAFE_TYPE_NAMES),
				baseName = s:drawOneOf({ "Instance", "BaseClass", "Object" }),
				useSemiEnd = s:drawBool(0.6),
				hasInlineBlockComment = s:drawBool(0.6),
				contOp = s:drawOneOf({ "|", "&" }),
			}
		end,
		function(c: any)
			local prefix = if c.hasInlineBlockComment then "--[[ header ]] " else ""
			local endTok = if c.useSemiEnd then "end;" else "end"
			local dluauSrc = table.concat({
				prefix .. "declare class " .. c.className .. " extends " .. c.baseName,
				"\tValue: number",
				"\t\t" .. c.contOp .. " string",
				endTok,
				"declare function afterClass(x: " .. c.className .. "): ()",
			}, "\n")
			local parsedD, dErr = parseMod.parse(dluauSrc)
			if parsedD == nil then
				return false,
					string.format(".d.luau normalizer/parser failed: %s\nsrc:\n%s (INV-16)", tostring(dErr), dluauSrc)
			end
			return true
		end
	)
end

-- ============================================================================
-- Suite 4: F4 — Call-Graph Cycle Termination & Realm/Yield Soundness
-- (INV-01, INV-11, B03/06/09/10/11/24)
-- ============================================================================

local function permute(list: { number }, s: Stream): { number }
	local out = table.create(#list)
	for i, v in list do
		out[i] = v
	end
	for i = #out, 2, -1 do
		local j = s:drawRange(1, i)
		out[i], out[j] = out[j], out[i]
	end
	return out
end

local function bfsReachable(n: number, edges: { { number } }, start: number): { [number]: boolean }
	local seen: { [number]: boolean } = { [start] = true }
	local queue = { start }
	local head = 1
	while head <= #queue do
		local cur = queue[head]
		head += 1
		for _, nxt in edges[cur] do
			if not seen[nxt] then
				seen[nxt] = true
				table.insert(queue, nxt)
			end
		end
	end
	return seen
end

local function propDetectGraphs()
	t.suite("pbt: F4 detect call graphs and cross-module cycles")

	prop.forAll("call-graph permutation invariance, BFS oracle, and shadowed wait/task (INV-11)", function(s: Stream)
		local n = s:drawRange(3, 6)
		local edges: { { number } } = table.create(n)
		local directYield: { boolean } = table.create(n, false)
		local directServer: { boolean } = table.create(n, false)
		local directClient: { boolean } = table.create(n, false)
		local decoyKind: { number } = table.create(n, 0)

		for i = 1, n do
			local adj = {}
			for j = 1, n do
				if s:drawBool(0.32) then
					table.insert(adj, j)
				end
			end
			edges[i] = adj
			local mode = s:drawRange(1, 8)
			if mode == 1 then
				directYield[i] = true
			elseif mode == 2 then
				directServer[i] = true
			elseif mode == 3 then
				directClient[i] = true
			elseif mode == 4 then
				decoyKind[i] = 1 -- shadowed local wait() (INV-11)
			elseif mode == 5 then
				decoyKind[i] = 2 -- project table with LocalPlayer / CreateToolbar (B09, B24)
			elseif mode == 6 then
				decoyKind[i] = 3 -- type annotation mentioning engine names (B10)
			elseif mode == 7 then
				decoyKind[i] = 4 -- sync local :LoadAsync() method (B06)
			end
		end

		local order1 = table.create(n)
		for i = 1, n do
			order1[i] = i
		end
		local permA = permute(order1, s)
		local permB = table.create(n)
		for i = 1, n do
			permB[i] = permA[n - i + 1]
		end

		return {
			n = n,
			edges = edges,
			directYield = directYield,
			directServer = directServer,
			directClient = directClient,
			decoyKind = decoyKind,
			permA = permA,
			permB = permB,
		}
	end, function(g: any)
		local lines = {
			"type FakeEngine = { LocalPlayer: number, FireAllClients: () -> () }",
			"local FakeHolder = { LocalPlayer = 1 }",
			"function FakeHolder:CreateToolbar() return 1 end",
			"local function wait() return 1 end",
			"local M = {}",
			"function M:LoadAsync() return 1 end",
		}
		for i = 1, g.n do
			local body = {}
			for _, target in g.edges[i] do
				table.insert(body, string.format("\tM.f%d(remote, players)", target))
			end
			if g.directYield[i] then
				table.insert(body, "\tpcall(function() task.wait() end)")
			end
			if g.directServer[i] then
				table.insert(body, "\tremote:FireAllClients()")
			end
			if g.directClient[i] then
				table.insert(body, "\tlocal _ = players.LocalPlayer")
			end
			if g.decoyKind[i] == 1 then
				table.insert(body, "\tlocal _w = wait()")
			elseif g.decoyKind[i] == 2 then
				table.insert(body, "\tlocal _p = FakeHolder.LocalPlayer; FakeHolder:CreateToolbar()")
			elseif g.decoyKind[i] == 3 then
				table.insert(body, "\tlocal _t: FakeEngine? = nil")
			elseif g.decoyKind[i] == 4 then
				table.insert(body, "\tM:LoadAsync()")
			end
			table.insert(lines, string.format("function M.f%d(remote: any, players: any)", i))
			for _, b in body do
				table.insert(lines, b)
			end
			table.insert(lines, "end")
		end
		table.insert(lines, "return M")
		local src = table.concat(lines, "\n")

		local function evalInOrder(order: { number }): { [number]: { yields: boolean, realm: string } }
			local res = t.eval(src)
			local root = res.result :: any
			local mod = { surface = res, requireTargets = {} }
			local out: { [number]: { yields: boolean, realm: string } } = {}
			for _, idx in order do
				local fnNode = (surface.fieldOf(root, "f" .. idx) :: any).value.fnNode
				local y = detect.yields(nil, mod, fnNode, root)
				local r = detect.realm(nil, mod, fnNode, root)
				out[idx] = { yields = y, realm = if r ~= nil then table.concat(r, ",") else "" }
			end
			return out
		end

		local resA = evalInOrder(g.permA)
		local resB = evalInOrder(g.permB)

		for i = 1, g.n do
			-- 1. Permutation invariance (catches B11 cycle cache poisoning).
			if resA[i].yields ~= resB[i].yields or resA[i].realm ~= resB[i].realm then
				return false,
					string.format(
						"query-order permutation mismatch on f%d: A=(%s,%q) vs B=(%s,%q)",
						i,
						tostring(resA[i].yields),
						resA[i].realm,
						tostring(resB[i].yields),
						resB[i].realm
					)
			end

			-- 2. BFS reachability oracle agreement (catches INV-11, B06, B09, B10, B24).
			local reach = bfsReachable(g.n, g.edges, i)
			local expYield = false
			local expServer = false
			local expClient = false
			for node in reach do
				if g.directYield[node] then
					expYield = true
				end
				if g.directServer[node] then
					expServer = true
				end
				if g.directClient[node] then
					expClient = true
				end
			end
			if expServer and expClient then
				expServer, expClient = false, false
			end
			-- detect.realm sorts or uses {server, client} -> compare as sets.
			local gotServer = resA[i].realm:find("server") ~= nil
			local gotClient = resA[i].realm:find("client") ~= nil
			local gotPlugin = resA[i].realm:find("plugin") ~= nil
			if resA[i].yields ~= expYield then
				return false,
					string.format(
						"f%d yields mismatch: expected %s, got %s (decoy=%d, INV-11)",
						i,
						tostring(expYield),
						tostring(resA[i].yields),
						g.decoyKind[i]
					)
			end
			if gotServer ~= expServer or gotClient ~= expClient or gotPlugin then
				return false,
					string.format(
						"f%d realm mismatch: expected server=%s client=%s, got %q",
						i,
						tostring(expServer),
						tostring(expClient),
						resA[i].realm
					)
			end
		end
		return true
	end)

	prop.forAll("cross-module cyclic require chains terminate in detect (INV-01)", function(s: Stream)
		local cycleLen = s:drawRange(2, 4)
		local fieldName = safeIdent(s, "m_")
		return { cycleLen = cycleLen, fieldName = fieldName }
	end, function(c: any)
		local specs: { { id: string, src: string, surfaced: boolean? } } = {}
		table.insert(specs, {
			id = "entry.luau",
			src = 'local C1 = require("./c1")\nlocal M = {}\nfunction M.f() return C1() end\nreturn M',
		})
		for i = 1, c.cycleLen do
			local nextIdx = (i % c.cycleLen) + 1
			table.insert(specs, {
				id = string.format("c%d.luau", i),
				src = string.format('local N = require("./c%d")\nreturn N.%s', nextIdx, c.fieldName),
			})
		end
		-- assembleInline runs detect.yields and detect.realm over the cyclic cross-module graph.
		local ok, err = pcall(assembleInline, specs)
		if not ok then
			return false, "cross-module cyclic require crashed detect: " .. tostring(err) .. " (INV-01)"
		end
		return true
	end)
end

-- ============================================================================
-- Suite 5: F5 — Requires, Passthrough Respelling, @within & Overloads
-- (INV-13, INV-14, INV-18, INV-20, B08/16/17/18/20/28/29/32)
-- ============================================================================

local function propRequiresRespelled()
	t.suite("pbt: F5 requires, respelled types, and members")

	prop.forAll("passthrough respelling chains (INV-14) and specialization rejection (B29)", function(s: Stream)
		return {
			hops = s:drawRange(1, 3),
			typeName = s:drawOneOf(SAFE_TYPE_NAMES),
		}
	end, function(c: any)
		local specs: { { id: string, src: string, surfaced: boolean? } } = {}
		table.insert(specs, {
			id = "init.luau",
			src = table.concat({
				'local Pass = require("./p1")',
				"export type " .. c.typeName .. " = Pass." .. c.typeName,
				"export type SpecBox = Pass.Box<number>",
				"return {}",
			}, "\n"),
			surfaced = true,
		})
		for h = 1, c.hops do
			local nextTarget = if h == c.hops then "./real" else string.format("./p%d", h + 1)
			table.insert(specs, {
				id = string.format("p%d.luau", h),
				src = string.format('return require("%s")', nextTarget),
				surfaced = false,
			})
		end
		table.insert(specs, {
			id = "real.luau",
			src = table.concat({
				"export type " .. c.typeName .. " = { value: number }",
				"export type Box<T> = { item: T }",
				"return {}",
			}, "\n"),
			surfaced = false,
		})
		local dm = assembleInline(specs)
		local initMod = dm.modules[1]
		local expanded = t.byName(initMod.types, c.typeName)
		if expanded == nil or expanded.fields == nil or #expanded.fields == 0 then
			return false, string.format("passthrough chain (%d hops) failed to expand %s (INV-14)", c.hops, c.typeName)
		end
		local specBox = t.byName(initMod.types, "SpecBox")
		if specBox ~= nil and specBox.fields ~= nil and #specBox.fields > 0 then
			return false, "specialization Pass.Box<number> was wrongly expanded as identity respelling (B29)"
		end
		return true
	end)

	prop.forAll("@within duplicate type names are deduplicated or diagnosed (INV-13)", function(s: Stream)
		return { typeName = s:drawOneOf(SAFE_TYPE_NAMES) }
	end, function(c: any)
		local withinDm, withinDiag = assembleInline({
			{
				id = "Registry.luau",
				src = "export type " .. c.typeName .. " = { b: string }\nreturn {}",
				surfaced = true,
			},
			{
				id = "types.luau",
				src = "--- @within Registry\nexport type " .. c.typeName .. " = { a: number }\nreturn {}",
				surfaced = true,
			},
		})
		local regMod = t.byId(withinDm.modules, "Registry.luau")
		local dupeCount = 0
		for _, ty in regMod.types do
			if ty.name == c.typeName then
				dupeCount += 1
			end
		end
		if dupeCount > 1 and #withinDiag.list == 0 then
			return false,
				string.format(
					"@within silently emitted %d duplicate %s types on Registry with 0 diagnostics (INV-13)",
					dupeCount,
					c.typeName
				)
		end
		return true
	end)

	prop.forAll(
		"foo:2 member names stay constructors (INV-18) and members.callee emits valid Luau (B28)",
		function(s: Stream)
			return {
				memberKey = safeIdent(s, "ctor_") .. ":" .. tostring(s:drawRange(1, 9)),
				uglyKey = s:drawOneOf({ "do-work", 'say"hi"', "a\\b", "has space", "end" }),
			}
		end,
		function(c: any)
			local ctorSrc = table.concat({
				"local Widget = {}",
				"Widget.__index = Widget",
				"function Widget:ping() end",
				"local M = {",
				string.format("\t[%q] = function(): typeof(setmetatable({}, Widget))", c.memberKey),
				"\t\treturn setmetatable({}, Widget)",
				"\tend,",
				"}",
				"M.Widget = Widget",
				"return M",
			}, "\n")
			local ctorDm = assembleInline({ { id = "widget.luau", src = ctorSrc } }, true)
			local wClass = t.byName(ctorDm.modules[1].classes, "Widget")
			local foundCtor = false
			if wClass ~= nil and wClass.constructors ~= nil then
				for _, id in wClass.constructors do
					if id:find(c.memberKey, 1, true) ~= nil then
						foundCtor = true
						break
					end
				end
			end
			if not foundCtor then
				return false,
					string.format(
						"member %q was misclassified as an overload suffix and omitted from constructors (INV-18)",
						c.memberKey
					)
			end

			local calleeDot = membersMod.callee("Holder", ".", c.uglyKey)
			local calleeColon = membersMod.callee("Holder", ":", c.uglyKey)
			if parseMod.parse("local _ = " .. calleeDot) == nil then
				return false, "invalid Luau callee (dot): " .. calleeDot
			end
			if calleeColon:find(":") ~= nil then
				return false, "non-ident colon callee emitted invalid colon syntax: " .. calleeColon
			end
			return true
		end
	)

	-- Filesystem-level containment & .luaurc case-collision determinism (INV-20, B32).
	local tmpBase =
		util.joinPath(util.dirname(t.fixtures), string.format(".tmp-pbt-req-%d", math.floor(os.clock() * 1000000)))
	local okTmp, tmpErr = pcall(function()
		fs.createDirectory(tmpBase)
		local projRoot = util.joinPath(tmpBase, "proj")
		local outside = util.joinPath(tmpBase, "outside")
		fs.createDirectory(projRoot)
		fs.createDirectory(outside)
		fs.createDirectory(util.joinPath(projRoot, "a"))
		fs.createDirectory(util.joinPath(projRoot, "b"))
		fs.writeStringToFile(util.joinPath(outside, "leak.luau"), "return {}")
		fs.writeStringToFile(util.joinPath(projRoot, "a", "m.luau"), "return { v = 1 }")
		fs.writeStringToFile(util.joinPath(projRoot, "b", "m.luau"), "return { v = 2 }")
		fs.writeStringToFile(util.joinPath(projRoot, "entry.luau"), 'return { out = require("@out/leak") }')

		prop.forAll(
			"expandEntries traversal containment and .luaurc case-colliding alias determinism (INV-20)",
			function(s: Stream)
				local upDepth = s:drawRange(1, 4)
				local keyBase = s:drawOneOf({ "pkg", "lib", "mod" })
				local upperKey = keyBase:sub(1, 1):upper() .. keyBase:sub(2)
				return { upDepth = upDepth, lowerKey = keyBase, upperKey = upperKey }
			end,
			function(c: any)
				-- 1. expandEntries MUST reject any `../` path escaping project root (B32).
				local escape = string.rep("../", c.upDepth) .. "outside/leak.luau"
				local entries, err = graphMod.expandEntries(projRoot, escape)
				if entries ~= nil or err == nil then
					return false, "expandEntries failed to reject outside-root entry: " .. escape
				end

				-- 2. .luaurc with case-colliding alias keys must resolve deterministically regardless of key order (INV-20).
				local entryFile = util.joinPath(projRoot, "entry.luau")
				local rc1 = string.format(
					'/* jsonc */\n{\n\t"aliases": {\n\t\t%q: "./a",\n\t\t%q: "./b",\n\t\t"out": "../outside",\n\t},\n}',
					c.upperKey,
					c.lowerKey
				)
				local rc2 = string.format(
					'/* jsonc */\n{\n\t"aliases": {\n\t\t%q: "./b",\n\t\t%q: "./a",\n\t\t"out": "../outside",\n\t},\n}',
					c.lowerKey,
					c.upperKey
				)
				fs.writeStringToFile(util.joinPath(projRoot, ".luaurc"), rc1)
				local p1 = requiresMod.load(projRoot)
				local r1 = requiresMod.resolveString(p1, entryFile, "@" .. c.lowerKey .. "/m")

				fs.writeStringToFile(util.joinPath(projRoot, ".luaurc"), rc2)
				local p2 = requiresMod.load(projRoot)
				local r2 = requiresMod.resolveString(p2, entryFile, "@" .. c.lowerKey .. "/m")

				if not r1.ok or not r2.ok then
					return false, "failed to resolve case-colliding alias"
				end
				if r1.absPath ~= r2.absPath then
					return false,
						string.format(
							"case-colliding .luaurc aliases resolved nondeterministically: %s vs %s (INV-20)",
							tostring(r1.absPath),
							tostring(r2.absPath)
						)
				end
				return true
			end,
			{ runs = math.min(prop.defaultRuns, 20) }
		)
	end)
	rmTree(tmpBase)
	assert(okTmp, tostring(tmpErr))
end

-- ============================================================================
-- Suite 6: F6 — Deterministic RFC-8259 JSON Serialization (INV-09, B04, B25)
-- ============================================================================

local function genControlString(s: Stream): string
	local len = s:drawRange(0, 14)
	local out = table.create(len)
	for i = 1, len do
		local kind = s:drawRange(1, 4)
		if kind == 1 then
			out[i] = string.char(s:drawRange(0, 31))
		elseif kind == 2 then
			out[i] = s:drawOneOf({ '"', "\\", "/", "\n", "\r", "\t", "\b", "\f" })
		else
			out[i] = s:drawString(1, 1, "abcXYZ012-_ ")
		end
	end
	return table.concat(out)
end

local function genJsonValue(s: Stream, depth: number): any
	if depth <= 0 then
		local kind = s:drawRange(1, 8)
		if kind == 1 then
			return s:drawRange(-10000, 10000)
		elseif kind == 2 then
			return -0.0
		elseif kind == 3 then
			return 0 / 0 -- NaN
		elseif kind == 4 then
			return if s:drawBool() then math.huge else -math.huge
		elseif kind == 5 then
			return s:drawRange(-500, 500) / 4
		elseif kind == 6 then
			return s:drawBool()
		elseif kind == 7 then
			return genControlString(s)
		else
			return emit.record({})
		end
	end
	local kind = s:drawRange(1, 5)
	if kind == 1 then
		local arr = {}
		local n = s:drawRange(0, 4)
		for i = 1, n do
			arr[i] = genJsonValue(s, depth - 1)
		end
		return arr
	elseif kind == 2 then
		local obj = {}
		local n = s:drawRange(1, 4)
		for _ = 1, n do
			local k = "k_" .. s:drawString(1, 4, "abcdef012")
			obj[k] = genJsonValue(s, depth - 1)
		end
		return obj
	elseif kind == 3 then
		-- Sparse / fractional / zero-indexed numeric table (B25).
		return { [0] = "z", [1] = 1, [3] = "s", [1.5] = true }
	else
		return genJsonValue(s, 0)
	end
end

local function propEmitJson()
	t.suite("pbt: F6 emit RFC-8259 JSON and user keys")

	prop.forAll("emit.encode produces valid RFC-8259 JSON and order-independent output (B04, B25)", function(s: Stream)
		local val = genJsonValue(s, s:drawRange(0, 2))
		local nKeys = s:drawRange(2, 6)
		local entries: { { k: string, v: any } } = {}
		local used: { [string]: boolean } = {}
		for _ = 1, nKeys do
			local k = "key_" .. s:drawString(1, 5, "abcXYZ012")
			if not used[k] then
				used[k] = true
				table.insert(entries, { k = k, v = genJsonValue(s, 1) })
			end
		end
		return { val = val, entries = entries }
	end, function(c: any)
		-- 1. Both compact and pretty outputs parse cleanly via @std/json.deserialize.
		local compact = emit.encode(c.val, false)
		local pretty = emit.encode(c.val, true)
		local okC, errC = pcall(json.deserialize, compact)
		if not okC then
			return false, "compact emit.encode produced invalid JSON: " .. tostring(errC) .. " -> " .. compact
		end
		local okP, errP = pcall(json.deserialize, pretty)
		if not okP then
			return false, "pretty emit.encode produced invalid JSON: " .. tostring(errP) .. " -> " .. pretty
		end

		-- 2. Negative zero must normalize to `0`, never `"-0"` (B25).
		if emit.encode({ z = -0.0 }, false) ~= '{"z":0}' then
			return false, "-0.0 did not normalize to 0"
		end

		-- 3. Insertion order of object keys must not affect serialized bytes.
		local fwd = {}
		local rev = {}
		for i = 1, #c.entries do
			fwd[c.entries[i].k] = c.entries[i].v
		end
		for i = #c.entries, 1, -1 do
			rev[c.entries[i].k] = c.entries[i].v
		end
		if emit.encode(fwd, false) ~= emit.encode(rev, false) then
			return false, "emit.encode output differed across key insertion orders"
		end
		return true
	end)

	prop.forAll("user __-prefixed @external keys survive JSON serialization verbatim (INV-09)", function(s: Stream)
		local extName = "__" .. s:drawOneOf({ "Internal", "Meta", "Private", "Hidden" }) .. s:drawString(0, 3, "0123")
		local url = "https://example.com/" .. s:drawString(2, 8, "abcdef012")
		return { extName = extName, url = url }
	end, function(c: any)
		local src = string.format(
			"--- @external %s %s\n--- @external Normal https://example.com/normal\nlocal M = {}\nreturn M",
			c.extName,
			c.url
		)
		local dm = assembleInline({ { id = "init.luau", src = src } })
		local encoded = emit.encode(dm, false)
		local decoded = json.deserialize(encoded)
		local exts = decoded.externals
		if type(exts) ~= "table" or exts[c.extName] ~= c.url then
			return false,
				string.format(
					"user @external key %q was dropped during emit.encode (got %s) (INV-09)",
					c.extName,
					tostring(exts and exts[c.extName])
				)
		end
		return true
	end)
end

return function()
	propCommentsTags()
	propTypesSegsInfer()
	propSurfaceDluau()
	propDetectGraphs()
	propRequiresRespelled()
	propEmitJson()
end
