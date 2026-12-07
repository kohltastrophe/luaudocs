---
title: Overriding with Tags
description: Override inferred types, placement, visibility, and badges with Moonwave-compatible tags.
sidebar_position: 4
---

# Overriding with Tags

Tags in LuauDocs are optional overrides. Reach for one only when your code doesn't already express what you want documented. This page covers the tags you'll use most often; see [Reference: Tags](/guide/reference/tags) for all 24 Moonwave-compatible tags.

You can write prose above or below tags in the same comment block.

## Describing parameters and returns

Your function signature already supplies parameter and return types, so `@param`, `@return`, and `@error` focus on explaining what each value means:

```luau
--[[
Sends a request and waits for the response.

@param url -- where to send it
@param retries -- attempts after the first (defaults to 3)
@return -- the decoded body
@error Timeout -- raised when the server does not answer in time
]]
function Http.get(url: string, retries: number?): Body
```

Adding a type (`@param url string -- ...` or `@return Body -- ...`) overrides the annotated type in the rendered signature. `@return` tags match return values in order. If a `@param` name doesn't match the signature or you list extra `@return` tags, LuauDocs [logs a warning](/guide/reference/diagnostics#warnings).

In multi-line signatures, trailing `--` comments document parameters without needing `@param`:

```luau
function Http.get(
	url: string, -- where to send it
	retries: number? -- attempts after the first (defaults to 3)
): Body
```

If you use both, `@param` overrides the trailing comment field by field. A type-only `@param retries number` swaps the type while keeping the trailing description.

## Moving a member {#moving-a-member-somewhere-else}

Use `@within` to place a member or type on a different class or module page:

```luau
--[[
Formats a duration for display.

@within Timer
]]
local function formatDuration(seconds: number): string
```

When static analysis can't discover a class or member on its own, declare it with `@class Name`, `@prop`, `@function`, `@method`, `@type`, or `@interface` (see [Reference: Tags](/guide/reference/tags#placement)). Put at most one placement tag in a doc block; duplicates warn and get ignored. `@within` works alongside any placement tag.

## Hiding members {#hiding-things}

```luau
--[[ @ignore ]]
function M.experimentalThing() end
```

- **`@ignore`** removes the item from the docs completely.
- **`@private`** marks the item private (hidden by default, or shown with a badge when `[api] includePrivate = true`), overriding the [leading-underscore rule](/guide/how-it-works#private-members).

## Adding badges

LuauDocs detects common behavioral badges from your code automatically:

- <Badge type="warning" text="Yields" /> when a function calls `task.wait`, `signal:Wait()`, a yielding engine method, or another yielding function across modules.
- <Badge type="info" text="Server" class="luaudocs-server" />, <Badge type="info" text="Client" class="luaudocs-client" />, or <Badge type="info" text="Plugin" class="luaudocs-plugin" /> when code uses realm-specific remotes, services, Studio APIs, the `plugin` global, or a realm check (`RunService:IsServer() and ...`).
- <Badge type="info" text="Read Only" /> when a table is passed to `table.freeze` or a field is marked `read` on the table's own type (add `@readonly` when `read` comes from an imported type).

In `examples/Flux/Util/Queue.luau`, `push` sets `@since`, while `pop` gets its `Yields` badge automatically from `task.wait()`:

```luau [examples/Flux/Util/Queue.luau]
--[[
Adds `item` to the back of the queue.

@since 1.1.0
]]
function Queue:push(item: any)
	table.insert(self.items, item)
end

--[[ Removes the front item and returns it, waiting when the queue is empty. ]]
function Queue:pop(): any
	while #self.items == 0 do
		task.wait()
	end
	return table.remove(self.items, 1)
end
```

<Frame label="Generated reference" link="/api/Queue#methods">

<!--@include: @/api/Queue.md#methods-->

</Frame>

Add `@yields`, `@server`, `@client`, or `@plugin` when static analysis can't see the behavior. Explicit realm tags replace detected realms. Use `@unreleased` and `@since` for version notes, and `@tag name` for custom badges. Badges always appear in a consistent order.

`@deprecated` adds both a badge on the heading and a warning callout, like on `State:Destroy` (`@deprecated 2.0 -- states are collected once nothing references them`):

<Frame label="Generated reference" link="/api/State#destroy">

<!--@include: @/api/State.md#destroy-->

</Frame>

## All tags

See [Reference: Tags](/guide/reference/tags) for the complete tag table (including `@external` and `@field`) and multi-line tag description rules.
