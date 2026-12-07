---
title: How It Works
description: How LuauDocs discovers your public API from source code and organizes your site.
sidebar_position: 2
---

# How It Works

Instead of asking you to tag everything you want documented, LuauDocs discovers your public API straight from your code. That single rule decides which pages exist, what they're named, and how the sidebar is organized.

## Your module's return value

LuauDocs never executes your code. It reads your module's top-level statements, following assignments, `require` calls, type casts, and metatables to trace what the module's `return` exposes. Everything reachable from that return value becomes public documentation:

```luau
local M = {}

function M.visible() end -- documented: reachable from the returned table
local function helper() end -- not documented: nothing exposes it

return M
```

Two rules apply to `return`:

- **Only top-level `return` statements count.** Returns nested inside `if` blocks or inner scopes are ignored.
- **The return value needs to resolve to a table or a `return require(...)` passthrough.** When it can't (such as calling a factory in another module or returning a dynamic conditional), LuauDocs logs a [`surface-opaque`](/guide/reference/diagnostics#info) notice.

## Private members

A leading underscore (`_helper`) marks a member as private and hides it from the site. Two exceptions stay public: `export type` declarations, and double-underscore metamethods (`__tostring`) that have a doc comment. Undocumented metamethods stay hidden.

You can override visibility per item with [`@private` or `@ignore`](/guide/overriding-with-tags#hiding-things), or include private members across the whole site with [`[api] includePrivate`](/guide/configuration).

## What LuauDocs understands {#what-the-extractor-understands}

Without any doc tags, LuauDocs picks up standard Luau and Roblox patterns directly from your source.

**Members, classes, and types.** It recognizes table-literal fields (including their own doc comments), `function M.f`, `function M:method`, `M.x = value`, and explicit-`self` methods (`function M.f(self: M, ...)`, shown as `M:f(...)`). It also understands `__index` tables, `setmetatable(M, { __index = Proto })` delegation, and `table.freeze` wrappers. Classes kept on unreturned local tables are picked up when attached by a constructor (`setmetatable(_, Impl)`) or metatable type (`typeof(setmetatable(_, Impl))` or `setmetatable<_, typeof(Impl)>`), though bare `setmetatable<D, M>` isn't treated as a class type. Type casts (`:: T`) and table type annotations fill in unannotated or `:: any` fields (including their doc comments), and `Key: typeof(require(...))` fields act like mounted modules.

**Requires and re-exports.** LuauDocs follows direct re-exports, lazy loaders (`function M.sub() return require(...) end`), member imports (`isState = State.isState`), and realm-guarded mounts (`if IsClient then M.UI = require(...) end` or `RunService:IsServer() and require(...)`). It resolves string requires (`./x`, `@self/x` with Rojo fallback, `@alias/x` via `.luaurc`), runtime aliases (`@lute/fs`, `@lune/net`) configured under [`[source.aliases]`](/guide/configuration#source-aliases), and Roblox instance paths (`script.Parent.X`, `:WaitForChild("X")`) including Rojo `*.project.json` trees.

**Inferred metadata.** Behavioral badges come straight from yielding calls, realm guards, and `table.freeze` ([Adding badges](/guide/overriding-with-tags#adding-badges)). Property types are inferred from unambiguous assigned values ([below](#property-types-come-from-the-value)), and trailing `--` comments in multi-line signatures document parameters automatically.

If a `require` target can't be resolved, LuauDocs reports [`require-unresolved`](/guide/reference/diagnostics#warnings) instead of silently skipping it.

## Access paths, not folders

Every public module gets an **access path**: the expression a caller writes to reach it (`Flux.Util.Queue`), regardless of where the file sits on disk. When a module is reachable in more than one way, LuauDocs uses the shortest path.

This site's [example library](/api/) displays that access tree on the API index:

<Frame label="Generated reference" link="/api/">

<!--@include: @/api/index.md#reference-->

</Frame>

`Queue` sits under `Util` because callers write `Flux.Util.Queue`, not because its file happens to live at `examples/Flux/Util/Queue.luau`.

## The API sidebar

The sidebar follows the same access tree. It opens with an **Overview** link to `/api/`, groups each entry module that exposes submodules, and ends with a **Reference** section for standalone modules. A single-module library shows **Overview** followed by **Reference**.

Because `Queue` is reached as `Flux.Util.Queue`, [`Queue`](/api/Queue) sits inside the **Util** group under **Flux**, and clicking **Util** opens the [Util](/api/Util) page. Breadcrumbs at the top of each page trace the same path (`Home › Overview › Flux › Util` on [Queue](/api/Queue)).

The API sidebar needs no configuration. There are no settings to reorder, pin, or rename groups because the sidebar always reflects what your code exposes.

## Re-exports and internals

**Re-exports appear inline** on the page that exposes them. A mounted module shows up as a property linking to its page with a <Badge type="info" text="Module" /> badge. A re-exported member (`isState = State.isState`) gets a full entry under its exposed name with a <Badge type="info" text="from State" /> badge linking back to its definition.

In `Util/init.luau`, `Util.Queue = Queue` produces:

<Frame label="Generated reference" link="/api/Util">

<!--@include: @/api/Util.md#properties-->

</Frame>

On the root module, [`Flux.isState`](/api/Flux#isstate) carries its <Badge type="info" text="from State" /> badge.

If a module has doc comments but isn't reached from any public return, LuauDocs organizes it by project layout instead. It uses your Rojo tree when `default.project.json` (or [`[source] projectFile`](/guide/configuration)) is present, or your folder layout otherwise.

## Types get their own entries

Every `export type`, along with any local type used in a public signature, gets its own entry. Field descriptions come from doc comments or trailing `--` comments. Re-exported aliases (`export type T = Other.T`) automatically show the original type's definition and fields.

```luau [examples/Flux/Util/Queue.luau]
--[[ A first-in, first-out queue. ]]
export type Queue<T> = typeof(setmetatable(
	{} :: {
		items: { T }, -- everything still waiting, front first
	},
	Queue
))
```

<Frame label="Generated reference" link="/api/Queue#queue-1">

<!--@include: @/api/Queue.md#types-->

</Frame>

Type references in signatures link to their definitions. Roblox types (`CFrame`, `Instance`, enums) link to Creator Documentation (toggle with [`[api] linkRobloxTypes`](/guide/configuration)), and types from a [runtime alias](/guide/configuration#source-aliases) (`fs.File`) link to that runtime's docs or published doc model.

## Property types come from the value

When a property has no type annotation, LuauDocs infers its type from clear right-hand values:

```luau
Settings.IsClient = RunService:IsClient() -- boolean
Settings.accent = Color3.fromRGB(0, 122, 204) -- Color3
Settings.sortOrder = Enum.SortOrder.LayoutOrder -- Enum.SortOrder
Settings.container = script:WaitForChild("Container") -- Instance
Settings.changed = Signal.new() -- Signal, from what Signal.new returns
Settings.tags = { "ui", "theme" } -- { string }
```

Cross-module calls like `Signal.new()` pick up the callee's return type and link to its definition.

Values guarded by `RunService:IsServer()` or `RunService:IsClient()` get both a realm badge and an optional type:

```luau
Store.folder = RunService:IsServer() and script:WaitForChild("Storage")
-- renders as: folder [Server], Store.folder: Instance?
```

The guard adds <Badge type="info" text="Server" class="luaudocs-server" /> (even through a local variable) and makes the type optional (`Instance?`). Boolean checks (`IS_PRIVATE = RunService:IsServer() and game.PrivateServerId ~= ""`) stay `boolean` without a realm badge.

If a module exposes the same table under two names (`Z.boolean = Z.bool`), LuauDocs documents it under the first name and lists the second as a property linking to the first.

Ambiguous expressions (`a + b`, `script.Name`) stay untyped unless you add an annotation, a `:: cast`, a table type annotation, or a `@prop name Type` tag.

## Where to go from here

Head to [Writing Doc Comments](/guide/writing-doc-comments) for prose and automatic cross-references, or [Overriding with Tags](/guide/overriding-with-tags) when you need to adjust what LuauDocs infers.
