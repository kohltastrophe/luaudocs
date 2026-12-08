--!strict
--- Pass 1 (per module in graph order). Builds `ModuleEntry`, root/orphan/declared
--- classes, types (recording local & `@ignore` alias forwards and hiding
--- non-exported types by default), floating placing blocks, and `@external`s.

local comments = require("../core/comments")
local graphMod = require("../core/graph")
local parseMod = require("../core/parse")
local segs = require("../core/segs")
local surfaceMod = require("../core/surface")
local tagsMod = require("../core/tags")
local members = require("./members")

type Ctx = members.Ctx
type ModuleData = members.ModuleData
type ModuleEntry = members.ModuleEntry
type ClassEntry = members.ClassEntry
type TypeDeclEntry = members.TypeDeclEntry
type ParsedDoc = members.ParsedDoc

local build = {}

local function aliasForwardTarget(ty: any): members.TypeForward?
	if ty.kind == "typefunction" or ty.stat == nil or ty.stat.type == nil then
		return nil
	end
	local tn = parseMod.unwrapGroup(ty.stat.type)
	if tn == nil or tn.tag ~= "reference" or tn.name == nil then
		return nil
	end
	local prefix = if tn.prefix ~= nil then tn.prefix.text else nil
	return if prefix ~= nil or tn.name.text ~= ty.name then { prefix = prefix, name = tn.name.text } else nil
end

local function interfaceDecl(ctx: Ctx, mod: ModuleData, doc: ParsedDoc, span: any): TypeDeclEntry
	local placing = doc.placing :: tagsMod.Placing
	local fields: { members.TypeFieldEntry } = {}
	for _, f in doc.fields do
		table.insert(fields, { name = f.name, type = members.tagType(f.type, nil), doc = f.desc })
	end
	local id, display = members.memberId(mod.id, "type", nil, placing.name), members.tagType(doc.placingType, nil)
	ctx.typesByModule[mod.id][placing.name] = id
	local decl: TypeDeclEntry = {
		id = id,
		name = placing.name,
		exported = true,
		kind = if placing.kind == "interface" then "interface" else "alias",
		generics = {},
		definition = if display ~= nil then { display } else nil,
		fields = if #fields > 0 then fields else nil,
		doc = members.placingDoc(doc),
		tags = members.buildBadges(doc),
		visibility = members.visibilityOf(placing.name, doc, true),
		source = members.span(mod.id, span),
	}
	if doc.within ~= nil then
		ctx.typeWithin[decl] = doc.within
	end
	return decl
end

local function classSymOfType(surface: any, ty: any): surfaceMod.SymValue?
	local cl = if ty.stat ~= nil then members.setmetatableTypeClassLocal(ty.stat.type) else nil
	return if cl ~= nil then surface.env[cl] else nil
end

local function declareClass(
	ctx: Ctx,
	mod: ModuleData,
	entry: ModuleEntry,
	name: string,
	doc: ParsedDoc,
	span: any
): ClassEntry?
	if members.byName(entry.classes, name) ~= nil then
		ctx.diag:warn(
			"duplicate-class",
			string.format("@class %s is already declared in this module; ignoring the duplicate", name),
			mod.id,
			span and span.beginLine
		)
		return nil
	end
	local class = members.newContainer(ctx, mod, name, doc, span, nil)
	table.insert(entry.classes, class)
	return class
end

local function harvestMetamethods(ctx: Ctx, mod: ModuleData, sym: any, containerName: string, sink: any)
	local mt = sym.metatable
	if mt == nil or mt.kind ~= "table" or members.symKey(mt) == members.symKey(sym) then
		return
	end
	local mtFields: { surfaceMod.SymField } = {}
	for _, f in mt.fields do
		if surfaceMod.isMetamethod(f.name) and f.value.kind == "function" then
			table.insert(mtFields, f)
		end
	end
	if #mtFields > 0 then
		members.buildMembers(ctx, mod, containerName, { kind = "table", span = mt.span, fields = mtFields }, sink, sym)
	end
