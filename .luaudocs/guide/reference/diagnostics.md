---
title: Diagnostics
description: Every diagnostic code LuauDocs emits and how each severity affects your build.
sidebar_position: 4
---

# Diagnostics

LuauDocs reports unresolved references and malformed tags instead of failing silently:

```
src/Widget.luau:42: warning[orphaned-within]: @within Panel: no class or module with that name
```

Run `luaudocs build --emit-only` to check all diagnostics without running VitePress, or add `--strict` to fail the build on warnings.

Source diagnostics include a file, line number, and code. Site-wide warnings from rendering and file sync don't point to a single source line, and they also fail builds under `--strict`.

## Severity levels

- **`error`**: fails the build. Valid pages are still written and existing navigation stays intact, but cleanup and VitePress are skipped and the CLI exits nonzero.
- **`warning`**: printed to `stderr`. Exits nonzero only under `--strict`.
- **`info`**: printed dimmed. Never fails the build, even under `--strict`.

## Errors

| Code             | What it means and how to fix it                                                                                                                          |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse-error`    | A module couldn't be read or parsed. Fix the Luau syntax error or check that the file still exists.                                                      |
| `extract-failed` | LuauDocs hit an internal error while analyzing a module. Please [open an issue](https://github.com/kohltastrophe/luaudocs/issues) with the file.         |

## Warnings

| Code                     | What it means and how to fix it                                                                                                                                                                                                                                                                |
| :----------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `require-unresolved`     | A public `require` couldn't be resolved (missing file, unknown `.luaurc` alias, path outside the project, or a dynamic top-level require like `M.Sub = require(target)`). Fix the path, add the alias in `.luaurc` or [`[source.aliases]`](/guide/configuration#source-aliases), or declare it with tags. Dynamic helper parameters inside functions (`return require(mod)`) don't warn, and `@lute`/`@lune` aliases are built in. |
| `orphaned-within`        | `@within Name` doesn't match any known class or module. Check the spelling or declare `@class Name`.                                                                                                                                                                                           |
| `duplicate-within`       | Two members ended up with the same name after `@within` moved them. Rename one or remove the duplicate tag.                                                                                                                                                                                    |
| `duplicate-class`        | Two blocks in one module declare `@class` with the same name. The second is dropped; remove the duplicate block (see also [Info](#info)).                                                                                                                                                      |
| `duplicate-external`     | Two `@external` tags register the same name. The first wins; remove the extra tag.                                                                                                                                                                                                             |
| `duplicate-type`         | A type name is declared more than once in one module. The exported (or first) declaration wins; rename or remove the duplicate.                                                                                                                                                                |
| `param-mismatch`         | `@param name` doesn't match any parameter in the function signature. Match the parameter name in your signature.                                                                                                                                                                               |
| `return-count-mismatch`  | There are more `@return` tags than return values in the function signature. Remove the extra tag or update the return type.                                                                                                                                                                    |
| `duplicate-member`       | Two definitions share the same member name in one module or class. The second is dropped; rename one or hide it with `@ignore`.                                                                                                                                                                |
| `malformed-tag`          | A tag that expects a name or URL is missing it (such as a bare `@param`). Add the required argument.                                                                                                                                                                                           |
| `unknown-tag-arg`        | A flag tag like `@yields` received an unexpected argument. Remove the extra text after the tag.                                                                                                                                                                                                |
| `duplicate-placing-tag`  | One doc block has multiple placement tags (such as `@class` and `@prop`). Only the first applies; keep one per block.                                                                                                                                                                          |
| `undocumented`           | A public member, class, or exported type has no doc comment (emitted when [`[api] reportUndocumented`](/guide/configuration) is enabled). Add a doc comment or mark it `@private`/`@ignore`.                                                                                                   |

## Info

| Code                     | What it means and how to fix it                                                                                                                                                                                                                    |
| :----------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `surface-opaque`         | LuauDocs couldn't trace a module's `return` to a table. Return the table directly or use `@class`/`@within`. See [Nothing was generated](/guide/reference/troubleshooting#nothing-was-generated).                                                  |
| `orphaned-doc-block`     | A doc comment containing tags (`@param`, `@within`) isn't attached to any statement. Move it right above its target (plain prose comments don't trigger this).                                                                                    |
| `unresolved-reexport`    | A re-export points to a symbol that isn't documented in its source module. Check that the symbol is public in the target module.                                                                                                                   |
| `require-nonmodule`      | A public `require` points to a Folder or non-module path (`script.Parent.Assets`), so there's no module script to follow.                                                                                                                          |
| `duplicate-class`        | A standalone `@class` matches an existing class; members targeting that name merge into it.                                                                                                                                                        |
| `ignored-tag`            | `@__index` was accepted for Moonwave compatibility and ignored. Safe to remove.                                                                                                                                                                    |
| `unreached-types`        | An unexposed module (like an internal `types.luau`) exports types never used in any public signature. Add the module to `[source] entries`, move the types with `@within`, or re-export them (`export type Hook = types.Hook`).                    |

## Renderer warnings

Prefixed with `renderer:`:

| Message                                            | What it means and how to fix it                                                                                                                                                                        |
| :------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page name collision`                              | Two modules share the same page slug. LuauDocs gives the second a numbered slug and a qualified title (`Defaults (Flux)`); rename one module if you want cleaner URLs.                                |
| `ambiguous reference name dropped from link table` | A `[Ref]` name matches two targets of equal priority (modules outrank same-named types without warning). Qualify the reference (`[Module.State]`) to link it.                                          |
| `aliases.<name>: could not load its doc model`     | A [`[source.aliases]`](/guide/configuration#source-aliases) `model` URL or path couldn't be loaded, so links fall back to module pages. Check the URL/path or network access. Counts toward `--strict`. |

## Site-sync warnings

Emitted while updating generated site files (all count toward `--strict`):

| Message                                                                                          | What it means and how to fix it                                                                                                         |
| :----------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `[docs] changelog is enabled but CHANGELOG.md was not found`                                     | Add a `CHANGELOG.md` at the repo root, or set `[docs] changelog = false`.                                                               |
| `[docs] includeReadme is enabled but README.md was not found`                                    | Add a `README.md` at the repo root, or remove `[docs] includeReadme = true`.                                                            |
| `index.md includes .vitepress/generated/readme.md, which only [docs] includeReadme = true keeps` | Set `[docs] includeReadme = true` in `luaudocs.toml`, or remove the include from `index.md`.                                            |
| `README.md links …, which the generated site does not serve`                                     | Set `[repo] url` so LuauDocs can rewrite relative links to GitHub, or update the link in `README.md` to point to a docs page.           |
