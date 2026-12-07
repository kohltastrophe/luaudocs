---
title: Getting Started
description: Install LuauDocs and build a browsable documentation site for your Luau library.
sidebar_position: 1
---

# Getting Started

LuauDocs turns your Luau library into a searchable [VitePress](https://vitepress.dev) documentation site. It finds your public API from what your modules return and reads signatures straight from your type annotations. You get full-text search, dark mode, and cross-linked types with no doc tags and no upfront config.

## Requirements

You need [Node.js](https://nodejs.org/en/download) 22.12 or newer.

On first run, LuauDocs downloads and caches a pinned [Lute](https://github.com/luau-lang/lute) binary to read your Luau files. Working offline? [Point `LUAUDOCS_LUTE` at a local binary](/guide/reference/troubleshooting#could-not-download-lute).

## Install

::: code-group

```bash [npm]
npm i -g luaudocs
```

```bash [GitHub]
# tracks the latest commit
npm i -g github:kohltastrophe/luaudocs
```

:::

## Your first site

```bash
cd my-luau-library && luaudocs dev
```

`dev` starts a local server and prints a localhost URL for your site. Leave it running while you edit doc comments or guides to see updates live.

You don't need a config file to start. Without `luaudocs.toml`, LuauDocs uses your folder name as the site title and looks for modules in `src/` and `lib/` (you can point it elsewhere with [`[source] entries`](/guide/configuration)). The first run also creates `.luaudocs/` with a `.gitignore` for generated files so only [your own content is tracked in git](/guide/configuration#which-files-are-yours).

## What you get

This site documents [`examples/Flux`](https://github.com/kohltastrophe/luaudocs/tree/main/examples/Flux) using those defaults:

```luau [examples/Flux/init.luau]
local State = require("@self/State")
local Util = require("@self/Util")

--[[ A tiny reactive state library. ]]
local Flux = {}

Flux.State = State
Flux.Util = Util

--[[ Reports whether `value` is a state. ]]
Flux.isState = State.isState

--[[
Creates a state holding `initial`.

Call the state to read it, and see [State:Connect] for reacting to changes.
]]
function Flux.state<T>(initial: T?): State.State<T>
	return State.new(initial)
end

return Flux
```

Here is the API reference LuauDocs builds for that module:

<Frame label="Generated reference" link="/api/Flux">

<!--@include: @/api/Flux.md#properties-->

<!--@include: @/api/Flux.md#functions-->

</Frame>

From `return Flux` alone, LuauDocs figures out the rest:

- **Submodules become nested pages.** `Flux.State` and `Flux.Util` get a <Badge type="info" text="Module" /> badge and nest under **Flux** in the sidebar to match how callers access them.
- **Re-exported functions stay in place.** `Flux.isState` appears under its exposed name with a <Badge type="info" text="from State" /> badge linking back to its definition.
- **Types link automatically.** Signatures come from your annotations, so `State.State` links straight to its type page.
- **Bracket references resolve to links.** `[State:Connect]` turns into a link because a module in your project defines it.

Browse the full example under [Example API](/api/), where modules nest by how callers reach them (`Flux` → `Util` → [`Queue`](/api/Queue)). See [How It Works](/guide/how-it-works) for the discovery and sidebar rules.

## Commands

Every command takes an optional project directory (defaults to `.`):

- `luaudocs dev`: watches your files and serves a live preview.
- `luaudocs build`: builds the static site for publishing. See [Deploying](/guide/deploying).
- `luaudocs init`: creates `luaudocs.toml` and starter pages. See [Configuration](/guide/configuration).
- `luaudocs llms`: writes a root `llms.txt` index for coding agents. See [Coding Agents](/guide/coding-agents).

Run `luaudocs --help` or check [Reference: CLI](/guide/reference/cli) for all flags.

## Next steps

Read [How It Works](/guide/how-it-works) to see how your module returns shape the API sidebar, then head to [Writing Doc Comments](/guide/writing-doc-comments) for prose formatting and symbol links.

When you're ready to customize or ship your site, see [Configuration](/guide/configuration), [Deploying](/guide/deploying), and [Coding Agents](/guide/coding-agents). If you have an existing Moonwave site, [Migrating from Moonwave](/guide/migrating-from-moonwave) converts your config, guides, and assets in one command.
