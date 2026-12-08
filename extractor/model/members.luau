--!strict
--- Shared assembly context (clean side-tables, zero `__` scratch fields on
--- emitted DocModel objects) and member builders.

local comments = require("../core/comments")
local detectMod = require("../core/detect")
local emitMod = require("../core/emit")
local graphMod = require("../core/graph")
local inferMod = require("../core/infer")
local parseMod = require("../core/parse")
local segs = require("../core/segs")
local surfaceMod = require("../core/surface")
local tagsMod = require("../core/tags")
local util = require("../core/util")

type Collector = util.Collector
export type ParsedDoc = tagsMod.ParsedDoc
export type ModuleData = graphMod.ModuleData
type Seg = segs.Seg
type DocBlock = comments.DocBlock
type Span = parseMod.Span
type SymValue = surfaceMod.SymValue
type SymField = surfaceMod.SymField

export type SourceSpan = { file: string, line: number, endLine: number? }
export type DeprecatedBadge = { version: string?, note: string? }
export type Badges = {
	custom: { string },
	deprecated: DeprecatedBadge?,
	since: string?,
	yields: boolean?,
	unreleased: boolean?,
	realm: { string }?,
}
export type ParamEntry = { name: string, type: { Seg }?, doc: string? }
export type ReturnEntry = { type: { Seg }?, doc: string? }
export type Signature = { callee: string, segs: { Seg }, params: { ParamEntry }, returns: { ReturnEntry } }
export type FnMember = {
	id: string,
	name: string,
	kind: string,
	overload: boolean?,
	doc: string?,
	tags: Badges,
	visibility: string,
	signature: Signature,
	errors: { { type: string, doc: string? } },
	source: SourceSpan,
}
export type PropMember = {
	id: string,
	name: string,
	kind: string,
	type: { Seg }?,
	doc: string?,
	tags: Badges,
	visibility: string,
	readonly: boolean,
	source: SourceSpan,
}
export type Member = FnMember | PropMember
export type ClassEntry = {
	id: string,
	name: string,
	doc: string?,
	tags: Badges,
	constructors: { string },
	members: { Member },
	within: string?,
	source: SourceSpan,
}
export type TypeFieldEntry = segs.Field
export type TypeDeclEntry = {
	id: string,
	name: string,
	exported: boolean,
	kind: string,
	generics: { segs.Generic },
	definition: { { Seg } }?,
	params: { Seg }?,
	fields: { TypeFieldEntry }?,
	doc: string?,
	tags: Badges,
	visibility: string,
	source: SourceSpan,
}
export type ReexportEntry = {
	id: string,
	name: string,
	within: string?,
	targetModule: string,
	targetMember: string?,
	targetId: string?,
	url: string?,
	realm: { string }?,
	doc: string?,
}
export type ModuleEntry = {
	id: string,
	name: string,
	instancePath: { string },
	internal: boolean?,
	doc: string?,
	aliasOf: string?,
	classes: { ClassEntry },
	members: { Member },
	types: { TypeDeclEntry },
	reexports: { ReexportEntry },
	source: SourceSpan,
}
export type ExternalEntry = string | { url: string?, alias: string, path: string, name: string? }
export type DocModel = {
	schemaVersion: number,
	options: { includePrivate: boolean }?,
	project: { entryPoints: { string } },
	modules: { ModuleEntry },
	externals: { [string]: ExternalEntry }?,
	diagnostics: { util.Diagnostic },
}
export type SigMeta = { generics: { segs.Generic }, annotationTail: { Seg }?, tagReturns: boolean? }
export type PropMeta = { inferred: boolean?, inferCall: any?, mountRealm: boolean? }
export type ReexportMeta = {
	external: boolean?,
	path: { string }?,
	line: number?,
	sink: { Member }?,
	prop: PropMember?,
	containerName: string?,
}
export type TypeForward = { prefix: string?, name: string }
export type MemberSink = { members: { Member }, classes: { ClassEntry }, reexports: { ReexportEntry }, within: string? }
export type Ctx = {
	diag: Collector,
	modules: { ModuleEntry },
	containersByName: { [string]: any },
	containerOfSym: { [any]: any },
	classByTypeId: { [string]: ClassEntry },
	classHasType: { [any]: boolean },
	typesByModule: { [string]: { [string]: string } },
	typeForwards: { [string]: { [string]: TypeForward } },
	ambientTypes: { [string]: string },
	externals: { [string]: ExternalEntry },
	pendingMoves: { { member: any, targetName: string, fromModule: string, targetContainer: any? } },
	forwardedBlocks: { [DocBlock]: boolean },
	sigMeta: { [any]: SigMeta },
	valueSym: { [any]: any },
	constructsSym: { [any]: SymValue },
	returnedRequire: { [any]: string },
	propMeta: { [any]: PropMeta },
	typeWithin: { [any]: string },
	privateTypes: { [any]: boolean },
	reexportMeta: { [any]: ReexportMeta },
	crossCalls: { [any]: any }?,
	graph: graphMod.Graph?,
	includePrivate: boolean?,
}

