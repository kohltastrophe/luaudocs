---
title: Writing Doc Comments
description: Write prose descriptions and automatic symbol cross-references for your Luau API.
sidebar_position: 3
---

# Writing Doc Comments

Because LuauDocs pulls exports, signatures, and types straight from your code, your doc comments only need to explain what an item does.

## Comment styles

Place a comment block directly above a definition. All three styles work the same way:

::: code-group

```luau [Block]
--[[
Creates a state holding `initial`.
See [State:Connect] for reacting to changes.
]]
function Flux.state<T>(initial: T?): State.State<T>
```

```luau [Triple dash]
--- Creates a state holding `initial`.
--- See [State:Connect] for reacting to changes.
function Flux.state<T>(initial: T?): State.State<T>
```

```luau [Long bracket]
--[=[
Creates a state holding `initial`.
Prose here can contain [[ and ]] freely.
]=]
function Flux.state<T>(initial: T?): State.State<T>
```

:::

Descriptions use Markdown (lists, links, fenced code, and emphasis), and [tags](/guide/overriding-with-tags) are optional. Multiple paragraphs render as separate paragraphs:

```luau [examples/Flux/State.luau]
--[[
Runs `callback` whenever the value changes.

Returns a function that disconnects the listener again.
]]
function State:Connect(callback: (any) -> ()): () -> ()
```

<Frame label="Generated reference" link="/api/State#connect">

<!--@include: @/api/State.md#connect-->

</Frame>

## Documenting fields

Document table or type fields with either a preceding doc comment or a trailing comment on the same line:

```luau
export type Options = {
	--[[ How long to wait before giving up. ]]
	timeout: number,
	retries: number, -- how many attempts after the first
}
```

On table-literal members, field prose supports full Markdown, including [symbol links](#references-that-link-themselves). On type declarations, field descriptions appear inside the type's code block as `-- comment` lines with inline formatting stripped, so keep type-field notes brief.

## Documenting a module {#documenting-the-module-itself}

Place a doc comment above the returned table's definition (or at the top of the file before the first statement) to write the introduction for that module's page:

```luau
--[[
A tiny reactive state library.
]]
local Flux = {}
```

That comment appears at the top of [the Flux page](/api/Flux). A [`@class`](/guide/overriding-with-tags#moving-a-member-somewhere-else) comment works the same way for tag-declared classes.

## Linking to symbols {#references-that-link-themselves}

Wrap any symbol name in square brackets to link it automatically:

| You write         | Links to                                |
| :---------------- | :-------------------------------------- |
| `[Class]`         | that class or module's page             |
| `[Class.member]`  | the member's heading on that page       |
| `[Class:method]`  | the method's heading on that page       |
| `[CFrame]`        | Roblox Creator Documentation            |

Unqualified names check your project first (with modules outranking same-named types), then [`@external`](/guide/reference/tags#data) entries, and finally Roblox engine types. Dotted and colon forms (`[Class.member]`, `[Class:method]`) resolve only within your project.

If a bracketed name doesn't match anything, it stays plain `[OldName]` text instead of producing a broken link. When a name matches two different targets (such as two modules named `Defaults`), LuauDocs leaves it unlinked and logs an [`ambiguous-ref` warning](/guide/reference/diagnostics#renderer-warnings). Add a qualifier like `[Module.State]` to pick the right one.

## Rich markup

Doc comments support the same markup as guide pages: [callouts](/guide/reference/markup#admonitions), [tabs](/guide/reference/markup#tabs), [frames](/guide/reference/markup#frames), [badges](/guide/reference/markup#badges), and [inline `{luau}` highlighting](/guide/reference/markup#code-highlighting). See [Overriding with Tags](/guide/overriding-with-tags) when you need to adjust inferred signatures or placement.
