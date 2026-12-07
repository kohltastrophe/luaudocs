---
title: Deploying
description: Publish your documentation site to GitHub Pages or Cloudflare Pages with base paths and custom domains.
sidebar_position: 6
---

# Deploying

`luaudocs build` writes a static site to `.luaudocs/.vitepress/dist` that any static host can serve. `luaudocs init` sets up [GitHub Pages](#github-pages) for you, and [Cloudflare Pages](#cloudflare-pages) builds straight from your repository.

## GitHub Pages

[`luaudocs init`](/guide/reference/cli) creates `.github/workflows/docs.yml` (unless one already exists) with paths matching your `[docs] dir`:

::: code-group

```yaml [.github/workflows/docs.yml]
name: Docs
on:
  push:
    branches: "main"
permissions:
  contents: read
  pages: write
  id-token: write
concurrency:
  group: pages
  cancel-in-progress: false
jobs:
  publish:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: "22" }
      - id: luaudocs
        env:
          LUAUDOCS_VERSION: ${{ vars.LUAUDOCS_VERSION }}
        run: echo "version=$(npm view "luaudocs@${LUAUDOCS_VERSION:-latest}" version)" >> "$GITHUB_OUTPUT"
      - uses: actions/cache@v6
        with:
          path: |
            ~/.npm
            ~/.cache/luaudocs
            .luaudocs/node_modules
          key: ${{ runner.os }}-luaudocs-${{ steps.luaudocs.outputs.version }}
      - id: pages
        uses: actions/configure-pages@v6
      - env:
          LUAUDOCS_VERSION: ${{ vars.LUAUDOCS_VERSION }}
          PAGES_BASE_URL: ${{ steps.pages.outputs.base_url }}
        run: npx --yes "luaudocs@${LUAUDOCS_VERSION:-latest}" build --url "$PAGES_BASE_URL" # [!code highlight]
      - uses: actions/upload-pages-artifact@v5
        with: { path: ".luaudocs/.vitepress/dist" }
      - id: deployment
        uses: actions/deploy-pages@v5
```

:::

::: warning Required repository setting
In your GitHub repository settings, set **Pages → Source** to **GitHub Actions**. This workflow deploys directly without a `gh-pages` branch.
:::

You don't need to commit `luaudocs.toml` or `.luaudocs/` to deploy. The runner uses the same [defaults](/guide/getting-started#your-first-site) you get locally, and any files you do commit override them.

Node is the only prerequisite. `build` installs the pinned VitePress dependency inside `.luaudocs/` when needed, and `actions/cache` keeps npm packages and the Lute binary warm between runs.

- **`--url`** passes the live Pages URL from `configure-pages` (overriding `[docs] url`), so both project-page subpaths and custom domains work automatically.
- **`LUAUDOCS_VERSION`** defaults to `latest` so `npx` picks up new releases instead of an older cached copy. Set a `LUAUDOCS_VERSION` repository variable (for example, `0.4.0`) to pin a specific release across the cache key and build step.

## Cloudflare Pages

Cloudflare Pages builds straight from your Git repository with no workflow file. Under **Workers & Pages** in the Cloudflare dashboard, connect your repo with these settings:

| Setting                | Value                       |
| :--------------------- | :-------------------------- |
| Framework preset       | None                        |
| Build command          | `npx luaudocs@latest build` |
| Build output directory | `.luaudocs/.vitepress/dist` |
| Environment variable   | `NODE_VERSION` = `22`       |

Pushes to the production branch deploy to `<project>.pages.dev`, and other branches get preview URLs.

- **`NODE_VERSION=22`** makes sure the build image runs Node 22.12+.
- **Set the site URL.** Add `[docs] url` ([examples below](#base-path-vs-custom-domain)) or pass `--url https://<project>.pages.dev` in the build command so Cloudflare builds include `sitemap.xml`.
- **Turn off preview deployments if you don't want them.** Preview builds run on pull requests and non-production branches (like release PRs or badge branches). Disable them under **Settings > Builds > Branch control** to build only pushes to production.
- **Delete `.github/workflows/docs.yml`** if `init` created one, so pushes don't also trigger a GitHub Pages build.

To let browsers cache VitePress's hashed `/assets/*` files long-term on Cloudflare Pages, add `.luaudocs/public/_headers`:

::: code-group

```txt [.luaudocs/public/_headers]
/assets/*
  Cache-Control: public, max-age=31536000, immutable
```

:::

## Other CI

On any other CI provider, run `luaudocs build` and publish `.luaudocs/.vitepress/dist`:

- **Fail on warnings with `--strict`.** Combine `luaudocs build --emit-only --strict` for a fast PR check that validates extraction and links without running VitePress ([all diagnostic codes](/guide/reference/diagnostics)).
- **Use a different package manager.** Run `luaudocs build --emit-only` first to generate `.luaudocs/package.json`, install dependencies in `.luaudocs/` with pnpm or Bun, and then run `luaudocs build` (it skips `npm install` once VitePress is present).
- **Cache Lute.** Cache [`~/.cache/luaudocs`](/guide/reference/troubleshooting#could-not-download-lute) to skip downloading Lute on cold runners, or set `LUAUDOCS_LUTE` in offline environments.

## Base path vs. custom domain

The GitHub Pages workflow handles both automatically through `--url`. Anywhere else, set `[docs] url` in `luaudocs.toml`:

::: code-group

```toml [Project pages]
# user.github.io/repo/ becomes the site base so assets and links resolve
[docs]
url = "https://user.github.io/repo/"
```

```toml [Custom domain]
# enter the domain in the repository's Pages settings and point a DNS CNAME at user.github.io
[docs]
url = "https://docs.example.com"
```

```toml [Cloudflare Pages]
# Pages serves from the root of its domain, with no path
[docs]
url = "https://my-project.pages.dev"
```

:::

GitHub Actions Pages deployments don't need a `public/CNAME` file. Configure your custom domain directly in the repository's Pages settings.