local members = {}
local EMPTY_DOC: ParsedDoc = tagsMod.parse({})
members.EMPTY_DOC = EMPTY_DOC
members.setmetatableTypeClassLocal = parseMod.setmetatableTypeClassLocal

function members.newCtx(diag: Collector): Ctx
	return {
		diag = diag,
		modules = {},
		containersByName = {},
		containerOfSym = {},
		classByTypeId = {},
		classHasType = {},
		typesByModule = {},
		typeForwards = {},
		ambientTypes = {},
		externals = {},
		pendingMoves = {},
		forwardedBlocks = {},
		sigMeta = {},
		valueSym = {},
		constructsSym = {},
		returnedRequire = {},
		propMeta = {},
		typeWithin = {},
		privateTypes = {},
		reexportMeta = {},
	}
end

function members.span(modId: string, s: Span?): SourceSpan
	return if s == nil
		then { file = modId, line = 1 }
		else { file = modId, line = s.beginLine, endLine = if s.endLine ~= s.beginLine then s.endLine else nil }
end

local function deprecatedBadge(version: string?, note: string?): DeprecatedBadge
	local dep: DeprecatedBadge = { version = version, note = note }
	return if version == nil and note == nil then emitMod.record(dep) else dep
end

function members.buildBadges(doc: ParsedDoc): Badges
	return {
		custom = table.clone(doc.customTags),
		deprecated = if doc.deprecated ~= nil
			then deprecatedBadge(doc.deprecated.version, doc.deprecated.desc)
			else nil,
		since = doc.since,
		yields = if doc.flags.yields then true else nil,
		unreleased = if doc.flags.unreleased then true else nil,
		realm = tagsMod.realmList(doc.flags),
	}
end

function members.overlayBadges(into: Badges, from: Badges)
	into.deprecated, into.since, into.yields, into.unreleased, into.realm =
		into.deprecated or from.deprecated,
		into.since or from.since,
		into.yields or from.yields,
		into.unreleased or from.unreleased,
		into.realm or from.realm
	for _, tag in from.custom do
		if table.find(into.custom, tag) == nil then
			table.insert(into.custom, tag)
		end
	end
end

function members.visibilityOf(name: string, doc: ParsedDoc, exempt: boolean?): string
	if doc.flags.private then
		return "private"
	elseif doc.flags.public or exempt == true then
		return "public"
	end
	return if name:sub(1, 1) == "_" then "private" else "public"
end

function members.memberId(modId: string, kind: string, container: string?, name: string): string
	return modId
		.. "#"
		.. kind
		.. "."
		.. (if container ~= nil and container ~= "" then container .. "." .. name else name)
end

local function isIdentName(name: string): boolean
	return name:match("^[%a_][%w_]*$") ~= nil and parseMod.LUAU_KEYWORDS[name] == nil
end

