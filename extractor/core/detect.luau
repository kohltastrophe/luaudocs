--!strict
--- Conservative behavioral badge detection (`@yields`, `@readonly`, realm tags).
--- Unified AST summary pass skipping trivia/tokens/type-only nodes; respects local
--- shadowing (INV-11), cross-module import cycles (INV-01), early realm-guard
--- returns, and cached realm booleans.

local engineMod = require("./engine")
local inferMod = require("./infer")
local parseMod = require("./parse")
local surfaceMod = require("./surface")
local tagsMod = require("./tags")

local detect = {}

local ENGINE = engineMod.lists
local YIELDING_CALLS: { [string]: boolean } = { wait = true, ["task.wait"] = true, ["coroutine.yield"] = true }
local GUARD_REALM: { [string]: string } = { IsServer = "server", IsClient = "client" }
local GUARD_DEPTH = 8
local NO_OWNER = {}
local NO_TABLE_ENTRIES: { [string]: any } = {}
local WEAK_KEYS = { __mode = "k" }

local SERVICE_REALM: { [string]: string } = {
	ServerScriptService = "server",
	ServerStorage = "server",
	DataStoreService = "server",
	MessagingService = "server",
	MemoryStoreService = "server",
	UserInputService = "client",
	ContextActionService = "client",
	GuiService = "client",
	HapticService = "client",
	VRService = "client",
}
local MEMBER_REALM: { [string]: string } = {
	FireServer = "client",
	InvokeServer = "client",
	OnClientEvent = "client",
	OnClientInvoke = "client",
	LocalPlayer = "client",
	FireClient = "server",
	FireAllClients = "server",
	InvokeClient = "server",
	OnServerEvent = "server",
	OnServerInvoke = "server",
}
local SKIP_AST_KEYS: { [any]: boolean } = {
	location = true,
	leadingTrivia = true,
	trailingTrivia = true,
	annotation = true,
	returnAnnotation = true,
	typeArguments = true,
	generics = true,
	genericPacks = true,
}

local function weakTable(): any
	return setmetatable({}, WEAK_KEYS)
end

local yieldCache: { [any]: { [any]: boolean } } = weakTable()
local realmCache: { [any]: { [any]: { [string]: boolean } } } = weakTable()
local summaryCache: { [any]: any } = weakTable()
local tableEntriesCache: { [any]: { [string]: any } } = weakTable()

local function cacheGet(cache: { [any]: any }, fn: any, owner: any): any
	local byOwner = cache[fn]
	return if byOwner ~= nil then byOwner[owner or NO_OWNER] else nil
end

local function cachePut(cache: { [any]: any }, fn: any, owner: any, val: any)
	local byOwner = cache[fn]
	if byOwner == nil then
		byOwner = weakTable()
		cache[fn] = byOwner
	end
	byOwner[owner or NO_OWNER] = val
end

