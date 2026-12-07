--!strict
--- Doc-model assembly (Schema v1). Supports live CST and cached `FileIR` modules.

local graphMod = require("./core/graph")
local util = require("./core/util")
local buildPass = require("@self/build")
local cachePass = require("@self/cache")
local finalizePass = require("@self/finalize")
local members = require("@self/members")

export type DocModel = members.DocModel

local model = {}
model.buildCachedModel = cachePass.buildCachedModel

function model.assemble(
	g: graphMod.Graph,
	diag: util.Collector,
	opts: { entryPoints: { string }, reportUndocumented: boolean?, includePrivate: boolean? }
): DocModel
	local ctx = members.newCtx(diag)
	ctx.graph, ctx.includePrivate = g, opts.includePrivate
	for _, mod in g.modules do
		if mod.ir ~= nil then
			cachePass.hydrate(ctx, mod, mod.ir)
		else
			buildPass.run(ctx, mod)
		end
	end
	finalizePass.run(ctx, g, { reportUndocumented = opts.reportUndocumented })
	for _, mod in g.modules do
		mod.parsed, mod.surface, mod.blocks, mod.claimIndex, mod.trailingIndex = nil, nil, nil, nil, nil
	end
	return {
		schemaVersion = 1,
		options = if opts.includePrivate ~= nil then { includePrivate = opts.includePrivate } else nil,
		project = { entryPoints = opts.entryPoints },
		modules = ctx.modules,
		externals = if next(ctx.externals) ~= nil then ctx.externals else nil,
		diagnostics = diag.list,
	}
end

return model
