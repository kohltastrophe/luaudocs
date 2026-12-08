---
title: CLI
description: Every luaudocs command and flag.
sidebar_position: 1
---

# CLI

| Command                                                                             | Purpose                                                      |
| :---------------------------------------------------------------------------------- | :----------------------------------------------------------- |
| `luaudocs init [dir] [--force] [--from-moonwave] [--title <t>] [--description <d>]` | Create `luaudocs.toml` and starter site pages                |
| `luaudocs build [dir] [--emit-only] [--strict] [--url <url>] [--model <file>]`      | Build the static site (skips VitePress on extraction errors) |
| `luaudocs check [dir] [--url <url>] [--no-llms] [--out <file>]`                     | Run strict extraction and `llms.txt` check in one pass       |
| `luaudocs dev [dir] [-- <vitepress args>]`                                          | Watch your files and serve a live preview                    |
| `luaudocs llms [dir] [--out <file>] [--check]`                                      | Write a root `llms.txt` index for coding agents              |

`dir` defaults to `.`. Pass `-h` or `--help` to print this summary, and `-v` or `--version` for the installed version.

## Flags

- **`--emit-only`** (`build`): writes the generated site files (`api/`, `.vitepress/`, `public/llms*.txt`, `public/docmodel.json`) and stops before installing dependencies or running VitePress.
- **`--strict`** (`build`): fails the build on any warning. Pair with `--emit-only` for a fast CI check ([Deploying](/guide/deploying#other-ci)).
- **`--url`** (`build`, `check`): overrides `[docs] url` for one run ([GitHub Pages workflow](/guide/deploying#github-pages)).
- **`--model <file>`** (`build`): exports the [doc model](/guide/reference/doc-model) JSON to `<file>`. Add `--emit-only` to skip the site build.
- **`--no-llms`** (`check`): skips checking root `llms.txt` and only verifies strict extraction/rendering.
- **`--out <file>`** (`llms`, `check`): writes or checks the agent index at `<file>` instead of `./llms.txt` and adjusts relative links ([Coding Agents](/guide/coding-agents#where-it-lives)).
- **`--check`** (`llms`): exits `1` without writing if the committed file is missing, stale, or hits extraction errors.
- **`--from-moonwave`** (`init`): migrates an existing Moonwave project in place ([Migrating from Moonwave](/guide/migrating-from-moonwave)).
- **`--force`** (`init`): overwrites existing starter files (`luaudocs.toml`, `index.md`, `custom.css`).
- **`--title`**, **`--description`** (`init`): pre-fill those keys in `luaudocs.toml`.
- **`--`** (`dev`): forwards remaining flags to `vitepress dev` (`luaudocs dev -- --port 4000 --open`).

## What `dev` watches

`dev` rebuilds automatically when you edit Luau sources, root project files (`CHANGELOG.md`, `README.md`, your Rojo project file, `.luaurc`), anything under `.luaudocs/`, or `luaudocs.toml`. If an edit to `luaudocs.toml` has an error, `dev` logs it and keeps serving the last valid config. Only changing `[docs] dir` stops the dev server.

## Exit codes

- **`0`**: success.
- **`1`**: build, `--check`, or diagnostic failure (extraction errors, warnings under `--strict`, stale `llms.txt`, or subprocess failure).
- **`2`**: CLI usage or configuration error.

## Environment

- **`LUAUDOCS_LUTE`**: path to a custom [Lute](https://github.com/luau-lang/lute) binary, bypassing the pinned download ([Troubleshooting](/guide/reference/troubleshooting#could-not-download-lute)).
