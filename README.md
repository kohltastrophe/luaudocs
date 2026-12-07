<div align="right">
<a href="https://luaudocs.kohl.gg"><img align="left" src=".luaudocs/public/logo.svg" width="128" alt="LuauDocs"></a>
<a href="https://luaudocs.kohl.gg"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-docs-dark.svg"><img alt="Docs" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-docs.svg"></picture></a>
<a href="https://luaudocs.kohl.gg/api/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-api-dark.svg"><img alt="API" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-api.svg"></picture></a>
<a href="https://www.npmjs.com/package/luaudocs"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-npm-dark.svg"><img alt="npm" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-npm.svg"></picture></a>
<a href="https://discord.gg/kohl"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-discord-dark.svg"><img alt="Discord" src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/main/.github/img/link-discord.svg"></picture></a>
</div>
<br/>
<br/>
<br/>
<br/>

<div align="center">

# No tags. Real types. One command.

_Turn your Luau library into a searchable [VitePress](https://vitepress.dev) documentation site. LuauDocs reads what your modules return, pulls signatures from your type annotations, and links every type to its definition._

[![CI](https://img.shields.io/github/actions/workflow/status/kohltastrophe/luaudocs/ci.yml?style=for-the-badge)](https://github.com/kohltastrophe/luaudocs/actions/workflows/ci.yml) [![Coverage](https://img.shields.io/codecov/c/github/kohltastrophe/luaudocs?style=for-the-badge)](https://app.codecov.io/gh/kohltastrophe/luaudocs) [![License](https://img.shields.io/github/license/kohltastrophe/luaudocs?style=for-the-badge)](LICENSE.md) [![npm](https://img.shields.io/npm/v/luaudocs?style=for-the-badge)](https://www.npmjs.com/package/luaudocs)

---

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/img/h3-notags-dark.svg"><img alt="No tags just your code" src=".github/img/h3-notags.svg"></picture>

<div align="left">

```luau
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

</div>

---

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/img/h3-types-dark.svg"><img alt="Real types linked everywhere" src=".github/img/h3-types.svg"></picture>

<a href="https://luaudocs.kohl.gg/api/Flux"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/img/entry-card-dark.svg"><img src=".github/img/entry-card.svg" width="100%" alt="Rendered LuauDocs API reference showing Flux.state and Flux.isState with linked types, badges, and source links."></picture></a>

</div>

Signatures come straight from your Luau type annotations, so you never repeat parameter or return types in `@param` and `@return` tags. Referenced types link to their definitions, `[State:Connect]` resolves to its method entry, and badges like `Yields` and `Server` come straight from your code.

---

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/img/h3-command-dark.svg"><img alt="One command for humans and agents" src=".github/img/h3-command.svg"></picture>

<div align="left">

```markdown
## Flux

- [Flux](examples/Flux/init.luau): A tiny reactive state library.
- [`Flux.State: State`](examples/Flux/State.luau): [Module]
- [`Flux.state<T>(initial: T?): State.State<T>`](examples/Flux/init.luau#L18-L20): Creates a state holding `initial`.
- [`Flux.isState(value: any): boolean`](examples/Flux/State.luau#L20-L22): [from State] Reports whether `value` is a state.
```

Run `luaudocs dev` to preview a searchable docs site with live reload, or run `luaudocs llms` to generate a compact `llms.txt` index linking every guide and public symbol to its exact `file:line` in your repository. If you're building custom tooling, `luaudocs build --model model.json` exports the full API as JSON.

</div>
</div>

---

## What else you get

LuauDocs handles the whole documentation workflow without boilerplate config or doc tags:

- **Navigation that matches your API.** The [sidebar and breadcrumbs](https://luaudocs.kohl.gg/guide/how-it-works#access-paths-not-folders) mirror how callers actually access modules (`Flux.Util.Queue`) instead of your folder layout. Project types, [external dependencies](https://luaudocs.kohl.gg/guide/configuration#source-aliases), and Roblox datatypes all link automatically.
- **Badges inferred from code.** [`Yields`, `Server`, `Client`, `Plugin`, and `Read Only`](https://luaudocs.kohl.gg/guide/overriding-with-tags#adding-badges) badges are detected from function bodies, `RunService` checks, and `table.freeze`.
- **Drop-in Moonwave support.** All [24 Moonwave tags](https://luaudocs.kohl.gg/guide/reference/tags) work as optional overrides, and `luaudocs init --from-moonwave` [migrates your existing config, guides, and assets](https://luaudocs.kohl.gg/guide/migrating-from-moonwave) in place.
- **Rich guides and agent indexes.** Write guides with [tabs, callouts, inline highlighting, and `<Frame>` embeds](https://luaudocs.kohl.gg/guide/reference/markup) that pull live entries from your API pages, and ship [`llms.txt`](https://luaudocs.kohl.gg/guide/coding-agents) plus a [JSON doc model](https://luaudocs.kohl.gg/guide/reference/doc-model).

## Quick Start

You need [Node.js](https://nodejs.org/en/download) 22.12 or newer. On first run, LuauDocs downloads, verifies, and caches the [Lute](https://github.com/luau-lang/lute) binary it uses to read Luau code.

```bash
npm i -g luaudocs
cd my-luau-library
luaudocs dev
```

Migrating from [Moonwave](https://github.com/evaera/moonwave)? Run `luaudocs init --from-moonwave` first to convert your project in place.

Continue to **[Getting Started](https://luaudocs.kohl.gg/guide/getting-started)** or browse the **[Example API](https://luaudocs.kohl.gg/api/)** built from [`examples/Flux`](https://github.com/kohltastrophe/luaudocs/tree/main/examples/Flux).

## Sponsors

LuauDocs is free and MIT-licensed. If LuauDocs is useful to you or your team, you can support its development through [GitHub Sponsors](https://github.com/sponsors/kohltastrophe) or [Ko-fi](https://ko-fi.com/kohltastrophe).

<p align="center">
  <a href="https://github.com/sponsors/kohltastrophe"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-github-light.svg" alt="GitHub Sponsors" width="390" /></picture></a><a href="https://ko-fi.com/kohltastrophe"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsor-kofi-light.svg" alt="Ko-fi" width="390" /></picture></a>
</p>

<p align="center">
  <a href="https://kohltastrophe.github.io/kohltastrophe/sponsors.svg"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-dark.svg" /><img src="https://raw.githubusercontent.com/kohltastrophe/kohltastrophe/badges/sponsors-light.svg" alt="Sponsors" /></picture></a>
</p>

## License

LuauDocs is released under the [MIT License](LICENSE.md).