function members.callee(container: string, accessor: string, name: string): string
	if container == "" then
		return name
	elseif name:sub(1, 1) == "[" and name:sub(-1) == "]" then
		return container .. name
	elseif not isIdentName(name) then
		return container .. '["' .. util.escapeString(name) .. '"]'
	end
	return container .. accessor .. name
end

function members.symKey(value: any): any
	return if value == nil then nil else value.fields or value.fnNode or value
end

function members.eachMember(entry: any, visit: (member: any, owner: any) -> ())
	for _, m in entry.members do
		visit(m, entry)
	end
	for _, cls in entry.classes do
		for _, m in cls.members do
			visit(m, cls)
		end
	end
end

function members.registerContainer(ctx: Ctx, name: string, container: any)
	ctx.containersByName[name] = ctx.containersByName[name] or container
end

function members.mergeDescs(a: string?, b: string?): string?
	if a == nil or a == "" then
		return if b ~= nil and b ~= "" then b else nil
	elseif b == nil or b == "" or b == a then
		return a
	end
	return a .. "\n\n" .. b
end

function members.placingDoc(doc: ParsedDoc): string?
	return members.mergeDescs(if doc.desc ~= "" then doc.desc else nil, doc.placingDesc)
end

function members.byName(list: { any }, name: string): any?
	for _, entry in list do
		if entry.name == name then
			return entry
		end
	end
	return nil
end

function members.tagType(display: string?, generics: { [string]: boolean }?): { Seg }?
	return if display ~= nil then segs.fromTag(display, generics) else nil
end

local function mergeTypeFieldTags(
	fields: { TypeFieldEntry }?,
	tyDoc: ParsedDoc,
	lineFacts: segs.LineFacts,
	genericNames: { [string]: boolean }?
): { TypeFieldEntry }?
	if #tyDoc.fields == 0 then
		return fields
	end
	local merged: { TypeFieldEntry } = fields or {}
	for _, f in tyDoc.fields do
		local existing = members.byName(merged, f.name)
		if existing ~= nil then
			existing.doc = f.desc or existing.doc
			if f.type ~= nil then
				existing.type = members.tagType(f.type, genericNames)
			end
		else
			local at = lineFacts[f.name]
			table.insert(merged, {
				name = f.name,
				type = members.tagType(f.type, genericNames),
				doc = f.desc,
				line = at and at.line,
				docInDisplay = if at ~= nil and at.docInDisplay then true else nil,
			})
		end
	end
	return merged
end

function members.extractTypeBody(
	parsedFile: parseMod.Parsed,
	ty: any,
	tyDoc: ParsedDoc,
	claimIndex: { [number]: DocBlock },
	trailingIndex: comments.TrailingIndex,
	genericNames: { [string]: boolean }
): (string, { { Seg } }?, { TypeFieldEntry }?, segs.LineFacts)
	local rawFields, lineFacts, displayBlock = segs.fields(
		parsedFile,
		ty.stat.type,
		claimIndex,
		trailingIndex,
		genericNames,
		ty.stat.location and ty.stat.location.beginLine
	)
	local fields = mergeTypeFieldTags(rawFields, tyDoc, lineFacts, genericNames)
	local kind = if ty.kind ~= "typefunction"
			and tyDoc.placing ~= nil
			and tyDoc.placing.kind == "interface"
		then "interface"
		else ty.kind
	local definition: { { Seg } }? = nil
	if ty.kind ~= "typefunction" then
		definition = displayBlock or ({ { "unknown" } } :: { { Seg } })
		if ty.stat.type ~= nil and ty.stat.type.tag == "typeof" and #tyDoc.fields > 0 and kind == "interface" then
			definition = nil
		end
	end
	return kind, definition, fields, lineFacts
end

function members.forwardTagDiagnostics(ctx: Ctx, modId: string, block: DocBlock, doc: ParsedDoc)
	if ctx.forwardedBlocks[block] then
		return
	end
	ctx.forwardedBlocks[block] = true
	for _, d in doc.diagnostics do
		ctx.diag:add(d.severity or "warning", d.code, d.message, modId, block.contentLine + d.lineOffset - 1)
	end
