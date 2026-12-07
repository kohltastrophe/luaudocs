---
title: Troubleshooting
description: Fix environment and build failures that occur outside source-level diagnostics.
sidebar_position: 6
---

# Troubleshooting

[Diagnostics](/guide/reference/diagnostics) covers source-level warnings and errors with file locations. This page covers setup and build issues.

## `could not download Lute`

On first run, LuauDocs downloads a pinned [Lute](https://github.com/luau-lang/lute) binary from GitHub Releases and caches it in `~/.cache/luaudocs` (`$XDG_CACHE_HOME/luaudocs`, `~/Library/Caches/luaudocs` on macOS, or `%LOCALAPPDATA%\luaudocs` on Windows).

If a proxy or offline environment blocks the download (or causes a `checksum mismatch`), install Lute manually and point `LUAUDOCS_LUTE` at the binary.

## `there is no prebuilt binary for <platform>`

Prebuilt Lute binaries cover Linux (`x86_64`, `aarch64`), macOS (`aarch64`), and Windows (`x86_64`). On other platforms (Intel macOS, musl Linux, BSD), [build Lute from source](https://github.com/luau-lang/lute) and either add it to `PATH` or set `LUAUDOCS_LUTE` to its path.

## Nothing was generated

If `.luaudocs/api/` is empty, check the build output for [`surface-opaque`](/guide/reference/diagnostics#info). That notice means LuauDocs couldn't trace your module's `return` to a table. Return the table directly, or declare containers with [`@class` and `@within`](/guide/overriding-with-tags#moving-a-member-somewhere-else). Also verify `[source] entries` points at your module roots and isn't `[]` ([guide-only mode](/guide/configuration#guide-only-sites)).

## Files in `api/` or `.vitepress/` disappeared {#a-file-i-put-in-api-or-vitepress-disappeared}

Both folders are [generated on every build](/guide/configuration#which-files-are-yours). Put site settings in `luaudocs.toml`, custom styles in [`custom.css`](/guide/configuration#styling), and hand-written pages under `guide/` or at the top level of `.luaudocs/`.

## `vitepress is not installed in .luaudocs`

`build` and `dev` run `npm install` inside `.luaudocs/` automatically when VitePress is missing. This error means `npm install` exited with `0` but Node still can't resolve VitePress from `.luaudocs/` (often due to a read-only mount or custom npm prefix). Run `npm install --prefix .luaudocs` directly to see what npm did.

## Still stuck

Run `luaudocs build --emit-only` to see the full diagnostic list and the generated Markdown in `.luaudocs/api/`. Include that output and a minimal `.luau` repro when you open an [issue](https://github.com/kohltastrophe/luaudocs/issues).
