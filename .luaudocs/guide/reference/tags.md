---
title: Tags
description: Complete reference for all 24 Moonwave-compatible override tags in LuauDocs.
sidebar_position: 2
---

# Tags

Every tag overrides or extends what LuauDocs infers from your code, and none are required. [Overriding with Tags](/guide/overriding-with-tags) covers everyday usage. The tables below list all 24 Moonwave tags grouped into flags, placement tags, and data tags.

You can place prose before or after tags. A tag description after `--` (or `-`) continues across adjacent non-blank lines. After a blank line, or after a flag tag that takes no description, subsequent lines return to the item's main description.

## Flags

Flags take no arguments:

| Tag           | Effect                                                                          |
| :------------ | :------------------------------------------------------------------------------ |
| `@yields`     | <Badge type="warning" text="Yields" /> function may yield the calling thread.   |
| `@unreleased` | <Badge type="warning" text="Unreleased" />                                      |
| `@server`     | <Badge type="info" text="Server" class="luaudocs-server" />                     |
| `@client`     | <Badge type="info" text="Client" class="luaudocs-client" />                     |
| `@plugin`     | <Badge type="info" text="Plugin" class="luaudocs-plugin" />                     |
| `@readonly`   | <Badge type="info" text="Read Only" /> on a property.                           |
| `@private`    | <Badge type="danger" text="Private" /> even without a `_` prefix.               |
| `@ignore`     | Omits the item from the docs unconditionally.                                   |

`@server`, `@client`, and `@plugin` can be combined and always appear in that order. Because LuauDocs [infers `Yields`, realm, and `Read Only` badges from code](/guide/overriding-with-tags#adding-badges) (see [`Queue:pop`](/api/Queue#pop)), you only need these flags when static analysis can't see the behavior (or when `read` comes from an imported type). Explicit realm tags replace detected realms.

`@private` hides an item unless `[api] includePrivate = true`, while `@ignore` always drops it. Without either tag, LuauDocs follows the leading-`_` convention (keeping `export type` declarations and documented `__` metamethods public).

## Placement

Placement tags declare what a block documents when static analysis can't discover it:

| Tag                       | Effect                                                                     |
| :------------------------ | :------------------------------------------------------------------------- |
| `@class Name`             | Documents the block as a class named `Name`.                               |
| `@prop Name Type -- desc` | Documents a property (`@prop Class.name` files it under `Class`).          |
| `@type Name Type -- desc` | Documents a type declaration.                                              |
| `@function Name`          | Documents a function (`@function Class.name` files it under `Class`).      |
| `@method Name`            | Documents a method (`@method Class:name` files it under `Class`).          |
| `@interface Name`         | Documents a table shape whose fields are written as `.field Type -- desc`. |

A doc block can contain at most one placement tag. Any additional placement tag warns and is ignored.

## Data

| Tag                        | Effect                                                                       |
| :------------------------- | :--------------------------------------------------------------------------- |
| `@param name Type -- desc` | Documents a parameter (`Type` is optional and overrides the annotation).     |
| `@return Type -- desc`     | Documents a return value, matched in order.                                  |
| `@error Type -- desc`      | Documents an error the function can raise.                                   |
| `@field name Type -- desc` | Documents a field of an `@interface` or type declaration.                    |
| `@within Class`            | Files the item under `Class`.                                                |
| `@deprecated v2 -- use X`  | <Badge type="danger" text="Deprecated since v2" /> plus a warning callout ([live](/api/State#destroy)). |
| `@since 1.2.0`             | <Badge type="tip" text="since 1.2.0" /> ([live](/api/Queue#push))            |
| `@tag name`                | <Badge type="info" text="name" /> custom badge.                              |
| `@external Name URL`       | Maps an external type name to its documentation URL site-wide.               |

In [multi-line signatures](/guide/overriding-with-tags#describing-parameters-and-returns), trailing `--` comments document parameters without `@param` (when both exist, `@param` overrides field by field). `@external` applies across the entire site wherever `Name` appears in a signature or `[Name]` reference.

## Type names written in tags

Type names inside tags (`@prop x Widget`, `@return Widget`, `.field Widget`) resolve in the current module's scope. LuauDocs checks types declared in that module along with any classes or modules it requires. Required modules resolve whether they're bound to a local variable or stored on a table field:

```luau
local _K = {
	Flux = require(script.Flux), -- no local binding, and `.Flux Flux` still links
}
```

Any name the module neither declares nor requires stays unlinked unless you register it with `@external` or qualify it through a required module (`Util.Logger`).

## Ignored tags

`@__index` is accepted and ignored for Moonwave compatibility, since LuauDocs [discovers class implementation tables automatically](/guide/how-it-works#what-the-extractor-understands). Unknown `@words` (like social handles or email addresses) stay in prose untouched.
