--!strict
--- Pass 2 across the whole model: `@within` moves, dedupe (INV-13), re-exports
--- (including transparent bare re-exports across excluded/internal modules),
--- call-return inference + generic call-arg substitution, respelled types
--- (INV-14), local/`@ignore` type forwarding, ref resolution, constructors (INV-18).

local comments = require("../core/comments")
local graphMod = require("../core/graph")
local inferMod = require("../core/infer")
local irMod = require("../core/ir")
local parseMod = require("../core/parse")
local segs = require("../core/segs")
local surfaceMod = require("../core/surface")
local tagsMod = require("../core/tags")
local util = require("../core/util")
local cachePass = require("./cache")
local members = require("./members")

type Ctx = members.Ctx
type Graph = graphMod.Graph
type ModuleEntry = members.ModuleEntry
type TypeDeclEntry = members.TypeDeclEntry
type TypeFieldEntry = members.TypeFieldEntry
type ReexportEntry = members.ReexportEntry

local finalize = {}
local MAX_STEPS = 256

local function warnOrphan(ctx: Ctx, within: string, file: string, line: number?)
	ctx.diag:warn("orphaned-within", string.format("@within %s: no class or module with that name", within), file, line)
end

local function retarget(member: any, fromModule: string, targetName: string)
	member.id = members.memberId(fromModule, if member.kind == "prop" then "prop" else "fn", targetName, member.name)
	if member.signature ~= nil then
		member.signature.callee = members.callee(targetName, if member.kind == "method" then ":" else ".", member.name)
	end
end