end

function members.parseBlock(ctx: Ctx, modId: string, block: DocBlock?): ParsedDoc
	if block == nil then
		return EMPTY_DOC
	end
	local doc = tagsMod.parseBlock(block)
	members.forwardTagDiagnostics(ctx, modId, block, doc)
	return doc
end

function members.returnNodes(fnNode: any?): { any }
	local ra = if fnNode ~= nil then fnNode.returnAnnotation else nil
	if ra == nil then
		return {}
	elseif ra.tag == "explicit" and ra.types ~= nil then
		local nodes: { any } = {}
		for _, pair in ra.types do
			if pair.node ~= nil then
				table.insert(nodes, pair.node)
			end
		end
		return nodes
	end
	return { if ra.tag == "variadic" then ra.type else ra }
end

local function returnTail(ctx: Ctx, sig: Signature): { Seg }?
	local meta, rows = ctx.sigMeta[sig], sig.returns
	if meta == nil or not meta.tagReturns or #rows == 0 then
		return if meta ~= nil then meta.annotationTail else nil
	end
	for _, r in rows do
		if r.type == nil then
			return meta.annotationTail
		end
	end
	if #rows == 1 then
		return rows[1].type
	end
	local tail: { Seg } = { "(" }
	for i, r in rows do
		if i > 1 then
			table.insert(tail, ", ")
		end
		table.move(r.type :: { Seg }, 1, #(r.type :: { Seg }), #tail + 1, tail)
	end
	table.insert(tail, ")")
	return tail
end

function members.signatureSegs(ctx: Ctx, sig: Signature): { Seg }
	local meta = ctx.sigMeta[sig]
	return segs.canonical(segs.signature(if meta ~= nil then meta.generics else {}, sig.params, returnTail(ctx, sig)))
end

local function resolveTagType(rawType: any, gNames: { [string]: boolean }?): { Seg }?
	return if type(rawType) == "string" then members.tagType(rawType, gNames) else rawType
end

function members.mergeParamTags(
	params: { any },
	paramTags: { any },
	hasCode: boolean,
	fnName: string,
	file: string,
	line: number?,
	diag: Collector,
	overrideType: boolean,
	gNames: { [string]: boolean }?,
	fnNode: any?
)
	local ovParams, isSec = fnNode and fnNode.overloadParams, fnNode ~= nil and fnNode.isSecondaryOverload
	for _, tp in paramTags do
		local found, docText = members.byName(params, tp.name), tp.desc or tp.doc
		if found ~= nil then
			found.doc = docText or found.doc
			if tp.type ~= nil and (overrideType or found.type == nil) then
				found.type = resolveTagType(tp.type, gNames)
			end
		elseif not hasCode then
			table.insert(params, { name = tp.name, type = resolveTagType(tp.type, gNames), doc = docText })
		elseif not (ovParams ~= nil and (ovParams[tp.name] or isSec)) then
			diag:warn(
				"param-mismatch",
				string.format("@param %s does not match any parameter of %s", tp.name, fnName),
				file,
				line
			)
		end
	end
end

function members.mergeReturnTags(
	returns: { any },
	returnTags: { any },
	hasRetAnn: boolean,
	fnName: string,
	file: string,
	line: number?,
	diag: Collector,
	overrideType: boolean?,
	gNames: { [string]: boolean }?
): boolean
	local tagReturns = false
	for i, tr in returnTags do
		local target, docText = returns[i], tr.desc or tr.doc
		if target ~= nil then
			target.doc = docText or target.doc
			if tr.type ~= nil and (overrideType or target.type == nil) then
				target.type, tagReturns = resolveTagType(tr.type, gNames), true
			end
		elseif #returns == 0 or not hasRetAnn then
			local row: any = { type = resolveTagType(tr.type, gNames), doc = docText }
			if next(row) == nil then
				emitMod.record(row)
			end
			table.insert(returns, row)
			tagReturns = tagReturns or tr.type ~= nil
		else
			diag:warn(
				"return-count-mismatch",
				string.format("@return #%d exceeds the annotated returns of %s", i, fnName),
				file,
				line
			)
		end
	end
	return tagReturns
end

local function buildSignature(
	ctx: Ctx,
	mod: ModuleData,
	containerName: string,
	name: string,
	accessor: string,
	fnNode: any?,
	doc: ParsedDoc,
	memberLine: number?,
	dropSelf: boolean?
): Signature
	local qualified = if containerName == "" then name else containerName .. "." .. name
	local parsedFile: any, trailingIndex: any = mod.parsed, mod.trailingIndex
	local generics: { segs.Generic }, gNames: { [string]: boolean }, params: { ParamEntry }, paramLines: { [number]: number } =
		{}, {}, {}, {}
	if fnNode ~= nil then
		generics, gNames = segs.generics(parsedFile, fnNode.generics, fnNode.genericPacks)
		params, paramLines = segs.paramEntries(parsedFile, fnNode, gNames)
		local sigLine = fnNode.location and fnNode.location.beginLine
		local retLine = fnNode.returnAnnotation
			and fnNode.returnAnnotation.location
			and fnNode.returnAnnotation.location.beginLine
		for i, p in params do
			local line = paramLines[i]
			if
				trailingIndex ~= nil
				and line ~= nil
				and line ~= sigLine
				and line ~= retLine
				and (i == #params or paramLines[i + 1] ~= line)
			then
				p.doc = comments.trailingText(trailingIndex, line)
			end
		end
		if dropSelf and params[1] ~= nil and params[1].name == "self" then
			table.remove(params, 1)
		end
	end
	local ra = fnNode and fnNode.returnAnnotation
	local returns: { ReturnEntry } = {}
	for _, node in members.returnNodes(fnNode) do
		table.insert(returns, { type = segs.inline(parsedFile, node, gNames) })
	end
	members.mergeParamTags(
		params,
		doc.params,
		fnNode ~= nil,
		qualified,
		mod.id,
		memberLine,
		ctx.diag,
		true,
		gNames,
		fnNode
	)
	local tagReturns =
		members.mergeReturnTags(returns, doc.returns, ra ~= nil, qualified, mod.id, memberLine, ctx.diag, true, gNames)
	local sig: Signature =
		{ callee = members.callee(containerName, accessor, name), segs = {}, params = params, returns = returns }
	ctx.sigMeta[sig] = {
		generics = generics,
		annotationTail = if ra ~= nil then segs.inline(parsedFile, ra, gNames) else nil,
		tagReturns = if tagReturns then true else nil,
	}
	sig.segs = members.signatureSegs(ctx, sig)
	return sig
end

function members.pseudoField(name: string, value: any, isColonMethod: boolean, span: any): any
	return { name = name, value = value, isColonMethod = isColonMethod, keySpan = span, defSpan = span }
end

function members.buildFn(
	ctx: Ctx,
	mod: ModuleData,
	containerName: string,
	field: SymField,
	doc: ParsedDoc,
	secondaryDesc: string?,
	ownerSym: SymValue?,
	sigFnNode: any?
): FnMember
	local name, isColon, isMeta = field.name, field.isColonMethod, surfaceMod.isMetamethod(field.name)
	local placingKind, bodyFnNode = doc.placing and doc.placing.kind, field.value.fnNode
	local fnNode = sigFnNode or bodyFnNode
	local isSelf = not isColon and isIdentName(name) and surfaceMod.isSelfMethod(fnNode)
	local kind = if placingKind == "function"
		then "function"
		elseif isMeta then "metamethod"
		elseif isColon or placingKind == "method" or isSelf then "method"
		else "function"
	local fn: FnMember = {
		id = members.memberId(mod.id, "fn", containerName, name),
		name = name,
		kind = kind,
		doc = members.mergeDescs(doc.desc, secondaryDesc),
		tags = members.buildBadges(doc),
		visibility = members.visibilityOf(name, doc, isMeta),
		signature = buildSignature(
			ctx,
			mod,
			containerName,
			name,
			if kind == "method" then ":" else ".",
			fnNode,
			doc,
			field.defSpan and field.defSpan.beginLine,
			kind == "method" and isSelf
		),
		errors = {},
		source = members.span(mod.id, field.defSpan),
	}
	if fn.tags.deprecated == nil then
		local dep = parseMod.extractDeprecationAttr(mod.parsed, bodyFnNode or fnNode)
		if dep ~= nil then
			fn.tags.deprecated = deprecatedBadge(nil, dep.note)
		end
	end
	for _, err in doc.errors do
		table.insert(fn.errors, { type = err.type, doc = err.desc })
	end
	if fn.tags.yields ~= true and detectMod.yields(ctx.graph, mod, bodyFnNode, ownerSym) then
		fn.tags.yields = true
	end
	fn.tags.realm = fn.tags.realm
		or detectMod.realm(ctx.graph, mod, bodyFnNode, ownerSym)
		or (if field.branchRealm ~= nil then { field.branchRealm } else nil)
	local classLocal = parseMod.constructedClassLocal(bodyFnNode)
	if classLocal ~= nil and mod.surface ~= nil and mod.surface.env[classLocal] ~= nil then
		ctx.constructsSym[fn] = mod.surface.env[classLocal]
	end
	if field.value.returnedRequire ~= nil and mod.requireTargets[field.value.returnedRequire] ~= nil then
		ctx.returnedRequire[fn] = mod.requireTargets[field.value.returnedRequire]
	end
	return fn
end

function members.buildProp(
	ctx: Ctx,
	mod: ModuleData,
	containerName: string,
	field: SymField,
	doc: ParsedDoc,
	secondaryDesc: string?,
	ownerSym: SymValue?
): PropMember
	local name, typeNode = field.name, field.declaredType or field.value.castType or field.value.annotation
	local isAny = typeNode ~= nil
		and typeNode.tag == "reference"
		and typeNode.prefix == nil
		and typeNode.name ~= nil
		and typeNode.name.text == "any"
	local ownerEntry = if typeNode == nil or isAny then detectMod.ownerFieldEntry(mod, ownerSym, name) else nil
	typeNode = if ownerEntry ~= nil and ownerEntry.value ~= nil then ownerEntry.value else typeNode
	local typeSegs: { Seg }?, inferred = nil, false
	if doc.placingType ~= nil then
		typeSegs = members.tagType(doc.placingType, nil)
	elseif typeNode ~= nil then
		typeSegs = segs.inline(mod.parsed, typeNode, nil)
	else
		local container = if field.value.kind == "table" then ctx.containerOfSym[members.symKey(field.value)] else nil
		typeSegs = if container ~= nil
			then { { text = container.name, id = container.id } }
			else inferMod.fromValue(field.value)
		inferred = typeSegs ~= nil
	end
	local badges, mountRealm = members.buildBadges(doc), false
	if badges.realm == nil then
		badges.realm = detectMod.propRealm(field.value)
			or (if field.branchRealm ~= nil then { field.branchRealm } else nil)
		mountRealm = badges.realm ~= nil and field.branchRealm == nil
	end
	local prop: PropMember = {
		id = members.memberId(mod.id, "prop", containerName, name),
		name = name,
		kind = "prop",
		type = typeSegs,
		doc = members.mergeDescs(members.mergeDescs(doc.desc, secondaryDesc) or field.trailingDesc, doc.placingDesc),
		tags = badges,
		visibility = members.visibilityOf(name, doc),
		readonly = doc.flags.readonly == true or field.readonly == true or detectMod.propReadonly(mod, ownerSym, name),
		source = members.span(mod.id, field.defSpan),
	}
	local inferCall = if typeSegs == nil and surfaceMod.unguard(field.value).calleeValue ~= nil
		then field.value
		else nil
	if inferred or inferCall ~= nil or mountRealm then
		ctx.propMeta[prop] = {
			inferred = if inferred then true else nil,
			inferCall = inferCall,
			mountRealm = if mountRealm then true else nil,
		}
	end
	return prop
end

function members.newContainer(
	ctx: Ctx,
	mod: ModuleData,
	name: string,
	doc: ParsedDoc,
	sourceSpan: Span?,
	within: string?
): ClassEntry
	local class: ClassEntry = {
		id = members.memberId(mod.id, "class", within, name),
		name = name,
		doc = if doc.desc ~= "" then doc.desc else nil,
		tags = members.buildBadges(doc),
		constructors = {},
		members = {},
		within = within,
		source = members.span(mod.id, sourceSpan),
	}
	members.registerContainer(ctx, name, class)
	if within ~= nil then
		members.registerContainer(ctx, within .. "." .. name, class)
	end
	return class
end

function members.sinks(container: any, from: any, within: string?): MemberSink
	return { members = container.members, classes = from.classes, reexports = from.reexports, within = within }
end

function members.docBlockOf(field: any): any?
	return field.defDoc or field.fieldDoc or field.value.defDoc
end

local function hasNamespaceContent(value: SymValue, doc: ParsedDoc): boolean
	if (doc.placing ~= nil and doc.placing.kind == "class") or value.metatable ~= nil then
		return true
	end
	for _, f in value.fields or {} do
		local fk = surfaceMod.unguard(f.value).kind
		if
			fk == "function"
			or fk == "table"
			or fk == "require"
			or fk == "import"
			or f.defDoc ~= nil
			or f.fieldDoc ~= nil
		then
			return true
		end
	end
	return false
end

function members.buildMembers(
	ctx: Ctx,
	mod: ModuleData,
	containerName: string,
	sym: any,
	out: MemberSink?,
	ownerSym: any?
)
	local owner, overloadCounts = ownerSym or sym, {} :: { [string]: number }
	local function emitMember(member: any, value: SymValue, doc: ParsedDoc)
		ctx.valueSym[member] = members.symKey(value)
		if doc.within ~= nil and (out == nil or doc.within ~= containerName) then
			table.insert(ctx.pendingMoves, { member = member, targetName = doc.within, fromModule = mod.id })
		elseif out ~= nil then
			table.insert(out.members, member)
		end
	end
	local function addFn(fn: FnMember, value: SymValue, doc: ParsedDoc)
		local count = (overloadCounts[fn.id] or 0) + 1
		overloadCounts[fn.id] = count
		if count > 1 then
			fn.id, fn.overload = fn.id .. ":" .. tostring(count), true
		end
		emitMember(fn, value, doc)
	end

	for _, field in (sym.fields or {}) :: { SymField } do
		if not (field.name:sub(1, 1) == "[" and field.name:sub(-1) == "]") and field.name:find(".", 1, true) ~= nil then
			continue
		end
		local value, mounted, block = field.value, surfaceMod.unguard(field.value), members.docBlockOf(field)
		if out == nil then
			if block == nil then
				continue
			end
			local sDoc = tagsMod.parseBlock(block)
			if
				sDoc.within == nil
				or (
					not sDoc.flags.ignore
					and value.kind ~= "function"
					and (value.kind == "table" or mounted.kind == "require" or mounted.kind == "import")
				)
			then
				continue
			end
		end
		local doc = members.parseBlock(ctx, mod.id, block)
		if block == nil and mod.claimIndex ~= nil then
			local oe = detectMod.ownerFieldEntry(mod, owner, field.name)
			if oe ~= nil and oe.key ~= nil and mod.claimIndex[oe.key.location.beginLine] ~= nil then
				doc = members.parseBlock(ctx, mod.id, mod.claimIndex[oe.key.location.beginLine])
			end
		end
		if doc.flags.ignore then
			continue
		end
		local secDesc = if out ~= nil
				and field.defDoc ~= nil
				and field.fieldDoc ~= nil
			then members.parseBlock(ctx, mod.id, field.fieldDoc).desc
			else nil

		local castType = field.declaredType or (if value.kind ~= "table" then value.castType else nil)
		local castFnTypes = if castType ~= nil then surfaceMod.collectFunctionTypes(castType) else nil
		if castFnTypes ~= nil and #castFnTypes == 1 and value.kind == "literal" and value.valueKind == "nil" then
			castFnTypes = nil
		end

		if castFnTypes == nil and out ~= nil and (mounted.kind == "require" or mounted.kind == "import") then
			local isImp = mounted.kind == "import"
			local base = if isImp then mounted.base else mounted
			local targetMod, ext = base and mod.requireTargets[base], base and mod.externalRequires[base]
			if targetMod ~= nil or ext ~= nil then
				local reexport: ReexportEntry = {
					id = members.memberId(mod.id, "reexport", out.within, field.name),
					name = field.name,
					within = out.within,
					targetModule = if ext ~= nil then ext.spelling else targetMod :: string,
					targetMember = if isImp then table.concat(mounted.path or {}, ".") else nil,
					url = ext and ext.url,
					doc = if doc.desc ~= "" then doc.desc else nil,
					realm = tagsMod.realmList(doc.flags)
						or detectMod.propRealm(value)
						or (if field.branchRealm ~= nil then { field.branchRealm } else nil),
				}
				ctx.reexportMeta[reexport] = {
					external = if ext ~= nil then true else nil,
					path = if ext == nil and isImp then mounted.path else nil,
					line = if ext == nil then field.keySpan.beginLine else nil,
					sink = if ext == nil then out.members else nil,
					prop = if ext == nil
						then members.buildProp(ctx, mod, containerName, field, doc, secDesc, owner)
						else nil,
					containerName = containerName,
				}
				table.insert(out.reexports, reexport)
				if ext ~= nil and ctx.externals[ext.spelling] == nil then
					ctx.externals[ext.spelling] = { url = ext.url, alias = ext.alias, path = ext.path }
				end
				continue
			end
		end

		if castFnTypes ~= nil then
			local fnNodes, ovParams: { [string]: boolean }? = {} :: { any }, if #castFnTypes > 1 then {} else nil
			for _, ft in castFnTypes do
				local fnNode = surfaceMod.fnNodeFromType(ft)
				table.insert(fnNodes, fnNode)
				if ovParams ~= nil then
					for _, pair in fnNode.parameters or {} do
						if pair.node ~= nil and pair.node.name ~= nil then
							ovParams[pair.node.name.text] = true
						end
					end
				end
			end
			for i, fnNode in fnNodes do
				fnNode.overloadParams, fnNode.isSecondaryOverload = ovParams, i > 1
				addFn(members.buildFn(ctx, mod, containerName, field, doc, secDesc, owner, fnNode), value, doc)
			end
		elseif value.kind == "function" then
			if
				block ~= nil
				or not surfaceMod.isMetamethod(field.name)
				or (field.isDeclared and field.name ~= "__index" and field.name ~= "__newindex")
			then
				addFn(members.buildFn(ctx, mod, containerName, field, doc, secDesc, owner), value, doc)
			end
		elseif
			out ~= nil
			and value.kind == "table"
			and field.declaredType == nil
			and value.castType == nil
			and value.annotation == nil
			and #value.fields > 0
			and ctx.containerOfSym[members.symKey(value)] == nil
			and members.visibilityOf(field.name, doc) == "public"
			and (doc.placing == nil or doc.placing.kind == "class")
			and not doc.flags.readonly
			and hasNamespaceContent(value, doc)
		then
			local nestedName = containerName .. "." .. field.name
			local nested = members.newContainer(ctx, mod, field.name, doc, field.defSpan, containerName)
			ctx.containerOfSym[members.symKey(value)] = nested
			members.buildMembers(ctx, mod, nestedName, value, members.sinks(nested, out, nestedName))
			table.insert(out.classes, nested)
		else
			emitMember(members.buildProp(ctx, mod, containerName, field, doc, secDesc, owner), value, doc)
		end
	end
end

return members