end

local function discoverOrphanClasses(ctx: Ctx, mod: ModuleData, entry: ModuleEntry, surface: any, result: any)
	local attached: { [any]: any } = {}
	members.eachMember(entry, function(m)
		local k = members.symKey(ctx.constructsSym[m])
		if k ~= nil and attached[k] == nil then
			attached[k] = false
		end
	end)
	for _, ty in surface.types do
		local k = members.symKey(classSymOfType(surface, ty))
		if k ~= nil and not attached[k] then
			attached[k] = ty.name
		end
	end

	local resultKey, orphans = members.symKey(result), {} :: { { value: any, doc: ParsedDoc, name: string } }
	for cstLocal, value in surface.env do
		local k = members.symKey(value)
		if value.kind == "table" and k ~= resultKey and ctx.containerOfSym[k] == nil then
			local doc = if value.defDoc ~= nil then tagsMod.parseBlock(value.defDoc) else members.EMPTY_DOC
			local name = tagsMod.className(doc)
				or (
					if attached[k] ~= nil and surfaceMod.isSelfIndexing(value)
						then (if attached[k] ~= false then attached[k] else cstLocal.name.text)
						else nil
				)
			if name ~= nil and not doc.flags.ignore then
				table.insert(orphans, { value = value, doc = doc, name = name })
			end
		end
	end
	table.sort(orphans, function(a, b)
		local sa, sb = a.value.span, b.value.span
		local la, lb = if sa ~= nil then sa.beginLine else 0, if sb ~= nil then sb.beginLine else 0
		if la ~= lb then
			return la < lb
		end
		local ca, cb = if sa ~= nil then sa.beginColumn else 0, if sb ~= nil then sb.beginColumn else 0
		return if ca ~= cb then ca < cb else a.name < b.name
	end)
	local seenSyms, orphanOwned = {} :: { [any]: boolean }, {} :: { [any]: boolean }
	for _, orphan in orphans do
		local k = members.symKey(orphan.value)
		if seenSyms[k] or ctx.containerOfSym[k] ~= nil then
			continue
		end
		seenSyms[k] = true
		local class = declareClass(ctx, mod, entry, orphan.name, orphan.doc, orphan.value.span)
		if orphan.value.defDoc ~= nil then
			members.forwardTagDiagnostics(ctx, mod.id, orphan.value.defDoc, orphan.doc)
		end
		if class == nil then
			continue
		end
		ctx.containerOfSym[k] = class
		if ctx.containersByName[orphan.name] == entry then
			ctx.containersByName[orphan.name] = class
		end
		members.buildMembers(ctx, mod, orphan.name, orphan.value, members.sinks(class, entry))
		for _, m in class.members do
			if ctx.valueSym[m] ~= nil then
				orphanOwned[ctx.valueSym[m]] = true
			end
		end
	end
	for i = #entry.members, 1, -1 do
		local k = ctx.valueSym[entry.members[i]]
		if k ~= nil and orphanOwned[k] then
			table.remove(entry.members, i)
		end
	end
end