local function moveTypesAndMembers(ctx: Ctx)
	local entryOfContainer: { [any]: ModuleEntry } = {}
	for _, entry in ctx.modules do
		entryOfContainer[entry] = entry
		for _, cls in entry.classes do
			entryOfContainer[cls] = entry
		end
	end
	local tMoves: { { decl: TypeDeclEntry, from: ModuleEntry, to: ModuleEntry } } = {}
	for _, entry in ctx.modules do
		for _, decl in entry.types do
			local within = ctx.typeWithin[decl]
			if within == nil then
				continue
			end
			local target = ctx.containersByName[within]
			if target == nil then
				warnOrphan(ctx, within, entry.id, decl.source.line)
			elseif entryOfContainer[target] ~= nil and entryOfContainer[target] ~= entry then
				table.insert(tMoves, { decl = decl, from = entry, to = entryOfContainer[target] })
			end
		end
	end
	for _, mv in tMoves do
		local idx = table.find(mv.from.types, mv.decl)
		if idx ~= nil then
			table.remove(mv.from.types, idx)
		end
		table.insert(mv.to.types, mv.decl)
	end

	for _, move in ctx.pendingMoves do
		local target = move.targetContainer or ctx.containersByName[move.targetName]
		if target == nil then
			warnOrphan(ctx, move.targetName, move.fromModule, move.member.source.line)
			continue
		end
		local member = move.member
		local cname = if target.within ~= nil then target.within .. "." .. target.name else target.name
		local existing = members.byName(target.members, member.name)
		local mSym, eSym = ctx.valueSym[member], existing and ctx.valueSym[existing]
		if existing ~= nil and mSym ~= nil and eSym ~= nil and eSym ~= mSym then
			ctx.diag:warn(
				"duplicate-within",
				string.format(
					"@within %s: a different %s is already declared there (%s:%d); this one is dropped",
					move.targetName,
					member.name,
					existing.source.file,
					existing.source.line
				),
				move.fromModule,
				member.source.line
			)
			continue
		elseif existing ~= nil then
			local into: any, from: any = existing, member
			if eSym == nil and mSym ~= nil then
				retarget(member, move.fromModule, cname)
				local idx = table.find(target.members, existing)
				if idx ~= nil then
					target.members[idx] = member
				end
				into, from = member, existing
			end
			into.doc = from.doc or into.doc
			members.overlayBadges(into.tags, from.tags)
			local im = ctx.propMeta[into]
			if from.type ~= nil and (into.type == nil or (im ~= nil and im.inferred)) then
				into.type = from.type
				if im ~= nil then
					im.inferred = nil
				end
			end
			into.readonly = into.readonly or from.readonly
			if from.visibility == "private" then
				into.visibility = "private"
			end
			if from.signature ~= nil and into.signature ~= nil then
				local sig = into.signature
				local meta = ctx.sigMeta[sig] or { generics = {} }
				ctx.sigMeta[sig] = meta
				members.mergeParamTags(
					sig.params,
					from.signature.params,
					ctx.valueSym[into] ~= nil,
					sig.callee,
					from.source.file,
					from.source.line,
					ctx.diag,
					false
				)
				if
					members.mergeReturnTags(
						sig.returns,
						from.signature.returns,
						meta.annotationTail ~= nil,
						sig.callee,
						from.source.file,
						from.source.line,
						ctx.diag,
						false
					)
				then
					meta.tagReturns = true
				end
				sig.segs = members.signatureSegs(ctx, sig)
			end
			if from.errors ~= nil and into.errors ~= nil and #into.errors == 0 then
				table.move(from.errors, 1, #from.errors, 1, into.errors)
			end
		else
			retarget(member, move.fromModule, cname)
			table.insert(target.members, member)
		end
	end
end

--- Deduplicates types (by ID globally & by name per page, INV-13) and members in place.
local function dedupeAll(ctx: Ctx)
	local winnersById: { [string]: TypeDeclEntry } = {}
	local losers: { { decl: TypeDeclEntry, winner: TypeDeclEntry } } = {}
	for _, entry in ctx.modules do
		local byPageName: { [string]: TypeDeclEntry } = {}
		for _, decl in entry.types do
			local held = winnersById[decl.id] or byPageName[decl.name]
			if held == nil then
				winnersById[decl.id], byPageName[decl.name] = decl, decl
			elseif
				(decl.exported and not held.exported)
				or (decl.exported == held.exported and decl.source.file == entry.id and held.source.file ~= entry.id)
			then
				winnersById[decl.id], byPageName[decl.name] = decl, decl
				table.insert(losers, { decl = held, winner = decl })
			else
				table.insert(losers, { decl = decl, winner = held })
			end
		end
	end
	if #losers > 0 then
		local dropped: { [TypeDeclEntry]: boolean } = {}
		for _, pair in losers do
			dropped[pair.decl] = true
			ctx.diag:warn(
				"duplicate-type",
				string.format(
					"%s is declared more than once; documenting the %s declaration",
					pair.decl.name,
					if pair.winner.exported then "exported" else "first"
				),
				pair.decl.source.file,
				pair.decl.source.line
			)
		end
		for _, entry in ctx.modules do
			local kept: { TypeDeclEntry } = {}
			for _, d in entry.types do
				if not dropped[d] then
					table.insert(kept, d)
				end
			end
			entry.types = kept
		end
	end

	local heldM: { [string]: any } = {}
	local function sweep(container: any)
		local list, w = container.members, 0
		for i = 1, #list do
			local m = list[i]
			if heldM[m.id] == nil then
				heldM[m.id], w = m, w + 1
				list[w] = m
			else
				ctx.diag:warn(
					"duplicate-member",
					string.format(
						"%s is documented more than once (first at %s:%d); this one is dropped",
						m.id,
						heldM[m.id].source.file,
						heldM[m.id].source.line
					),
					m.source.file,
					m.source.line
				)
			end
		end
		for i = #list, w + 1, -1 do
			list[i] = nil
		end
	end
	for _, entry in ctx.modules do
		sweep(entry)
		for _, cls in entry.classes do
			sweep(cls)
		end
	end
end

local function ensureMod(g: Graph, modId: string): any?
	return g.byId[modId] or (if g.ensureLoaded ~= nil then g.ensureLoaded(modId) else nil)
end

--- Unified path resolver across live CST modules and FileIR-cached modules.
local function resolvePath(g: Graph, moduleId: string, path: { string }?, from: any?): any?
	local modId, rest, at = moduleId, (path or {}) :: { string }, 1
	local value: any, field: any, indexed = from, nil, from ~= nil
	local function sliceRest(): { string }
		return if at == 1 then rest else table.move(rest, at, #rest, 1, {} :: { string })
	end
	for _ = 1, MAX_STEPS do
		local mod = ensureMod(g, modId)
		if mod == nil then
			return nil
		end
		local isIR = from == nil and mod.ir ~= nil and mod.ir.cachedModel ~= nil
		if isIR then
			value = value or mod.ir.cachedModel.exportRoot
		elseif mod.surface ~= nil then
			value = value or mod.surface.result
		else
			return nil
		end
		if value == nil then
			return nil
		end
		local node = if isIR then value else surfaceMod.unguard(value)
		if node.kind == "require" or node.kind == "import" then
			local isImp = node.kind == "import"
			local refKey = if isIR then node.reqId elseif isImp then node.base else node
			if refKey == nil then
				return nil
			end
			local extMap = if isIR then mod.reqIdExternals else mod.externalRequires
			local tgtMap = if isIR then mod.reqIdTargets else mod.requireTargets
			if extMap ~= nil and extMap[refKey] ~= nil and (isImp or at <= #rest) then
				return {
					moduleId = modId,
					opaque = true,
					base = if isIR or not isImp then node else node.base,
					rest = sliceRest(),
				}
			end
			modId = if tgtMap ~= nil then tgtMap[refKey] else nil
			if modId == nil then
				return nil
			end
			if isImp then
				local spliced = table.clone(node.path or {})
				if at <= #rest then
					table.move(rest, at, #rest, #spliced + 1, spliced)
				end
				rest, at = spliced, 1
			end
			value, field, indexed = nil, nil, false
			continue
		end
		if at > #rest then
			local irSym = if isIR
					and indexed
					and node.symId ~= nil
					and mod.irSymOfId ~= nil
				then mod.irSymOfId(node.symId)
				else nil
			return {
				moduleId = modId,
				mod = mod,
				value = if indexed then value else nil,
				field = field,
				irSym = irSym,
				isIR = isIR,
			}
		end
		if node.kind ~= "table" then
			return if node.kind == "opaque"
				then { moduleId = modId, opaque = true, base = node, rest = sliceRest() }
				else nil
		end
		if isIR then
			local nxt = node.fields and node.fields[rest[at]]
			if nxt == nil then
				return nil
			end
			value, indexed, at = nxt, true, at + 1
		else
			local f = surfaceMod.fieldOf(node, rest[at])
			if f == nil then
				return nil
			end
			field, value, indexed, at = f, f.value, true, at + 1
		end
	end
	return nil
end

local function stampScopeList(list: { any }?, scope: string)
	for _, seg in list or {} do
		segs.setScope(seg, scope)
	end
end

local function stampMemberScope(member: any, scope: string)
	if member.kind == "prop" then
		stampScopeList(member.type, scope)
	else
		stampScopeList(member.signature.segs, scope)
		for _, p in member.signature.params do
			stampScopeList(p.type, scope)
		end
		for _, r in member.signature.returns do
			stampScopeList(r.type, scope)
		end
	end
end

local function findPackedMember(cm: any, symId: number): any?
	for _, rm in cm.entry.members or {} do
		if rm.symId == symId then
			return rm
		end
	end
	for _, rcls in cm.entry.classes or {} do
		for _, rm in rcls.members or {} do
			if rm.symId == symId then
				return rm
			end
		end
	end
	return nil
end

local function resolveReexports(ctx: Ctx, g: Graph)
	local bySym: { [any]: any } = {}
	for _, entry in ctx.modules do
		members.eachMember(entry, function(m)
			local k = ctx.valueSym[m]
			if k ~= nil and bySym[k] == nil then
				bySym[k] = m
			end
		end)
	end

	for _, entry in ctx.modules do
		local kept: { ReexportEntry } = {}
		for _, reexport in entry.reexports do
			local meta = ctx.reexportMeta[reexport] or ({} :: members.ReexportMeta)
			if meta.external then
				table.insert(kept, reexport)
				continue
			end
			local landed = resolvePath(g, reexport.targetModule, meta.path)
			if landed ~= nil and landed.opaque then
				if meta.prop ~= nil and meta.sink ~= nil then
					if meta.prop.type == nil and landed.base ~= nil and #landed.rest == 1 then
						meta.prop.type = inferMod.fromServiceMember(landed.base.service, landed.rest[1])
					end
					table.insert(meta.sink, meta.prop)
				end
				continue
			elseif landed ~= nil then
				reexport.targetModule = landed.moduleId
				if landed.value == nil then
					reexport.targetMember = nil
					table.insert(kept, reexport)
					continue
				end
				local key = if landed.isIR then landed.irSym else members.symKey(landed.value)
				local target = if key ~= nil then (ctx.containerOfSym[key] or bySym[key]) else nil
				if target ~= nil then
					reexport.targetId = target.id
					table.insert(kept, reexport)
					continue
				end
				-- Bare re-export into excluded/non-surfaced module: materialize directly (live or IR)!
				if landed.mod ~= nil and (landed.mod.excluded or not landed.mod.surfaced) and meta.sink ~= nil then
					local cName, m: any = meta.containerName or entry.name, nil
					if landed.field ~= nil then
						local f = table.clone(landed.field)
						f.name = reexport.name
						local doc = members.parseBlock(ctx, landed.moduleId, members.docBlockOf(landed.field))
						m = if f.value.kind == "function"
							then members.buildFn(ctx, landed.mod, cName, f, doc, nil)
							else members.buildProp(ctx, landed.mod, cName, f, doc, nil)
					elseif
						landed.isIR
						and landed.value.symId ~= nil
						and landed.mod.ir ~= nil
						and landed.mod.ir.cachedModel ~= nil
					then
						local packed = findPackedMember(landed.mod.ir.cachedModel, landed.value.symId)
						if packed ~= nil then
							m = cachePass.unpackMember(ctx, landed.mod, packed, landed.mod.irSymOfId or function()
								return nil
							end)
							m.name = reexport.name
						end
					end
					if m ~= nil then
						m.doc = reexport.doc or m.doc
						m.tags.realm = m.tags.realm or reexport.realm
						retarget(m, entry.id, cName)
						stampMemberScope(m, landed.moduleId)
						table.insert(meta.sink, m)
						continue
					end
				end
			end
			table.insert(kept, reexport)
			local named = if reexport.targetMember ~= nil
				then reexport.targetModule .. "." .. reexport.targetMember
				else reexport.targetModule
			ctx.diag:info(
				"unresolved-reexport",
				string.format("%s re-exports %s, which is not documented there", reexport.name, named),
				entry.id,
				meta.line
			)
		end
		entry.reexports = kept
	end
end

local function passthroughTarget(mod: any): string?
	if mod == nil then
		return nil
	elseif mod.ir ~= nil and mod.ir.passthroughReqId ~= nil and mod.reqIdTargets ~= nil then
		return mod.reqIdTargets[mod.ir.passthroughReqId]
	end
	local res = mod.surface and mod.surface.result
	return if res ~= nil and res.kind == "require" then mod.requireTargets[res] else nil
end

local function followPassthrough(g: Graph, startModId: string): string
	local cur, seen = startModId, { [startModId] = true } :: { [string]: boolean }
	for _ = 1, MAX_STEPS do
		local nxt = passthroughTarget(ensureMod(g, cur))
		if nxt == nil or seen[nxt] then
			break
		end
		seen[nxt], cur = true, nxt
	end
	return cur
end

local function typeIdIn(ctx: Ctx, g: Graph, mod: any, localName: string, typeName: string): string?
	local targetMod, seen: { [string]: boolean }? = mod.localModules[localName], nil
	while targetMod ~= nil do
		local found = ctx.typesByModule[targetMod] and ctx.typesByModule[targetMod][typeName]
		if found ~= nil then
			return found
		end
		local nextMod = passthroughTarget(ensureMod(g, targetMod))
		if nextMod == nil or (seen ~= nil and seen[nextMod]) then
			break
		end
		seen = seen or { [targetMod] = true }
		(seen :: { [string]: boolean })[nextMod] = true
		targetMod = nextMod
	end
	return nil
end

local function resolveTypeForward(ctx: Ctx, g: Graph, scope: string, name: string): string?
	local curScope, curName, seen = scope, name, {} :: { [string]: boolean }
	for _ = 1, 32 do
		local key = curScope .. ":" .. curName
		if seen[key] then
			return nil
		end
		seen[key] = true
		local fwd = ctx.typeForwards[curScope] and ctx.typeForwards[curScope][curName]
		if fwd == nil then
			return nil
		elseif fwd.prefix ~= nil then
			local mod = ensureMod(g, curScope)
			if mod == nil then
				return nil
			end
			local id = typeIdIn(ctx, g, mod, fwd.prefix, fwd.name)
			if id ~= nil then
				return id
			end
			local nextMod = mod.localModules[fwd.prefix]
			if nextMod == nil then
				return nil
			end
			curScope, curName = followPassthrough(g, nextMod), fwd.name
		else
			local own = ctx.typesByModule[curScope]
			if own ~= nil and own[fwd.name] ~= nil then
				return own[fwd.name]
			end
			curName = fwd.name
		end
	end
	return nil
end

local function resolveList(
	ctx: Ctx,
	g: Graph,
	requiredByMod: { [string]: { [string]: boolean } },
	modId: string,
	list: { any }?,
	landed: any?
)
	for _, seg in list or {} do
		local m = segs.meta(seg)
		if m == nil then
			continue
		end
		local scope = m.scope or modId
		local mod = ensureMod(g, scope)
		if m.prefix ~= nil then
			seg.id = if mod ~= nil then typeIdIn(ctx, g, mod, m.prefix, m.name) else nil
			if seg.id == nil and mod ~= nil and mod.localModules[m.prefix] ~= nil then
				seg.id = resolveTypeForward(ctx, g, followPassthrough(g, mod.localModules[m.prefix]), m.name)
			end
			local ext = if mod ~= nil and seg.id == nil then mod.localExternals[m.prefix] else nil
			if ext ~= nil and ctx.externals[seg.text] == nil then
				ctx.externals[seg.text] = { url = ext.url, alias = ext.alias, path = ext.path, name = m.name }
			end
			continue
		end
		seg.id = resolveTypeForward(ctx, g, scope, m.name)
			or (ctx.typesByModule[scope] and ctx.typesByModule[scope][m.name])
			or ctx.ambientTypes[m.name]
		if seg.id ~= nil or not m.tag then
			continue
		end
		seg.id = if mod ~= nil then typeIdIn(ctx, g, mod, m.name, m.name) else nil
		if seg.id == nil and landed ~= nil and landed.name == m.name then
			seg.id = landed.id
		elseif seg.id == nil and ctx.containersByName[m.name] ~= nil then
			local c = ctx.containersByName[m.name]
			local cMod = c.source and c.source.file
			if cMod == scope or (cMod ~= nil and requiredByMod[scope] ~= nil and requiredByMod[scope][cMod]) then
				seg.id = c.id
			end
		end
	end
end

--- Shared generic substitution for both live CST and FileIR call-return inference.
local function applyGenericSubst(
	list: { segs.Seg },
	gSet: { [string]: boolean },
	subst: { [string]: { segs.Seg } }
): { segs.Seg }?
	local out: { segs.Seg } = {}
	for _, seg in list do
		local m = segs.meta(seg)
		if m ~= nil and m.prefix == nil and gSet[m.name] then
			if subst[m.name] == nil then
				return nil
			end
			for _, rs in segs.clone(subst[m.name]) do
				table.insert(out, rs)
			end
		else
			table.insert(out, seg)
		end
	end
	return segs.canonical(out)
end

local function inferCallTypes(ctx: Ctx, g: Graph)
	for _, entry in ctx.modules do
		members.eachMember(entry, function(member)
			local meta = ctx.propMeta[member]
			if meta == nil or meta.inferCall == nil or member.type ~= nil then
				return
			end
			local value = meta.inferCall
			meta.inferCall = nil
			local list: { segs.Seg }?, targetModId: string?, guarded = nil, nil, false

			if value.reqId ~= nil then
				guarded = value.guarded == true
				local callerMod = ensureMod(g, member.source.file)
				local tModId = callerMod and callerMod.reqIdTargets and callerMod.reqIdTargets[value.reqId]
				local landed = if tModId ~= nil then resolvePath(g, tModId, value.path) else nil
				local fnNode = landed and landed.value
				if fnNode ~= nil and fnNode.kind == "function" and fnNode.returnType ~= nil then
					list, targetModId = irMod.unpack(fnNode.returnType), landed.moduleId
					if list ~= nil and fnNode.genericNames ~= nil and #fnNode.genericNames > 0 then
						local gSet, subst = {} :: { [string]: boolean }, {} :: { [string]: { segs.Seg } }
						for _, gn in fnNode.genericNames do
							gSet[gn] = true
						end
						for idxStr, gn in fnNode.paramGenerics or {} do
							local rawArg = value.argTypes and value.argTypes[idxStr]
							if rawArg ~= nil and subst[gn] == nil then
								local dec = irMod.unpack(rawArg)
								if dec ~= nil then
									stampScopeList(dec, member.source.file)
									subst[gn] = dec
								end
							end
						end
						list = applyGenericSubst(list, gSet, subst)
					end
				end
			else
				local call: any
				call, guarded = surfaceMod.unguard(value)
				local found = resolvePath(g, member.source.file, nil, call.calleeValue)
				local callee = found and found.value
				local calleeMod = if found ~= nil then ensureMod(g, found.moduleId) else nil
				if callee ~= nil and callee.kind == "function" and calleeMod ~= nil then
					local fnNode = callee.fnNode
					local retNode = members.returnNodes(fnNode)[1]
					local raw = if retNode ~= nil then segs.inline(calleeMod.parsed, retNode, nil) else nil
					if raw ~= nil and (fnNode.generics ~= nil or fnNode.genericPacks ~= nil) then
						local _, gSet = segs.generics(calleeMod.parsed, fnNode.generics, fnNode.genericPacks)
						local hasPack = false
						if fnNode.genericPacks ~= nil then
							parseMod.walkNodes(retNode, function(n)
								if
									(n.tag == "generic" or n.tag == "genericpack")
									and n.name ~= nil
									and gSet[n.name.text]
								then
									hasPack = true
								end
								return true
							end)
						end
						if not hasPack then
							local callerMod, subst = ensureMod(g, member.source.file), {} :: { [string]: { segs.Seg } }
							for i, pair in fnNode.parameters or {} do
								local argExpr = call.callArgs and call.callArgs[i]
								local ann = pair.node
									and pair.node.annotation
									and parseMod.unwrapGroup(pair.node.annotation)
								if
									argExpr ~= nil
									and ann ~= nil
									and ann.tag == "reference"
									and ann.prefix == nil
									and ann.name ~= nil
									and gSet[ann.name.text]
									and subst[ann.name.text] == nil
								then
									local u = parseMod.unwrapExpr(argExpr)
									if
										u ~= nil
										and u.tag == "cast"
										and u.annotation ~= nil
										and callerMod ~= nil
										and callerMod.parsed ~= nil
									then
										local aSegs = segs.inline(callerMod.parsed, u.annotation, nil)
										if aSegs ~= nil then
											stampScopeList(aSegs, callerMod.id)
											subst[ann.name.text] = aSegs
										end
									elseif
										u ~= nil and (u.tag == "string" or u.tag == "number" or u.tag == "boolean")
									then
										subst[ann.name.text] = { u.tag }
									end
								end
							end
							raw = applyGenericSubst(raw, gSet, subst)
						else
							raw = nil
						end
					end
					list, targetModId = raw, found.moduleId
				end
			end

			if list ~= nil and targetModId ~= nil then
				stampScopeList(list, targetModId)
				member.type = if guarded then inferMod.optional(list) else list
				if guarded and meta.mountRealm and inferMod.isBoolean(list) then
					member.tags.realm = nil
				end
			end
		end)
	end
end

local function isIdentityRespelling(line: { segs.Seg }, dg: { segs.Generic }, tg: { segs.Generic }): boolean
	if #line == 1 then
		return #dg == 0 and #tg == 0
	elseif type(line[2]) ~= "string" or #dg == 0 or #dg ~= #tg then
		return false
	end
	local expected: { string } = {}
	for i, g in dg do
		if g.name ~= tg[i].name or g.isPack ~= tg[i].isPack then
			return false
		end
		table.insert(expected, g.name .. (if g.isPack then "..." else ""))
	end
	return ((line[2] :: string):gsub("%s+", "")) == "<" .. table.concat(expected, ",") .. ">"
end

local function expandRespelledTypes(ctx: Ctx, g: Graph)
	local expandedHere: { [string]: boolean } = {}
	local function step(decl: TypeDeclEntry, seen: { [string]: boolean }): boolean
		local line = if decl.definition ~= nil and #decl.definition == 1 then decl.definition[1] else nil
		local m = line and segs.meta(line[1])
		if
			line == nil
			or m == nil
			or m.prefix == nil
			or (#line > 2)
			or (#line == 2 and (type(line[2]) ~= "string" or not util.hasBalancedTypeArgs(line[2] :: string)))
		then
			return false
		end
		local writer = ensureMod(g, m.scope or decl.source.file)
		local rawTargetId = writer and writer.localModules[m.prefix]
		if rawTargetId == nil then
			return false
		end
		-- Follow `aliasOf` passthrough chains (INV-14).
		local targetId = followPassthrough(g, rawTargetId)
		local targetMod = ensureMod(g, targetId)
		if targetMod == nil or (targetMod.surfaced and not targetMod.excluded) then
			return false
		end
		local tKey = targetId .. ":" .. m.name
		local tMap = ctx.typesByModule[targetId] or {}
		ctx.typesByModule[targetId] = tMap
		if seen[tKey] or (tMap[m.name] ~= nil and not expandedHere[tKey]) then
			return false
		end

		local generics: { segs.Generic }, tKind: string, definition: { { segs.Seg } }?, targetFields: { TypeFieldEntry }?, lineFacts: segs.LineFacts, doc: string?, badges: members.Badges?, isTypeof: boolean
		if targetMod.ir ~= nil and targetMod.ir.cachedModel ~= nil then
			local ty = members.byName(targetMod.ir.cachedModel.allTypes or {}, m.name)
			if ty == nil or ty.kind == "typefunction" then
				return false
			end
			generics = irMod.unpack(ty.generics) or {}
			if not isIdentityRespelling(line, decl.generics, generics) then
				return false
			end
			tKind, definition, targetFields, lineFacts, doc, badges, isTypeof =
				ty.kind,
				irMod.unpack(ty.definition),
				irMod.unpack(ty.fields),
				ty.lineFacts or {},
				ty.doc,
				irMod.unpack(ty.tags),
				ty.isTypeofAlias == true
		elseif targetMod.surface ~= nil and targetMod.parsed ~= nil then
			local ty = members.byName(targetMod.surface.types, m.name)
			if ty == nil or ty.kind == "typefunction" or ty.stat == nil or ty.stat.type == nil then
				return false
			end
			local gNames: { [string]: boolean }
			generics, gNames = segs.generics(targetMod.parsed, ty.stat.generics, ty.stat.genericPacks)
			if not isIdentityRespelling(line, decl.generics, generics) then
				return false
			end
			local tyDoc = if ty.doc ~= nil then members.parseBlock(ctx, targetMod.id, ty.doc) else members.EMPTY_DOC
			local claimIndex = targetMod.claimIndex or comments.claimIndex(targetMod.blocks or {})
			if ty.stat.type.location ~= nil then
				for l = ty.stat.type.location.beginLine, ty.stat.type.location.endLine do
					if claimIndex[l] ~= nil then
						claimIndex[l].claimed = false
					end
				end
			end
			tKind, definition, targetFields, lineFacts = members.extractTypeBody(
				targetMod.parsed,
				ty,
				tyDoc,
				claimIndex,
				targetMod.trailingIndex or comments.trailingIndex(targetMod.parsed),
				gNames
			)
			doc, badges, isTypeof =
				if ty.doc ~= nil then members.placingDoc(tyDoc) else nil,
				if ty.doc ~= nil then members.buildBadges(tyDoc) else nil,
				ty.stat.type.tag == "typeof"
		else
			return false
		end

		for i, dg in decl.generics do
			if dg.default == nil and generics[i] ~= nil and generics[i].default ~= nil then
				stampScopeList(generics[i].default, targetMod.id)
				dg.default = generics[i].default
			end
		end
		seen[tKey] = true
		if tMap[m.name] == nil then
			tMap[m.name], expandedHere[tKey] = decl.id, true
		end
		if decl.kind ~= "interface" and tKind == "interface" then
			decl.kind = "interface"
		end
		for _, defLine in definition or {} do
			stampScopeList(defLine, targetMod.id)
		end
		decl.definition = definition
		for _, f in targetFields or {} do
			stampScopeList(f.type, targetMod.id)
		end
		if decl.fields ~= nil then
			local out: { TypeFieldEntry } = targetFields or {}
			for _, wf in decl.fields do
				local ex, at = members.byName(out, wf.name), lineFacts[wf.name]
				if ex ~= nil then
					ex.doc, ex.type = wf.doc or ex.doc, wf.type or ex.type
				else
					table.insert(out, {
						name = wf.name,
						type = wf.type,
						doc = wf.doc,
						line = wf.line or (at and at.line),
						docInDisplay = wf.docInDisplay or (if at ~= nil and at.docInDisplay then true else nil),
					})
				end
			end
			decl.fields = if #out > 0 then out else nil
		else
			decl.fields = targetFields
		end
		if isTypeof and decl.kind == "interface" and decl.fields ~= nil and #decl.fields > 0 then
			decl.definition = nil
		end
		decl.doc = decl.doc or doc
		if badges ~= nil then
			members.overlayBadges(decl.tags, badges)
		end
		return true
	end

	for _, entry in ctx.modules do
		for _, decl in entry.types do
			local seen: { [string]: boolean } = {}
			for _ = 1, MAX_STEPS do
				if not step(decl, seen) then
					break
				end
			end
		end
	end
end

local function propagateCrossBadges(ctx: Ctx, g: Graph)
	local crossMap = ctx.crossCalls
	if crossMap == nil or next(crossMap) == nil then
		return
	end
	local function resolveCallable(modId: string, reqId: number, path: { string }): (any?, string?)
		local mod = ensureMod(g, modId)
		local tModId = mod and mod.reqIdTargets and mod.reqIdTargets[reqId]
		local landed = if tModId ~= nil then resolvePath(g, tModId, path) else nil
		if landed == nil then
			return nil, nil
		end
		local node = landed.value
		if node == nil then
			local tmod = ensureMod(g, landed.moduleId)
			node = tmod and tmod.ir and tmod.ir.cachedModel and tmod.ir.cachedModel.exportRoot
		end
		if node ~= nil and node.kind == "table" and node.callFn ~= nil then
			return node.callFn, landed.moduleId
		end
		return if node ~= nil and node.kind == "function" then node else nil, landed.moduleId
	end
	local function walkEdges(
		modId: string,
		edges: { any },
		seen: { [any]: boolean },
		realms: { [string]: boolean }?
	): boolean
		for _, e in edges do
			local target, tModId = resolveCallable(modId, e.reqId, e.path)
			if target ~= nil and not seen[target] then
				seen[target] = true
				if realms == nil then
					if
						target.yields
						or (
							target.crossCalls ~= nil
							and tModId ~= nil
							and walkEdges(tModId, target.crossCalls.yields or {}, seen, nil)
						)
					then
						return true
					end
				else
					for _, r in target.realm or {} do
						realms[r] = true
					end
					if target.crossCalls ~= nil and tModId ~= nil then
						walkEdges(tModId, target.crossCalls.realms or {}, seen, realms)
					end
				end
			end
		end
		return false
	end
	for _, entry in ctx.modules do
		members.eachMember(entry, function(m)
			local cc = crossMap[m]
			if cc == nil or m.kind == "prop" then
				return
			end
			if
				m.tags.yields ~= true
				and cc.yields ~= nil
				and #cc.yields > 0
				and walkEdges(m.source.file, cc.yields, {}, nil)
			then
				m.tags.yields = true
			end
			if m.tags.realm == nil and cc.realms ~= nil and #cc.realms > 0 then
				local found: { [string]: boolean } = {}
				walkEdges(m.source.file, cc.realms, {}, found)
				if found.server and found.client then
					found.server, found.client = nil, nil
				end
				m.tags.realm = tagsMod.realmList(found)
			end
		end)
	end
end

local function resolveRefsAndConstructors(ctx: Ctx, g: Graph)
	local classOfRefId, entryById, requiredByMod =
		table.clone(ctx.classByTypeId), {} :: { [string]: ModuleEntry }, {} :: { [string]: { [string]: boolean } }
	for _, entry in ctx.modules do
		entryById[entry.id] = entry
		for _, cls in entry.classes do
			classOfRefId[cls.id] = cls
		end
	end
	for modId, mod in g.byId do
		local set: { [string]: boolean } = {}
		for _, id in mod.requireTargets do
			set[id] = true
		end
		for _, id in mod.reqIdTargets or {} do
			set[id] = true
		end
		requiredByMod[modId] = set
	end

	local function resolveMember(member: any, landed: any)
		local modId = member.source.file
		if member.kind == "prop" then
			resolveList(ctx, g, requiredByMod, modId, member.type, landed)
			return
		end
		local reqTargetId = ctx.returnedRequire[member]
		if reqTargetId ~= nil then
			ctx.returnedRequire[member] = nil
			local reqEntry = entryById[reqTargetId]
			if reqEntry ~= nil then
				local seen: { [string]: boolean } = { [reqEntry.id] = true }
				while
					reqEntry ~= nil
					and reqEntry.aliasOf ~= nil
					and entryById[reqEntry.aliasOf] ~= nil
					and not seen[entryById[reqEntry.aliasOf].id]
				do
					reqEntry = entryById[reqEntry.aliasOf]
					seen[reqEntry.id] = true
				end
			end
			if reqEntry ~= nil and #member.signature.returns <= 1 then
				local ret = member.signature.returns[1]
				local retText = if ret ~= nil and ret.type ~= nil then segs.text(ret.type) else ""
				if retText == "" or retText:find("^typeof%(require%(") ~= nil then
					local refSeg: segs.Seg = if reqEntry.aliasOf ~= nil
						then { text = reqEntry.aliasOf }
						else { text = reqEntry.name, id = reqEntry.id }
					if ret ~= nil then
						ret.type = { refSeg }
					else
						member.signature.returns[1] = { type = { refSeg } }
					end
					if ctx.sigMeta[member.signature] ~= nil then
						ctx.sigMeta[member.signature].tagReturns = true
					end
					member.signature.segs = members.signatureSegs(ctx, member.signature)
				end
			end
		end
		resolveList(ctx, g, requiredByMod, modId, member.signature.segs, landed)
		for _, p in member.signature.params do
			resolveList(ctx, g, requiredByMod, modId, p.type, landed)
		end
		for _, r in member.signature.returns do
			resolveList(ctx, g, requiredByMod, modId, r.type, landed)
		end
		local sym, class: any = ctx.constructsSym[member], nil
		if sym ~= nil then
			class, ctx.constructsSym[member] = ctx.containerOfSym[members.symKey(sym)], nil
		end
		if class == nil and member.kind == "function" and member.signature.returns[1] ~= nil then
			local list = member.signature.returns[1].type
			local head = list and list[1]
			if type(head) == "table" and head.id ~= nil then
				local rest = segs.text(list, 2)
				if rest == "" or util.hasBalancedTypeArgs(rest) then
					class = classOfRefId[head.id]
				end
			end
		end
		if
			not member.overload
			and class ~= nil
			and class.constructors ~= nil
			and table.find(class.constructors, member.id) == nil
		then
			table.insert(class.constructors, member.id)
		end
	end

	for _, entry in ctx.modules do
		members.eachMember(entry, resolveMember)
		for _, decl in entry.types do
			local modId = decl.source.file
			for _, gp in decl.generics do
				resolveList(ctx, g, requiredByMod, modId, gp.default)
			end
			resolveList(ctx, g, requiredByMod, modId, decl.params)
			for _, defLine in decl.definition or {} do
				resolveList(ctx, g, requiredByMod, modId, defLine)
			end
			for _, f in decl.fields or {} do
				resolveList(ctx, g, requiredByMod, modId, f.type)
			end
		end
	end
end

local function promoteReachableTypes(ctx: Ctx)
	local byId: { [string]: any } = {}
	for _, entry in ctx.modules do
		for _, decl in entry.types do
			byId[decl.id] = decl
		end
	end
	local seen: { [string]: boolean }, queue: { any } = {}, {}
	local function visitId(id: string?)
		if id == nil or seen[id] then
			return
		end
		local d = byId[id]
		if d == nil or ctx.privateTypes[d] then
			return
		end
		seen[id] = true
		if d.visibility == "private" then
			d.visibility = "public"
		end
		table.insert(queue, d)
	end
	local function visitList(list: { any }?)
		for _, seg in list or {} do
			if type(seg) == "table" and seg.id ~= nil then
				visitId(seg.id)
			end
		end
	end
	for _, entry in ctx.modules do
		for _, decl in entry.types do
			if decl.visibility ~= "private" then
				visitId(decl.id)
			end
		end
		members.eachMember(entry, function(m)
			if m.visibility == "private" then
				return
			end
			if m.kind == "prop" then
				visitList(m.type)
			else
				visitList(m.signature.segs)
				for _, p in m.signature.params do
					visitList(p.type)
				end
				for _, r in m.signature.returns do
					visitList(r.type)
				end
			end
		end)
	end
	local head = 1
	while head <= #queue do
		local d = queue[head]
		head += 1
		for _, gp in d.generics do
			visitList(gp.default)
		end
		visitList(d.params)
		for _, defLine in d.definition or {} do
			visitList(defLine)
		end
		for _, f in d.fields or {} do
			visitList(f.type)
		end
	end
end

local function reportDiagnostics(ctx: Ctx, g: Graph, reportUndoc: boolean)
	local emitted: { [string]: boolean } = {}
	for _, entry in ctx.modules do
		for _, d in entry.types do
			emitted[d.id] = true
		end
	end
	for _, mod in g.modules do
		local types = ctx.typesByModule[mod.id]
		if mod.surfaced or mod.excluded or mod.outsideEntries or types == nil then
			continue
		end
		local rawTypes: { any }? = if mod.surface ~= nil
			then mod.surface.types
			elseif mod.ir ~= nil and mod.ir.cachedModel ~= nil then mod.ir.cachedModel.allTypes
			else nil
		local names: { string }, line: number? = {}, nil
		for _, ty in rawTypes or {} do
			if ty.exported and not (types[ty.name] ~= nil and emitted[types[ty.name]]) then
				table.insert(names, ty.name)
				line = line or ty.line or (ty.stat and ty.stat.location and ty.stat.location.beginLine)
			end
		end
		if #names > 0 then
			local shown = table.concat(names, ", ", 1, math.min(#names, 3)) .. (if #names > 3 then ", ..." else "")
			ctx.diag:info(
				"unreached-types",
				string.format(
					"exports %d type%s the public surface never reaches (%s); list the module in [source] entries or re-export them",
					#names,
					if #names == 1 then "" else "s",
					shown
				),
				mod.id,
				line
			)
		end
	end
	if not reportUndoc then
		return
	end
	local function report(what: string, label: string, item: any)
		if item.doc == nil and item.visibility ~= "private" then
			ctx.diag:warn(
				"undocumented",
				string.format("%s %s has no doc comment", what, label),
				item.source.file,
				item.source.line
			)
		end
	end
	for _, entry in ctx.modules do
		for _, cls in entry.classes do
			report("class", cls.name, cls)
		end
		members.eachMember(entry, function(m, owner)
			if not m.overload then
				report(
					if m.kind == "prop" then "property" else m.kind,
					if m.kind == "prop" then members.callee(owner.name, ".", m.name) else m.signature.callee,
					m
				)
			end
		end)
		for _, decl in entry.types do
			if decl.exported then
				report("type", decl.name, decl)
			end
		end
	end
end

function finalize.run(ctx: Ctx, g: Graph, opts: { reportUndocumented: boolean? }?)
	moveTypesAndMembers(ctx)
	dedupeAll(ctx)
	resolveReexports(ctx, g)
	propagateCrossBadges(ctx, g)
	inferCallTypes(ctx, g)
	expandRespelledTypes(ctx, g)
	resolveRefsAndConstructors(ctx, g)
	promoteReachableTypes(ctx)
	reportDiagnostics(ctx, g, opts ~= nil and opts.reportUndocumented == true)
end

return finalize