local function isYieldingMethod(name: string): boolean
	return name == "Wait"
		or name == "WaitForChild"
		or name == "InvokeServer"
		or name == "InvokeClient"
		or (ENGINE ~= nil and ENGINE.yieldingMethods[name] == true)
		or (#name > 5 and name:sub(-5) == "Async")
end

local function isGlobalRoot(expr: any): boolean
	expr = parseMod.unwrapExpr(expr, true)
	while expr ~= nil and expr.tag == "indexname" do
		expr = parseMod.unwrapExpr(expr.expression, true)
	end
	return expr ~= nil and expr.tag == "global"
end

--- Follows `require`/`import`/passthrough chains with cycle tracking (INV-01).
local function resolveAcross(world: any?, mod: any, value: any, seenOpt: { [any]: boolean }?): (any, any)
	local seen = seenOpt or {}
	while value ~= nil do
		value = surfaceMod.unguard(value)
		if value.kind == "require" then
			if world == nil or seen[value] then
				return nil, nil
			end
			seen[value] = true
			local target = if mod.requireTargets[value] ~= nil then world.byId[mod.requireTargets[value]] else nil
			if target == nil or target.surface == nil then
				return nil, nil
			end
			mod, value = target, target.surface.result
		elseif value.kind == "import" then
			if world == nil or seen[value] then
				return nil, nil
			end
			seen[value] = true
			local resolved, baseMod = resolveAcross(world, mod, value.base, seen)
			for _, seg in value.path :: { string } do
				local f = if resolved ~= nil and resolved.kind == "table"
					then surfaceMod.fieldOf(resolved, seg)
					else nil
				resolved = if f ~= nil then f.value else nil
			end
			if resolved == nil then
				return nil, nil
			end
			mod, value = baseMod, resolved
		else
			return value, mod
		end
	end
	return nil, nil
end

local function selfDefOf(fnNode: any): any
	return if fnNode == nil
		then nil
		else fnNode.self or (if surfaceMod.isSelfMethod(fnNode) then fnNode.parameters[1].node else nil)
end

local function resolveValue(world: any?, mod: any, ownerSym: any, selfDef: any, expr: any): (any, any)
	expr = parseMod.unwrapExpr(expr, true)
	local surface = if mod ~= nil then mod.surface else nil
	if expr == nil or surface == nil then
		return nil, nil
	end
	if expr.tag == "local" then
		local bound = surface.env[expr["local"]]
		if bound == nil and selfDef ~= nil and expr["local"] == selfDef then
			bound = ownerSym
		end
		return resolveAcross(world, mod, bound)
	elseif expr.tag == "indexname" then
		local base, baseMod = resolveValue(world, mod, ownerSym, selfDef, expr.expression)
		local field = if base ~= nil and base.kind == "table" then surfaceMod.fieldOf(base, expr.index.text) else nil
		if field ~= nil then
			return resolveAcross(world, baseMod, field.value)
		end
	end
	return nil, nil
end

local function resolveCallTarget(
	world: any?,
	mod: any,
	ownerSym: any,
	selfDef: any,
	localFns: { [any]: any }?,
	funcExpr: any
): (any, any, any)
	funcExpr = parseMod.unwrapExpr(funcExpr, true)
	if funcExpr ~= nil and funcExpr.tag == "local" and localFns ~= nil and localFns[funcExpr["local"]] ~= nil then
		return localFns[funcExpr["local"]], nil, mod
	end
	local value: any, valueMod: any, owner: any = nil, nil, nil
	if funcExpr ~= nil and funcExpr.tag == "indexname" then
		local base, baseMod = resolveValue(world, mod, ownerSym, selfDef, funcExpr.expression)
		local field = if base ~= nil and base.kind == "table"
			then surfaceMod.fieldOf(base, funcExpr.index.text)
			else nil
		if field ~= nil then
			value, valueMod, owner = resolveAcross(world, baseMod, field.value)
			owner = base
		end
	else
		value, valueMod = resolveValue(world, mod, ownerSym, selfDef, funcExpr)
	end
	if value == nil then
		return nil, nil, nil
	elseif value.kind == "function" then
		return value.fnNode, owner, valueMod
	elseif value.kind == "table" and value.metatable ~= nil and value.metatable.kind == "table" then
		local call = surfaceMod.fieldOf(value.metatable, "__call")
		if call ~= nil and call.value.kind == "function" then
			return call.value.fnNode, value, valueMod
		end
	end
	return nil, nil, nil
end

type Callee = { expr: any, namedYield: boolean? }
type FnSummary = {
	yields: boolean,
	realms: { [string]: boolean },
	memberRealms: { { baseExpr: any, realm: string } },
	yieldCallees: { Callee },
	realmCallees: { Callee },
	localFns: { [any]: any },
}
type WalkState = { world: any?, visited: { [any]: { [any]: boolean } }, hitCycle: boolean }

local function combineLocalFns(parent: { [any]: any }?, own: { [any]: any }): { [any]: any }?
	if next(own) == nil then
		return parent
	elseif parent == nil then
		return own
	end
	local merged = table.clone(parent)
	for k, v in own do
		merged[k] = v
	end
	return merged
end

local function conditionRealm(mod: any, expr: any): (string?, boolean)
	expr = parseMod.unwrapExpr(expr, true)
	if expr == nil then
		return nil, false
	elseif expr.tag == "unary" and expr.operator ~= nil and expr.operator.text == "not" then
		local r, neg = conditionRealm(mod, expr.operand)
		return r, not neg
	elseif expr.tag == "call" then
		local fn = parseMod.unwrapExpr(expr.func, true)
		local r = if fn ~= nil
				and fn.tag == "indexname"
				and fn.accessor.text == ":"
			then GUARD_REALM[fn.index.text]
			else nil
		if r ~= nil then
			local base = parseMod.unwrapExpr(fn.expression, true)
			local isRunSvc = (
				base ~= nil
				and base.tag == "local"
				and mod.surface ~= nil
				and mod.surface.env[base["local"]] ~= nil
				and mod.surface.env[base["local"]].service == "RunService"
			)
				or (
					base ~= nil
					and base.tag == "call"
					and surfaceMod.calleePath(base.func) == "game:GetService"
					and base.arguments ~= nil
					and base.arguments[1] ~= nil
					and base.arguments[1].node.tag == "string"
					and base.arguments[1].node.token.text == "RunService"
				)
			if isRunSvc then
				return r, false
			end
		end
	elseif mod.surface ~= nil then
		local bound = resolveValue(nil, mod, nil, nil, expr)
		if bound ~= nil then
			if bound.engineMethod ~= nil and GUARD_REALM[bound.engineMethod] ~= nil then
				return GUARD_REALM[bound.engineMethod], false
			elseif
				bound.negatedGuard ~= nil
				and bound.negatedGuard.engineMethod ~= nil
				and GUARD_REALM[bound.negatedGuard.engineMethod] ~= nil
			then
				return GUARD_REALM[bound.negatedGuard.engineMethod], true
			end
		end
	end
	return nil, false
end

local function isEarlyExitBlock(block: any): boolean
	local stats = block and block.statements
	local last = if stats ~= nil and #stats > 0 then stats[#stats] else nil
	if last == nil then
		return false
	end
	return last.tag == "return"
		or (
			last.tag == "expression"
			and last.expression ~= nil
			and last.expression.tag == "call"
			and isGlobalRoot(last.expression.func)
			and surfaceMod.calleePath(last.expression.func) == "error"
		)
end

local function summarizeFn(mod: any, fnNode: any): FnSummary
	local cached = summaryCache[fnNode]
	if cached ~= nil then
		return cached
	end
	local summary: FnSummary =
		{ yields = false, realms = {}, memberRealms = {}, yieldCallees = {}, realmCallees = {}, localFns = {} }
	summaryCache[fnNode] = summary
	if fnNode.body == nil then
		return summary
	end

	for _, stat in fnNode.body.statements or {} do
		if
			stat.tag == "conditional"
			and (stat.elseifs == nil or #stat.elseifs == 0)
			and stat.elseBlock == nil
			and isEarlyExitBlock(stat.thenBlock)
		then
			local r, neg = conditionRealm(mod, stat.condition)
			if r ~= nil then
				summary.realms[if neg then r elseif r == "server" then "client" else "server"] = true
			end
		end
	end

	local summarizedClosures: { [any]: boolean } = {}
	local function checkCall(expr: any, path: string?, asValue: boolean?, inClosure: boolean)
		expr = parseMod.unwrapExpr(expr, true)
		if expr == nil then
			return
		elseif expr.tag == "function" then
			summarizedClosures[expr] = true
			local sub = summarizeFn(mod, expr)
			if not inClosure and sub.yields then
				summary.yields = true
			end
			for r in sub.realms do
				summary.realms[r] = true
			end
			table.move(sub.memberRealms, 1, #sub.memberRealms, #summary.memberRealms + 1, summary.memberRealms)
			if not inClosure then
				table.move(sub.yieldCallees, 1, #sub.yieldCallees, #summary.yieldCallees + 1, summary.yieldCallees)
			end
			table.move(sub.realmCallees, 1, #sub.realmCallees, #summary.realmCallees + 1, summary.realmCallees)
			for k, fn in sub.localFns do
				summary.localFns[k] = fn
			end
			return
		end
		path = path or surfaceMod.calleePath(expr)
		if not inClosure then
			if path ~= nil and YIELDING_CALLS[path] and isGlobalRoot(expr) then
				summary.yields = true
			end
			table.insert(summary.yieldCallees, {
				expr = expr,
				namedYield = expr.tag == "indexname"
					and (asValue == true or expr.accessor.text == ":")
					and isYieldingMethod(expr.index.text),
			})
		end
		table.insert(summary.realmCallees, { expr = expr })
	end

	local function walkBody(node: any, inClosure: boolean)
		if node.kind == "token" or node.kind == "type" or node.kind == "typepack" or summarizedClosures[node] then
			return
		end
		local tag = node.tag
		if tag == "typealias" or tag == "typefunction" then
			return
		elseif tag == "function" then
			inClosure = true
		elseif tag == "localfunction" then
			if node.name ~= nil and node.func ~= nil then
				summary.localFns[node.name] = node.func
			end
			inClosure = true
		elseif tag == "local" and node.variables ~= nil and node.values ~= nil then
			for i, varPair in node.variables do
				local v = if node.values[i] ~= nil then parseMod.unwrapExpr(node.values[i].node, true) else nil
				if varPair.node ~= nil and v ~= nil and v.tag == "function" then
					summary.localFns[varPair.node] = v
				end
			end
		elseif tag == "call" then
			local func = node.func
			local path = if func ~= nil then surfaceMod.calleePath(func) else nil
			local first = node.arguments and node.arguments[1] and node.arguments[1].node
			if
				path == "game:GetService"
				and isGlobalRoot(func)
				and first ~= nil
				and first.tag == "string"
				and SERVICE_REALM[first.token.text] ~= nil
			then
				summary.realms[SERVICE_REALM[first.token.text]] = true
			end
			checkCall(func, path, nil, inClosure)
			if (path == "pcall" or path == "xpcall") and isGlobalRoot(func) then
				checkCall(first, nil, true, inClosure)
			end
		elseif tag == "indexname" and node.index ~= nil then
			local name, baseExpr = node.index.text, node.expression
			if MEMBER_REALM[name] ~= nil then
				table.insert(summary.memberRealms, { baseExpr = baseExpr, realm = MEMBER_REALM[name] })
			end
			if ENGINE ~= nil and ENGINE.pluginMembers[name] == true then
				table.insert(summary.memberRealms, { baseExpr = baseExpr, realm = "plugin" })
			end
			if
				baseExpr ~= nil
				and baseExpr.tag == "global"
				and baseExpr.name.text == "game"
				and SERVICE_REALM[name] ~= nil
			then
				summary.realms[SERVICE_REALM[name]] = true
			end
		elseif tag == "local" and node["local"] ~= nil and mod.surface ~= nil then
			local bound = mod.surface.env[node["local"]]
			if bound ~= nil and bound.service ~= nil and SERVICE_REALM[bound.service :: string] ~= nil then
				summary.realms[SERVICE_REALM[bound.service :: string]] = true
			end
		elseif tag == "global" and node.name ~= nil and node.name.text == "plugin" then
			summary.realms.plugin = true
		end
		for key, v in node do
			if not SKIP_AST_KEYS[key] and type(v) == "table" then
				walkBody(v, inClosure)
			end
		end
	end

	walkBody(fnNode.body, false)
	return summary
end

local function visitFnYields(state: WalkState, mod: any, fn: any, owner: any, outerLocals: { [any]: any }?): boolean
	local hit = cacheGet(yieldCache, fn, owner)
	if hit ~= nil then
		return hit
	elseif cacheGet(state.visited, fn, owner) then
		state.hitCycle = true
		return false
	end
	cachePut(state.visited, fn, owner, true)
	local summary = summarizeFn(mod, fn)
	if summary.yields then
		cachePut(yieldCache, fn, owner, true)
		return true
	end
	local selfDef, localFns = selfDefOf(fn), combineLocalFns(outerLocals, summary.localFns)
	for _, c in summary.yieldCallees do
		local target, targetOwner, targetMod = resolveCallTarget(state.world, mod, owner, selfDef, localFns, c.expr)
		if
			(
				target ~= nil
				and visitFnYields(state, targetMod, target, targetOwner, if targetMod == mod then localFns else nil)
			) or (target == nil and c.namedYield)
		then
			cachePut(yieldCache, fn, owner, true)
			return true
		end
	end
	if not state.hitCycle then
		cachePut(yieldCache, fn, owner, false)
	end
	return false
end

local function visitFnRealms(
	state: WalkState,
	mod: any,
	fn: any,
	owner: any,
	outerLocals: { [any]: any }?
): { [string]: boolean }?
	local hit = cacheGet(realmCache, fn, owner)
	if hit ~= nil then
		return hit
	elseif cacheGet(state.visited, fn, owner) then
		state.hitCycle = true
		return nil
	end
	cachePut(state.visited, fn, owner, true)
	local summary = summarizeFn(mod, fn)
	local selfDef, localFns, cur =
		selfDefOf(fn), combineLocalFns(outerLocals, summary.localFns), table.clone(summary.realms)
	for _, mr in summary.memberRealms do
		local base = resolveValue(state.world, mod, owner, selfDef, mr.baseExpr)
		if base == nil or base.kind ~= "table" then
			cur[mr.realm] = true
		end
	end
	for _, c in summary.realmCallees do
		local target, targetOwner, targetMod = resolveCallTarget(state.world, mod, owner, selfDef, localFns, c.expr)
		local sub = if target ~= nil
			then visitFnRealms(state, targetMod, target, targetOwner, if targetMod == mod then localFns else nil)
			else nil
		if sub ~= nil then
			for r in sub do
				cur[r] = true
			end
		end
	end
	if not state.hitCycle then
		cachePut(realmCache, fn, owner, cur)
	end
	return cur
end

function detect.yields(world: any?, mod: any, fnNode: any, ownerSym: any): boolean
	if mod == nil or mod.surface == nil or fnNode == nil then
		return false
	end
	local cached = cacheGet(yieldCache, fnNode, ownerSym)
	if cached ~= nil then
		return cached
	end
	local ans = visitFnYields({ world = world, visited = {}, hitCycle = false }, mod, fnNode, ownerSym, nil)
	cachePut(yieldCache, fnNode, ownerSym, ans)
	return ans
end

function detect.realm(world: any?, mod: any, fnNode: any, ownerSym: any): { string }?
	if mod == nil or mod.surface == nil or fnNode == nil then
		return nil
	end
	local raw = cacheGet(realmCache, fnNode, ownerSym)
	if raw == nil then
		raw = visitFnRealms({ world = world, visited = {}, hitCycle = false }, mod, fnNode, ownerSym, nil) or {}
		cachePut(realmCache, fnNode, ownerSym, raw)
	end
	local found = table.clone(raw)
	if found.server and found.client then
		found.server, found.client = nil, nil
	end
	return tagsMod.realmList(found)
end

local function guardRealms(value: any, found: { [string]: boolean }, depth: number)
	if value == nil or depth > GUARD_DEPTH then
		return
	end
	local realm = if value.engineMethod ~= nil then GUARD_REALM[value.engineMethod] else nil
	if realm ~= nil then
		found[realm] = true
	elseif value.negatedGuard ~= nil and value.negatedGuard.engineMethod ~= nil then
		local neg = GUARD_REALM[value.negatedGuard.engineMethod]
		if neg ~= nil then
			found[if neg == "server" then "client" else "server"] = true
		end
	end
	guardRealms(value.guard, found, depth + 1)
	guardRealms(value.guarded, found, depth + 1)
end

function detect.propRealm(value: any): { string }?
	if value == nil or value.guard == nil then
		return nil
	end
	local mounted = surfaceMod.unguard(value)
	if mounted.kind == "literal" or inferMod.isBoolean(inferMod.fromValue(mounted)) then
		return nil
	end
	local found: { [string]: boolean }, cur: any, layer = {}, value, 0
	while cur ~= nil and cur.guard ~= nil and layer <= GUARD_DEPTH do
		guardRealms(cur.guard, found, layer)
		cur, layer = cur.guarded, layer + 1
	end
	return if found.server and found.client then nil else tagsMod.realmList(found)
end

function detect.ownerFieldEntry(mod: any, ownerSym: any, name: string): any
	local typeNode = if ownerSym ~= nil then (ownerSym.annotation or ownerSym.castType) else nil
	if typeNode == nil then
		return nil
	end
	local cached = tableEntriesCache[typeNode]
	if cached == nil then
		local out: { [string]: any } = {}
		local tbl =
			surfaceMod.unwrapTableType(typeNode, if mod ~= nil and mod.surface ~= nil then mod.surface.types else nil)
		for _, entry in (if tbl ~= nil then tbl.entries else {}) do
			if parseMod.isTypeProperty(entry) and entry.key ~= nil then
				out[entry.key.text] = entry
			end
		end
		cached = if next(out) ~= nil then out else NO_TABLE_ENTRIES
		tableEntriesCache[typeNode] = cached
	end
	return cached[name]
end

function detect.propReadonly(mod: any, ownerSym: any, name: string): boolean
	if ownerSym == nil then
		return false
	elseif ownerSym.frozen == true then
		return true
	end
	local entry = detect.ownerFieldEntry(mod, ownerSym, name)
	return entry ~= nil and entry.access ~= nil and entry.access.text == "read"
end

--- Collects cross-module `require`/`import` call edges reachable from `fnNode`
--- within `mod`, for FileIR badge propagation.
function detect.crossCalls(
	mod: any,
	fnNode: any,
	ownerSym: any,
	reqIdOf: { [any]: number }
): {
	yields: { { reqId: number, path: { string } } },
	realms: { { reqId: number, path: { string } } },
}?
	if mod == nil or mod.surface == nil or fnNode == nil then
		return nil
	end
	local yieldEdges: { { reqId: number, path: { string } } }, realmEdges: { { reqId: number, path: { string } } } =
		{}, {}
	local visited: { [any]: boolean } = {}

	local function resolveLocalSym(expr: any, selfDef: any): (any, { string }?)
		expr = parseMod.unwrapExpr(expr, true)
		if expr == nil then
			return nil, nil
		elseif expr.tag == "local" then
			local v = mod.surface.env[expr["local"]]
				or (if selfDef ~= nil and expr["local"] == selfDef then ownerSym else nil)
			return if v ~= nil then surfaceMod.unguard(v) else nil, nil
		elseif expr.tag == "indexname" then
			local base, path = resolveLocalSym(expr.expression, selfDef)
			if base == nil then
				return nil, nil
			elseif base.kind == "require" or base.kind == "import" then
				local p = if base.kind == "import" then table.clone(base.path or {}) else {}
				if path ~= nil then
					table.move(path, 1, #path, #p + 1, p)
				end
				table.insert(p, expr.index.text)
				return if base.kind == "import" then base.base else base, p
			elseif base.kind == "table" and path == nil then
				local f = surfaceMod.fieldOf(base, expr.index.text)
				return if f ~= nil then surfaceMod.unguard(f.value) else nil, nil
			end
		end
		return nil, nil
	end

	local function walk(curFn: any, curOwner: any, outerLocals: { [any]: any }?, allowYield: boolean)
		if visited[curFn] then
			return
		end
		visited[curFn] = true
		local summary = summarizeFn(mod, curFn)
		local selfDef, localFns = selfDefOf(curFn), combineLocalFns(outerLocals, summary.localFns)
		local function handle(list: { Callee }, out: { { reqId: number, path: { string } } }, yFlag: boolean)
			for _, c in list do
				local target, targetOwner = resolveCallTarget(nil, mod, curOwner, selfDef, localFns, c.expr)
				if target ~= nil then
					walk(target, targetOwner, localFns, yFlag)
				else
					local sym, extra = resolveLocalSym(c.expr, selfDef)
					local reqSym = if sym ~= nil and sym.kind == "import" then sym.base else sym
					local reqId = if reqSym ~= nil then reqIdOf[reqSym] else nil
					if reqId ~= nil then
						local p = if sym.kind == "import" then table.clone(sym.path or {}) else {}
						if extra ~= nil then
							table.move(extra, 1, #extra, #p + 1, p)
						end
						table.insert(out, { reqId = reqId, path = p })
					end
				end
			end
		end
		if allowYield then
			handle(summary.yieldCallees, yieldEdges, true)
		end
		handle(summary.realmCallees, realmEdges, false)
	end

	walk(fnNode, ownerSym, nil, true)
	return if #yieldEdges > 0 or #realmEdges > 0 then { yields = yieldEdges, realms = realmEdges } else nil
end

return detect
