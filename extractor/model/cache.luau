--!strict
--- Per-file `FileIR` model builder & hydrator (Layers B & C).
--- Uses `ir.pack`/`ir.unpack` so all `DocModel` structs serialize cleanly without
--- per-field boilerplate and warm/parallel runs skip CST parsing entirely.

local comments = require("../core/comments")
local detectMod = require("../core/detect")
local irMod = require("../core/ir")
local parseMod = require("../core/parse")
local segs = require("../core/segs")
local surfaceMod = require("../core/surface")
local tagsMod = require("../core/tags")
local util = require("../core/util")
local buildPass = require("./build")
local members = require("./members")

local cache = {}
local REQ_PREFIX = "__LUAUDOCS_REQ:"

local function parseReqRef(s: any): number?
	return if type(s) == "string" and s:sub(1, #REQ_PREFIX) == REQ_PREFIX then tonumber(s:sub(#REQ_PREFIX + 1)) else nil
end

local function packMember(
	ctx: members.Ctx,
	m: any,
	symIdOf: (any) -> number?,
	tmpMod: any?,
	fnNodeOf: { [any]: any }?,
	ownerOf: { [any]: any }?,
	reqIdOf: { [any]: number }?,
	inferCallIR: any?
): any
	local out: any = { m = irMod.pack(m), symId = symIdOf(ctx.valueSym[m]) }
	if m.kind == "prop" then
		local pm = ctx.propMeta[m]
		if pm ~= nil then
			out.inferred, out.mountRealm = pm.inferred, pm.mountRealm
		end
		out.inferCallIR = inferCallIR
	else
		local sm = ctx.sigMeta[m.signature]
		if sm ~= nil then
			out.sigMeta = irMod.pack(sm)
		end
		out.constructsSymId = symIdOf(members.symKey(ctx.constructsSym[m]))
		out.returnedReqId = parseReqRef(ctx.returnedRequire[m])
		if tmpMod ~= nil and fnNodeOf ~= nil and reqIdOf ~= nil and fnNodeOf[m] ~= nil then
			out.crossCalls = detectMod.crossCalls(tmpMod, fnNodeOf[m], ownerOf and ownerOf[m], reqIdOf)
		end
	end
	return out
end

function cache.unpackMember(ctx: members.Ctx, mod: any, raw: any, symOfId: (number?) -> any?): any
	local m: any = irMod.unpack(raw.m)
	if raw.symId ~= nil then
		ctx.valueSym[m] = symOfId(raw.symId)
	end
	if m.kind == "prop" then
		if raw.inferred or raw.mountRealm or raw.inferCallIR ~= nil then
			ctx.propMeta[m] = { inferred = raw.inferred, mountRealm = raw.mountRealm, inferCall = raw.inferCallIR }
		end
	else
		if raw.sigMeta ~= nil then
			ctx.sigMeta[m.signature] = irMod.unpack(raw.sigMeta)
		end
		if raw.constructsSymId ~= nil then
			ctx.constructsSym[m] = symOfId(raw.constructsSymId)
		end
		if raw.returnedReqId ~= nil and mod.reqIdTargets ~= nil and mod.reqIdTargets[raw.returnedReqId] ~= nil then
			ctx.returnedRequire[m] = mod.reqIdTargets[raw.returnedReqId]
		end
		if raw.crossCalls ~= nil then
			ctx.crossCalls = ctx.crossCalls or {}
			ctx.crossCalls[m] = raw.crossCalls
		end
	end
	return m
end

local function buildExportTree(
	tmpMod: any,
	parsed: parseMod.Parsed,
	rawSym: surfaceMod.SymValue?,
	ownerSym: surfaceMod.SymValue?,
	reqIdOf: { [any]: number },
	symIdOf: (any) -> number?,
	seenOpt: { [any]: boolean }?
): any?
	if rawSym == nil then
		return nil
	end
	local v, seen = surfaceMod.unguard(rawSym), seenOpt or {}
	if seen[v] then
		return { kind = "cycle", symId = symIdOf(members.symKey(v)) }
	end
	seen[v] = true
	if v.kind == "require" then
		return { kind = "require", reqId = reqIdOf[v] }
	elseif v.kind == "import" then
		return { kind = "import", reqId = v.base and reqIdOf[v.base], path = v.path }
	elseif v.kind == "opaque" then
		return { kind = "opaque", service = v.service, serviceProp = v.serviceProp }
	elseif v.kind == "function" then
		local fnNode = v.fnNode
		local retNode = members.returnNodes(fnNode)[1]
		local retSegs = if retNode ~= nil then segs.inline(parsed, retNode, nil) else nil
		local genericNames: { string }?, paramGenerics: { [string]: string }?, hasPack = nil, nil, false
		if fnNode ~= nil and (fnNode.generics ~= nil or fnNode.genericPacks ~= nil) then
			local gList, gSet = segs.generics(parsed, fnNode.generics, fnNode.genericPacks)
			genericNames = {}
			for _, gp in gList do
				table.insert(genericNames :: { string }, gp.name)
			end
			if fnNode.genericPacks ~= nil and retNode ~= nil then
				parseMod.walkNodes(retNode, function(n)
					if (n.tag == "generic" or n.tag == "genericpack") and n.name ~= nil and gSet[n.name.text] then
						hasPack = true
					end
					return true
				end)
			end
			paramGenerics = {}
			for idx, pair in fnNode.parameters or {} do
				local ann = pair.node and pair.node.annotation and parseMod.unwrapGroup(pair.node.annotation)
				if
					ann ~= nil
					and ann.tag == "reference"
					and ann.prefix == nil
					and ann.name ~= nil
					and gSet[ann.name.text]
				then
					(paramGenerics :: { [string]: string })[tostring(idx)] = ann.name.text
				end
			end
		end
		return {
			kind = "function",
			symId = symIdOf(members.symKey(v)),
			returnType = if not hasPack then irMod.pack(retSegs) else nil,
			genericNames = genericNames,
			paramGenerics = paramGenerics,
			yields = detectMod.yields(nil, tmpMod, fnNode, ownerSym) or nil,
			realm = detectMod.realm(nil, tmpMod, fnNode, ownerSym),
			crossCalls = detectMod.crossCalls(tmpMod, fnNode, ownerSym, reqIdOf),
		}
	elseif v.kind == "table" then
		local fields: { [string]: any } = {}
		for _, f in v.fields or {} do
			fields[f.name] = buildExportTree(tmpMod, parsed, f.value, v, reqIdOf, symIdOf, seen)
		end
		local cf = v.metatable and v.metatable.kind == "table" and surfaceMod.fieldOf(v.metatable, "__call")
		local callFn = if cf and cf.value.kind == "function"
			then buildExportTree(tmpMod, parsed, cf.value, v, reqIdOf, symIdOf, seen)
			else nil
		return { kind = "table", symId = symIdOf(members.symKey(v)), fields = fields, callFn = callFn }
	end
	return { kind = "other", symId = symIdOf(members.symKey(v)) }
end

function cache.buildCachedModel(
	id: string,
	name: string,
	instancePath: { string },
	parsed: parseMod.Parsed,
	blocks: { comments.DocBlock },
	claimIndex: { [number]: comments.DocBlock },
	trailingIndex: comments.TrailingIndex,
	surf: surfaceMod.SurfaceResult,
	reqIdOf: { [any]: number }
): any
	local reqTargets: { [any]: string } = {}
	for sym, reqId in reqIdOf do
		reqTargets[sym] = REQ_PREFIX .. tostring(reqId)
	end
	local tmpMod: any = {
		id = id,
		absPath = "/" .. id,
		name = name,
		instancePath = instancePath,
		surfaced = true,
		parsed = parsed,
		blocks = blocks,
		claimIndex = claimIndex,
		trailingIndex = trailingIndex,
		surface = surf,
		requireTargets = reqTargets,
		requireFailures = {},
		localModules = {},
		externalRequires = {},
		localExternals = {},
	}
	local localDiag = util.diagnostics()
	local localCtx = members.newCtx(localDiag)
	buildPass.run(localCtx, tmpMod)

	local symToId, nextSymId = {} :: { [any]: number }, 0
	local function symIdOf(symKey: any): number?
		if symKey == nil then
			return nil
		elseif symToId[symKey] == nil then
			nextSymId += 1
			symToId[symKey] = nextSymId
		end
		return symToId[symKey]
	end

	local entry = localCtx.modules[1]
	local classSymIds, symOfContainer = {} :: { [string]: number }, {} :: { [any]: any }
	for symKey, container in localCtx.containerOfSym do
		symOfContainer[container] = symKey
		if container ~= nil and container.id ~= nil then
			classSymIds[container.id] = symIdOf(symKey) :: number
		end
	end

	local fnNodeOf, ownerOf = {} :: { [any]: any }, {} :: { [any]: any }
	local function indexFnNodes(cSym: any, mList: { any })
		if cSym ~= nil and cSym.kind == "table" then
			for _, m in mList do
				local f = surfaceMod.fieldOf(cSym, m.name)
				if f ~= nil and f.value.fnNode ~= nil then
					fnNodeOf[m], ownerOf[m] = f.value.fnNode, cSym
				end
			end
		end
	end
	indexFnNodes(surf.result, entry.members)
	for _, cls in entry.classes do
		for _, v in surf.env do
			if v.kind == "table" and members.symKey(v) == symOfContainer[cls] then
				indexFnNodes(v, cls.members)
				break
			end
		end
		if surf.result ~= nil and members.symKey(surf.result) == symOfContainer[cls] then
			indexFnNodes(surf.result, cls.members)
		end
	end
	if surf.result ~= nil and surf.result.kind == "function" and entry.members[1] ~= nil then
		fnNodeOf[entry.members[1]] = surf.result.fnNode
	end

	local function encodeInferCall(m: any): any?
		local pm = localCtx.propMeta[m]
		if pm == nil or pm.inferCall == nil then
			return nil
		end
		local call, guarded = surfaceMod.unguard(pm.inferCall)
		local cv = call.calleeValue
		if cv == nil or (cv.kind ~= "require" and (cv.kind ~= "import" or cv.base == nil)) then
			return nil
		end
		local argTypes: { [string]: any } = {}
		for idx, argExpr in call.callArgs or {} do
			local u = parseMod.unwrapExpr(argExpr)
			if u ~= nil and u.tag == "cast" and u.annotation ~= nil then
				argTypes[tostring(idx)] = irMod.pack(segs.inline(parsed, u.annotation, nil))
			elseif u ~= nil and (u.tag == "string" or u.tag == "number" or u.tag == "boolean") then
				argTypes[tostring(idx)] = { u.tag }
			end
		end
		return {
			reqId = if cv.kind == "require" then reqIdOf[cv] else reqIdOf[cv.base],
			path = if cv.kind == "import" then cv.path else {},
			guarded = guarded,
			argTypes = argTypes,
		}
	end

	local function packList(list: { any }): { any }
		local out: { any } = {}
		for _, m in list do
			table.insert(out, packMember(localCtx, m, symIdOf, tmpMod, fnNodeOf, ownerOf, reqIdOf, encodeInferCall(m)))
		end
		return out
	end

	local encClasses: { any } = {}
	for _, cls in entry.classes do
		table.insert(encClasses, {
			id = cls.id,
			name = cls.name,
			doc = cls.doc,
			tags = irMod.pack(cls.tags),
			constructors = cls.constructors,
			members = packList(cls.members),
			within = cls.within,
			source = cls.source,
			symId = classSymIds[cls.id],
		})
	end
	local encTypes: { any } = {}
	for _, ty in entry.types do
		table.insert(
			encTypes,
			{ d = irMod.pack(ty), within = localCtx.typeWithin[ty], priv = localCtx.privateTypes[ty] }
		)
	end
	local encReexports: { any } = {}
	for _, re in entry.reexports do
		local rm = localCtx.reexportMeta[re]
		local sinkOwnerId: string? = if rm ~= nil and rm.sink == entry.members then entry.id else nil
		if sinkOwnerId == nil and rm ~= nil and rm.sink ~= nil then
			for _, cls in entry.classes do
				if rm.sink == cls.members then
					sinkOwnerId = cls.id
					break
				end
			end
		end
		table.insert(encReexports, {
			id = re.id,
			name = re.name,
			within = re.within,
			reqId = parseReqRef(re.targetModule),
			targetMember = re.targetMember,
			realm = re.realm,
			doc = re.doc,
			path = rm and rm.path,
			line = rm and rm.line,
			sinkOwnerId = sinkOwnerId,
			containerName = rm and rm.containerName,
			prop = if rm ~= nil and rm.prop ~= nil then packMember(localCtx, rm.prop, symIdOf) else nil,
		})
	end
	local encPending: { any } = {}
	for _, mv in localCtx.pendingMoves do
		table.insert(encPending, {
			member = packMember(localCtx, mv.member, symIdOf),
			targetName = mv.targetName,
			fromModule = mv.fromModule,
			targetLocalId = mv.targetContainer and mv.targetContainer.id,
		})
	end

	local allTypes, freshClaim = {} :: { any }, comments.claimIndex(blocks)
	for _, ty in surf.types do
		local tyDoc = if ty.doc ~= nil then tagsMod.parseBlock(ty.doc) else members.EMPTY_DOC
		local gList, gNames = segs.generics(parsed, ty.stat.generics, ty.stat.genericPacks)
		if ty.stat.type ~= nil and ty.stat.type.location ~= nil then
			for l = ty.stat.type.location.beginLine, ty.stat.type.location.endLine do
				if freshClaim[l] ~= nil then
					freshClaim[l].claimed = false
				end
			end
		end
		local tKind, tDef, tFields, tFacts =
			members.extractTypeBody(parsed, ty, tyDoc, freshClaim, trailingIndex, gNames)
		table.insert(allTypes, {
			name = ty.name,
			exported = ty.exported,
			kind = tKind,
			line = ty.stat.location and ty.stat.location.beginLine,
			generics = irMod.pack(gList),
			definition = irMod.pack(tDef),
			fields = irMod.pack(tFields),
			lineFacts = tFacts,
			doc = if ty.doc ~= nil then members.placingDoc(tyDoc) else nil,
			tags = if ty.doc ~= nil then irMod.pack(members.buildBadges(tyDoc)) else nil,
			isTypeofAlias = ty.stat.type ~= nil and ty.stat.type.tag == "typeof",
			ignored = tyDoc.flags.ignore == true or nil,
		})
	end

	local externals: { { name: string, url: string, line: number } } = {}
	for _, b in blocks do
		if b.doc then
			for _, ext in tagsMod.parseBlock(b).externals do
				table.insert(externals, { name = ext.name, url = ext.url, line = b.contentLine + ext.lineOffset - 1 })
			end
		end
	end
	local classByTypeId: { [string]: string } = {}
	for tid, cls in localCtx.classByTypeId do
		classByTypeId[tid] = cls.id
	end
	local filteredDiags: { any } = {}
	for _, d in localDiag.list do
		if d.code ~= "duplicate-external" then
			table.insert(filteredDiags, d)
		end
	end

	return {
		entry = {
			id = entry.id,
			name = entry.name,
			instancePath = entry.instancePath,
			doc = entry.doc,
			aliasReqId = parseReqRef(entry.aliasOf),
			classes = encClasses,
			members = packList(entry.members),
			types = encTypes,
			reexports = encReexports,
			source = entry.source,
			symId = classSymIds[entry.id],
		},
		pendingMoves = encPending,
		typesByModule = localCtx.typesByModule[id] or {},
		typeForwards = localCtx.typeForwards[id] or {},
		ambientTypes = localCtx.ambientTypes,
		classByTypeId = classByTypeId,
		externals = externals,
		diagnostics = filteredDiags,
		exportRoot = buildExportTree(tmpMod, parsed, surf.result, nil, reqIdOf, symIdOf),
		allTypes = allTypes,
	}
end

function cache.hydrate(ctx: members.Ctx, mod: any, fileIR: irMod.FileIR)
	local cm = fileIR.cachedModel
	if cm == nil then
		return
	end
	local symTokens: { [number]: any } = {}
	local function symOfId(sid: number?): any?
		if sid == nil then
			return nil
		elseif symTokens[sid] == nil then
			symTokens[sid] = { _mod = mod.id, _sym = sid }
		end
		return symTokens[sid]
	end
	mod.irSymOfId = symOfId

	for _, ext in cm.externals or {} do
		local existing = ctx.externals[ext.name]
		if existing ~= nil and existing ~= ext.url then
			ctx.diag:warn(
				"duplicate-external",
				string.format("@external %s: already mapped to %s; this one is ignored", ext.name, tostring(existing)),
				mod.id,
				ext.line
			)
		elseif existing == nil then
			ctx.externals[ext.name] = ext.url
		end
	end

	ctx.typeForwards[mod.id] = cm.typeForwards or {}
	local skipped = mod.excluded or mod.outsideEntries
	local full, rawEntry = mod.surfaced and not skipped, cm.entry
	local entry: members.ModuleEntry = {
		id = rawEntry.id,
		name = if full then rawEntry.name else mod.name,
		instancePath = mod.instancePath,
		internal = if not mod.surfaced then true else nil,
		doc = if full then rawEntry.doc else nil,
		classes = {},
		members = {},
		types = {},
		reexports = {},
		source = rawEntry.source,
	}
	if not skipped then
		table.insert(ctx.modules, entry)
	end

	local function unpackType(rty: any): members.TypeDeclEntry
		local d: members.TypeDeclEntry = irMod.unpack(rty.d)
		if rty.within ~= nil then
			ctx.typeWithin[d] = rty.within
		end
		if rty.priv then
			ctx.privateTypes[d] = true
		end
		return d
	end

	if not full then
		ctx.typesByModule[mod.id] = {}
		for _, rty in rawEntry.types or {} do
			if rty.within ~= nil then
				local d = unpackType(rty)
				table.insert(entry.types, d)
				ctx.typesByModule[mod.id][d.name] = d.id
			end
		end
		for _, mv in cm.pendingMoves or {} do
			if mv.targetLocalId == nil then
				table.insert(ctx.pendingMoves, {
					member = cache.unpackMember(ctx, mod, mv.member, symOfId),
					targetName = mv.targetName,
					fromModule = mv.fromModule,
				})
			end
		end
		return
	end

	if rawEntry.aliasReqId ~= nil then
		local ext = mod.reqIdExternals and mod.reqIdExternals[rawEntry.aliasReqId]
		entry.aliasOf = (mod.reqIdTargets and mod.reqIdTargets[rawEntry.aliasReqId]) or (ext and ext.spelling)
	end
	for _, d in cm.diagnostics or {} do
		ctx.diag:add(d.severity, d.code, d.message, d.file, d.line)
	end

	local containerById: { [string]: any } = { [entry.id] = entry }
	if rawEntry.symId ~= nil then
		ctx.containerOfSym[symOfId(rawEntry.symId)] = entry
		members.registerContainer(ctx, entry.name, entry)
	elseif #rawEntry.classes == 0 then
		members.registerContainer(ctx, entry.name, entry)
	end

	for _, rcls in rawEntry.classes or {} do
		local cls: members.ClassEntry = {
			id = rcls.id,
			name = rcls.name,
			doc = rcls.doc,
			tags = irMod.unpack(rcls.tags),
			constructors = table.clone(rcls.constructors or {}),
			members = {},
			within = rcls.within,
			source = rcls.source,
		}
		for _, rm in rcls.members or {} do
			table.insert(cls.members, cache.unpackMember(ctx, mod, rm, symOfId))
		end
		table.insert(entry.classes, cls)
		containerById[cls.id] = cls
		if rcls.symId ~= nil then
			ctx.containerOfSym[symOfId(rcls.symId)] = cls
		end
		if ctx.containersByName[cls.name] == entry then
			ctx.containersByName[cls.name] = cls
		else
			members.registerContainer(ctx, cls.name, cls)
		end
		if cls.within ~= nil then
			members.registerContainer(ctx, cls.within .. "." .. cls.name, cls)
		end
	end
	for _, rm in rawEntry.members or {} do
		table.insert(entry.members, cache.unpackMember(ctx, mod, rm, symOfId))
	end

	ctx.typesByModule[mod.id] = table.clone(cm.typesByModule or {})
	for _, rty in rawEntry.types or {} do
		table.insert(entry.types, unpackType(rty))
	end
	for tid, cid in cm.classByTypeId or {} do
		if containerById[cid] ~= nil then
			ctx.classByTypeId[tid] = containerById[cid]
		end
	end
	for nm, cid in cm.ambientTypes or {} do
		ctx.ambientTypes[nm] = ctx.ambientTypes[nm] or cid
	end

	for _, rre in rawEntry.reexports or {} do
		local tMod = rre.reqId and mod.reqIdTargets and mod.reqIdTargets[rre.reqId]
		local ext = rre.reqId and mod.reqIdExternals and mod.reqIdExternals[rre.reqId]
		local sinkC = rre.sinkOwnerId and containerById[rre.sinkOwnerId]
		if tMod == nil and ext == nil then
			if rre.prop ~= nil and sinkC ~= nil then
				local p, inserted = cache.unpackMember(ctx, mod, rre.prop, symOfId), false
				for idx, ex in sinkC.members do
					if (ex.source.line or 0) > (p.source.line or 0) then
						table.insert(sinkC.members, idx, p)
						inserted = true
						break
					end
				end
				if not inserted then
					table.insert(sinkC.members, p)
				end
			end
			continue
		end
		local reexport: members.ReexportEntry = {
			id = rre.id,
			name = rre.name,
			within = rre.within,
			targetModule = if ext ~= nil then ext.spelling else tMod,
			targetMember = rre.targetMember,
			url = ext and ext.url,
			realm = rre.realm,
			doc = rre.doc,
		}
		ctx.reexportMeta[reexport] = {
			external = if ext ~= nil then true else nil,
			path = if ext == nil then rre.path else nil,
			line = if ext == nil then rre.line else nil,
			sink = if ext == nil and sinkC ~= nil then sinkC.members else nil,
			prop = if ext == nil and rre.prop ~= nil then cache.unpackMember(ctx, mod, rre.prop, symOfId) else nil,
			containerName = rre.containerName,
		}
		table.insert(entry.reexports, reexport)
		if ext ~= nil and ctx.externals[ext.spelling] == nil then
			ctx.externals[ext.spelling] = { url = ext.url, alias = ext.alias, path = ext.path }
		end
	end

	for _, mv in cm.pendingMoves or {} do
		table.insert(ctx.pendingMoves, {
			member = cache.unpackMember(ctx, mod, mv.member, symOfId),
			targetName = mv.targetName,
			fromModule = mv.fromModule,
			targetContainer = mv.targetLocalId and containerById[mv.targetLocalId],
		})
	end
end

return cache
