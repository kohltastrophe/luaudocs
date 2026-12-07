---
layout: home

hero:
  name: "LuauDocs"
  text: "No tags. Real types. One command."
  tagline: "Turn your Luau library into a searchable documentation site. LuauDocs reads what your modules return, pulls signatures from your type annotations, and links every type to its definition."
  image:
    src: /logo.svg
    alt: LuauDocs
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Example API
      link: /api/
    - theme: alt
      text: GitHub
      link: https://github.com/kohltastrophe/luaudocs
---

## No tags <span>just your code</span>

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

LuauDocs reads your source code and traces what each module's top-level `return` exposes. Everything reachable from that return value becomes part of your public API reference, while local helpers and `_`-prefixed members stay private automatically.

## Real types <span>linked everywhere</span>

<Frame label="Generated reference" link="/api/Flux">

<!--@include: @/api/Flux.md#state-1-->

<!--@include: @/api/Flux.md#isstate-->

</Frame>

Signatures come straight from your Luau type annotations, so you never repeat parameter or return types in `@param` and `@return` tags. Referenced types link to their definitions, `[State:Connect]` resolves to [its method entry](/api/State#connect), and badges like `Yields` and `Server` come straight from your code.

## One command <span>for humans and agents</span>

```markdown [llms.txt]
## Flux

- [Flux](examples/Flux/init.luau): A tiny reactive state library.
- [`Flux.State: State`](examples/Flux/State.luau): [Module]
- [`Flux.state<T>(initial: T?): State.State<T>`](examples/Flux/init.luau#L18-L20): Creates a state holding `initial`.
- [`Flux.isState(value: any): boolean`](examples/Flux/State.luau#L20-L22): [from State] Reports whether `value` is a state.
```

Run `luaudocs dev` to preview a searchable docs site with live reload, or run `luaudocs llms` to generate a compact `llms.txt` index linking every guide and public symbol to its exact `file:line` in your repository. If you're building custom tooling, `luaudocs build --model model.json` exports the full API as JSON.

## What else you get

LuauDocs handles the whole documentation workflow without boilerplate config or doc tags:

- **Navigation that matches your API.** The [sidebar and breadcrumbs](/guide/how-it-works#access-paths-not-folders) mirror how callers actually access modules (`Flux.Util.Queue`) instead of your folder layout. Project types, [external dependencies](/guide/configuration#source-aliases), and Roblox datatypes all link automatically.
- **Badges inferred from code.** [`Yields`, `Server`, `Client`, `Plugin`, and `Read Only`](/guide/overriding-with-tags#adding-badges) badges are detected from function bodies, `RunService` checks, and `table.freeze`.
- **Drop-in Moonwave support.** All [24 Moonwave tags](/guide/reference/tags) work as optional overrides, and `luaudocs init --from-moonwave` [migrates your existing config, guides, and assets](/guide/migrating-from-moonwave) in place.
- **Rich guides and agent indexes.** Write guides with [tabs, callouts, inline highlighting, and `<Frame>` embeds](/guide/reference/markup) that pull live entries from your API pages, and ship [`llms.txt`](/guide/coding-agents) plus a [JSON doc model](/guide/reference/doc-model).

## Quick Start

You need [Node.js](https://nodejs.org/en/download) 22.12 or newer. On first run, LuauDocs downloads, verifies, and caches the [Lute](https://github.com/luau-lang/lute) binary it uses to read Luau code.

```bash
npm i -g luaudocs
cd my-luau-library
luaudocs dev
```

Migrating from [Moonwave](https://github.com/evaera/moonwave)? Run `luaudocs init --from-moonwave` first to convert your project in place.

Continue to **[Getting Started](/guide/getting-started)** or browse the **[Example API](/api/)** built from [`examples/Flux`](https://github.com/kohltastrophe/luaudocs/tree/main/examples/Flux).

## Sponsors

LuauDocs is free and MIT-licensed. If LuauDocs is useful to you or your team, you can support its development through [GitHub Sponsors](https://github.com/sponsors/kohltastrophe) or [Ko-fi](https://ko-fi.com/kohltastrophe).

<p class="sponsors">
  <a href="https://github.com/sponsors/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github.svg" alt="GitHub Sponsors" /></a>&nbsp;&nbsp;<a href="https://ko-fi.com/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi.svg" alt="Ko-fi" /></a>
  <a href="https://github.com/sponsors/kohltastrophe"><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors.svg" alt="Sponsors" /></a>
</p>