function build.run(ctx: Ctx, mod: ModuleData)
	local types: { [string]: string } = {}
	for _, ty in (if mod.surface ~= nil then mod.surface.types else {}) do
		types[ty.name] = members.memberId(mod.id, "type", nil, ty.name)
	end
	ctx.typesByModule[mod.id], ctx.typeForwards[mod.id] = types, {}

	for _, b in mod.blocks or {} do
		if b.doc then
			for _, ext in tagsMod.parseBlock(b).externals do
				local existing = ctx.externals[ext.name]
				if existing ~= nil and existing ~= ext.url then
					ctx.diag:warn(
						"duplicate-external",
						string.format(
							"@external %s: already mapped to %s; this one is ignored",
							ext.name,
							tostring(existing)
						),
						mod.id,
						b.contentLine + ext.lineOffset - 1
					)
				elseif existing == nil then
					ctx.externals[ext.name] = ext.url
				end
			end
		end
	end

	local entry: ModuleEntry = {
		id = mod.id,
		name = mod.name,
		instancePath = mod.instancePath,
		internal = if not mod.surfaced then true else nil,
		doc = nil,
		classes = {},
		members = {},
		types = {},
		reexports = {},
		source = members.span(mod.id, nil),
	}
	local skipped = mod.excluded or mod.outsideEntries
	if not skipped then
		table.insert(ctx.modules, entry)
	end
	if mod.parsed == nil or mod.surface == nil then
		return
	end

	local surface: any, parsedFile: any = mod.surface, mod.parsed
	local result: any, full = surface.result, mod.surfaced and not skipped
	local floatingClassDoc: ParsedDoc?, floatingClassSpan: any = nil, nil
	if not (result ~= nil and result.defDoc ~= nil and tagsMod.className(tagsMod.parseBlock(result.defDoc)) ~= nil) then
		local b, p = graphMod.floatingClassBlock(mod)
		if b ~= nil and p ~= nil then
			floatingClassDoc, floatingClassSpan, b.claimed = p, b.span, true
			members.forwardTagDiagnostics(ctx, mod.id, b, p)
		end
	end
	local rootDoc = if full and result ~= nil then members.parseBlock(ctx, mod.id, result.defDoc) else members.EMPTY_DOC
	local rootIsIface = rootDoc.placing ~= nil
		and (rootDoc.placing.kind == "interface" or rootDoc.placing.kind == "type")
	local classDoc = if tagsMod.className(rootDoc) ~= nil
		then rootDoc
		elseif floatingClassDoc ~= nil then floatingClassDoc
		else members.EMPTY_DOC
	local className = tagsMod.className(classDoc)

	if full and result ~= nil then
		if result.kind == "require" then
			local ext = mod.externalRequires[result]
			entry.aliasOf = mod.requireTargets[result] or (ext and ext.spelling)
		elseif result.kind == "opaque" and result.instanceClass == nil then
			ctx.diag:info(
				"surface-opaque",
				"module return value could not be statically analyzed",
				mod.id,
				result.span and result.span.beginLine
			)
		end
	end
	if full then
		local mBlock = if mod.blocks ~= nil then comments.moduleDoc(mod.blocks, surface.firstStatLine) else nil
		local mDoc = if mBlock ~= nil and tagsMod.parseBlock(mBlock).placing == nil
			then members.parseBlock(ctx, mod.id, mBlock)
			else nil
		if mDoc ~= nil and mBlock ~= nil then
			mBlock.claimed = true
		end
		entry.doc = if mDoc ~= nil and mDoc.desc ~= ""
			then mDoc.desc
			elseif classDoc.desc ~= "" then classDoc.desc
			elseif rootDoc.desc ~= "" and not rootIsIface then rootDoc.desc
			else nil
	end

	local rootContainer: any = entry
	if full then
		if result ~= nil and result.kind == "table" then
			local rootName = className or mod.name
			entry.name = rootName
			local cDoc = if className == nil and not rootIsIface then rootDoc else classDoc
			if surfaceMod.classify(result, className ~= nil) then
				local class = members.newContainer(ctx, mod, rootName, cDoc, result.span, nil)
				ctx.containerOfSym[members.symKey(result)], rootContainer = class, class
				local sink = members.sinks(class, entry)
				members.buildMembers(ctx, mod, rootName, result, sink)
				harvestMetamethods(ctx, mod, result, rootName, sink)
				table.insert(entry.classes, 1, class)
			else
				members.registerContainer(ctx, rootName, entry)
				ctx.containerOfSym[members.symKey(result)] = entry
				local sink = members.sinks(entry, entry)
				members.buildMembers(ctx, mod, rootName, result, sink)
				harvestMetamethods(ctx, mod, result, rootName, sink)
			end
		elseif result ~= nil and result.kind == "function" then
			table.insert(
				entry.members,
				members.buildFn(ctx, mod, "", members.pseudoField(mod.name, result, false, result.span), rootDoc, nil)
			)
			members.registerContainer(ctx, mod.name, entry)
		else
			members.registerContainer(ctx, mod.name, entry)
		end
		if className ~= nil and (result == nil or result.kind ~= "table") then
			declareClass(ctx, mod, entry, className, classDoc, floatingClassSpan or (result and result.span))
		end
		discoverOrphanClasses(ctx, mod, entry, surface, result)
	elseif result ~= nil and result.kind == "table" then
		members.buildMembers(ctx, mod, entry.name, result, nil)
	end

	-- Type declarations (recording local/`@ignore` forwards and hiding non-exported types by default).
	local forwards, emitted, rootIface: ParsedDoc? =
		ctx.typeForwards[mod.id], {} :: { [string]: boolean }, if rootIsIface then rootDoc else nil
	for _, ty in surface.types do
		local tyDoc = members.EMPTY_DOC
		if ty.doc ~= nil then
			local pl = tagsMod.parseBlock(ty.doc).placing
			if pl == nil or pl.kind == "type" or pl.kind == "interface" then
				tyDoc = members.parseBlock(ctx, mod.id, ty.doc)
			end
		end
		if not ty.exported or tyDoc.flags.ignore then
			local fwd = aliasForwardTarget(ty)
			if fwd ~= nil and forwards[ty.name] == nil then
				forwards[ty.name] = fwd
			end
		end
		if tyDoc.flags.ignore or (not full and tyDoc.within == nil and tyDoc.placing == nil) then
			continue
		end
		local typeName = if tyDoc.placing ~= nil
				and (tyDoc.placing.kind == "type" or tyDoc.placing.kind == "interface")
			then tyDoc.placing.name
			else ty.name
		if rootIface ~= nil and rootIface.placing ~= nil and rootIface.placing.name == typeName then
			if tyDoc == members.EMPTY_DOC or (#tyDoc.fields == 0 and #rootIface.fields > 0) then
				tyDoc = rootIface
			end
			rootIface = nil
		end
		local generics, gNames = segs.generics(parsedFile, ty.stat.generics, ty.stat.genericPacks)
		local kind, definition, fields =
			members.extractTypeBody(parsedFile, ty, tyDoc, mod.claimIndex or {}, mod.trailingIndex or {}, gNames)
		local typefnParams: { segs.Seg }? = nil
		if ty.kind == "typefunction" and ty.stat.body ~= nil then
			typefnParams = {}
			segs.pushParamList(typefnParams :: { segs.Seg }, (segs.paramEntries(parsedFile, ty.stat.body, gNames)))
		end
		local baseVis = members.visibilityOf(typeName, tyDoc, ty.exported)
		local decl: TypeDeclEntry = {
			id = members.memberId(mod.id, "type", nil, ty.name),
			name = typeName,
			exported = ty.exported,
			kind = kind,
			generics = generics,
			definition = definition,
			params = typefnParams,
			fields = fields,
			doc = members.placingDoc(tyDoc),
			tags = members.buildBadges(tyDoc),
			visibility = if ty.exported or tyDoc.flags.public or tyDoc.placing ~= nil then baseVis else "private",
			source = members.span(mod.id, ty.stat.location),
		}
		if baseVis == "private" then
			ctx.privateTypes[decl] = true
		end
		if tyDoc.within ~= nil then
			ctx.typeWithin[decl] = tyDoc.within
		end
		table.insert(entry.types, decl)
		types[ty.name] = decl.id
		if types[typeName] == nil or not emitted[typeName] then
			types[typeName] = decl.id
		end
		emitted[ty.name], emitted[typeName] = true, true
		local sym = classSymOfType(surface, ty)
		local cls = if sym ~= nil then ctx.containerOfSym[members.symKey(sym)] else nil
		if cls ~= nil and not ctx.classHasType[cls] then
			ctx.classHasType[cls], ctx.classByTypeId[decl.id] = true, cls
		end
	end
	for _, ty in surface.types do
		if not emitted[ty.name] then
			types[ty.name] = nil
		end
	end
	if full and rootIface ~= nil then
		table.insert(entry.types, interfaceDecl(ctx, mod, rootIface, nil))
	end

	-- `.d.luau` declared classes.
	for _, decl in surface.declaredClasses or {} do
		local doc = members.parseBlock(ctx, mod.id, decl.value.defDoc)
		local secDoc = if decl.secondaryDoc ~= nil then members.parseBlock(ctx, mod.id, decl.secondaryDoc) else nil
		if secDoc ~= nil then
			doc = table.clone(doc)
			doc.desc = members.mergeDescs(doc.desc, secDoc.desc) or ""
		end
		if doc.flags.ignore or (secDoc ~= nil and secDoc.flags.ignore) then
			continue
		end
		local cName = tagsMod.className(doc) or (secDoc and tagsMod.className(secDoc)) or decl.name
		if not full then
			members.buildMembers(ctx, mod, cName, decl.value, nil)
			continue
		end
		local cls = declareClass(ctx, mod, entry, cName, doc, decl.value.span)
		if cls == nil then
			continue
		end
		if secDoc ~= nil then
			members.overlayBadges(cls.tags, members.buildBadges(secDoc))
		end
		ctx.containerOfSym[members.symKey(decl.value)] = cls
		if ctx.containersByName[cName] == entry then
			ctx.containersByName[cName] = cls
		end
		if rootContainer == entry and cName == entry.name then
			rootContainer = cls
		end
		members.buildMembers(ctx, mod, cName, decl.value, members.sinks(cls, entry))
		for _, nm in { decl.name, cName } do
			types[nm], ctx.ambientTypes[nm] = types[nm] or cls.id, ctx.ambientTypes[nm] or cls.id
		end
		if entry.doc == nil and cName == entry.name and cls.doc ~= nil then
			entry.doc = cls.doc
		end
	end

	-- Floating placing blocks & orphaned-doc-block info.
	for _, b in mod.blocks or {} do
		if not b.doc or ctx.forwardedBlocks[b] then
			continue
		end
		local doc = tagsMod.parseBlock(b)
		if doc.placing ~= nil then
			members.forwardTagDiagnostics(ctx, mod.id, b, doc)
			if doc.flags.ignore then
				continue
			end
			local pl = doc.placing
			if pl.kind == "class" then
				if ctx.containersByName[pl.name] == nil then
					table.insert(entry.classes, members.newContainer(ctx, mod, pl.name, doc, b.span, nil))
				else
					ctx.diag:info(
						"duplicate-class",
						string.format("@class %s already exists; this declaration is ignored", pl.name),
						mod.id,
						b.span and b.span.beginLine
					)
				end
			elseif pl.kind == "interface" or pl.kind == "type" then
				table.insert(entry.types, interfaceDecl(ctx, mod, doc, b.span))
			else
				local container = doc.within or entry.name
				local pseudo = members.pseudoField(
					pl.name,
					{ kind = if pl.kind == "prop" then "opaque" else "function" },
					pl.kind == "method",
					b.span
				)
				local m: members.Member = if pl.kind == "prop"
					then members.buildProp(ctx, mod, container, pseudo, doc, nil)
					else members.buildFn(ctx, mod, container, pseudo, doc, nil)
				table.insert(ctx.pendingMoves, {
					member = m,
					targetName = container,
					fromModule = mod.id,
					targetContainer = if doc.within == nil then rootContainer else nil,
				})
			end
		elseif not b.claimed and not mod.excluded and (#doc.params > 0 or doc.within ~= nil) then
			ctx.diag:info("orphaned-doc-block", "doc block is not attached to any statement", mod.id, b.span.beginLine)
		end
	end
end

return build
