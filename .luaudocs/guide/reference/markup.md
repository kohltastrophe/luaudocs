---
title: Markup
description: Admonitions, tabs, frames, badges, and inline highlighting in doc comments and guide pages.
sidebar_position: 3
---

# Markup

Everything on this page works the same way in doc comments and hand-written guide pages.

## Admonitions

Use `:::` containers with an optional title after the kind:

```markdown
::: tip Worth knowing
The title is optional. Without one, the container uses its kind as the label.
:::
```

renders as:

::: tip Worth knowing
The title is optional. Without one, the container uses its kind as the label.
:::

Supported kinds are `info`, `tip`, `warning`, `danger`, and `details` (a collapsible block). LuauDocs converts Docusaurus spellings (`:::note`, `:::caution`, and `:::tip[Title]`) automatically.

## Tabs

`<Tabs>` and `<TabItem>` turn into VitePress tab strips. Each tab's title comes from `label` (or `value`), and the first tab is active unless another sets `default`. Tabs can hold both prose and code, and common tool names or filenames like `npm` or `wally.toml` display their icon automatically:

````mdx
<Tabs>
<TabItem label="Wally">

Add it to your `wally.toml`:

```toml
widget = "user/widget@1.0.0"
```

</TabItem>
<TabItem label="Manual">

Copy the files into your project.

</TabItem>
</Tabs>
````

renders as:

<Tabs>
<TabItem label="Wally">

Add it to your `wally.toml`:

```toml
widget = "user/widget@1.0.0"
```

</TabItem>
<TabItem label="Manual">

Copy the files into your project.

</TabItem>
</Tabs>

When every tab is a single code block, VitePress's `::: code-group` is more concise. See [Getting Started](/guide/getting-started#install).

## Frames

`<Frame>` wraps embedded output (like a snippet from a generated `/api/` page) in a tinted card with an optional label pill:

```mdx
<Frame label="Generated reference" link="/api/Queue#new">

Any Markdown content, including an include pulling from one of your generated API pages.

</Frame>
```

renders as:

<Frame label="Generated reference" link="/api/Queue#new">

<!--@include: @/api/Queue.md#new-->

</Frame>

| Attribute | Effect                                                                              |
| :-------- | :---------------------------------------------------------------------------------- |
| `label`   | Pill caption at the top of the frame (omitted when unset).                          |
| `link`    | Turns `label` into a link with a trailing arrow (requires `label`).                 |

Place `<Frame>` and `</Frame>` on their own lines. Frames don't nest. Headings inside a frame are excluded from the "On this page" outline and don't get permalinks of their own.

### Embedding a generated page

The frame above uses a VitePress [file inclusion](https://vitepress.dev/guide/markdown#markdown-file-inclusion) (`@/api/Queue.md#new`) to embed a single region from a generated API page.

Every generated page defines regions for each member (`#new`), each section (`#properties`, `#types`), and the full module (`#queue`), while `/api/index.md` defines `#reference` for the access tree ([How It Works](/guide/how-it-works#access-paths-not-folders)). Missing region names fail the build so stale includes never render empty frames.

## Badges

`<Badge>` is VitePress's built-in badge component (`type` is `info`, `tip`, `warning`, or `danger`, and `text` sets the label). Pass `class="luaudocs-server"`, `luaudocs-client`, or `luaudocs-plugin` for realm colors:

```markdown
Reads the live registry <Badge type="info" text="Server" class="luaudocs-server" />, and is still <Badge type="warning" text="Unreleased" />.
```

renders as:

Reads the live registry <Badge type="info" text="Server" class="luaudocs-server" />, and is still <Badge type="warning" text="Unreleased" />.

In doc comments, prefer [badge tags](/guide/reference/tags#flags) (`@since`, `@unreleased`, `@tag`) so heading badges stay in a consistent order. Use `<Badge>` for inline prose or guide pages. On headings, always write the self-closing form (`### Connect <Badge text="new" />`) so the badge text stays out of the heading's URL anchor.

## Code highlighting

Fenced ` ```luau ` blocks and unlabeled code fences highlight as Luau automatically. To highlight inline code spans, append `{luau}` (or `{lua}`):

```markdown
Call `Flux.state(0)`{luau} to create a signal.
```

Renders as: Call `Flux.state(0)`{luau} to create a signal. Other `{...}` suffixes pass through to VitePress's attribute syntax (`{#id}`, `{.class}`).
