---
title: Migrating from Moonwave
description: Convert a Moonwave project, including hand-written guides and assets, in one command.
sidebar_position: 8
---

# Migrating from Moonwave

All 24 Moonwave tags keep working as [overrides](/guide/overriding-with-tags), so your existing doc comments migrate without edits. Because LuauDocs [discovers your public API automatically](/guide/how-it-works) instead of needing `@class` on every module, migrated projects often pick up pages that Moonwave skipped.

LuauDocs also infers several tags that Moonwave made you write by hand. Function bodies supply [`@yields` and realm badges](/guide/overriding-with-tags#adding-badges), `table.freeze` and `read` fields supply `@readonly` (keep `@readonly` when `read` comes from an imported type), and trailing comments in multi-line signatures replace `@param`. You can trim redundant tags whenever you like, or leave them as-is.

Convert your config, guides, and assets in one command:

```bash
luaudocs init --from-moonwave
```

## What converts automatically

`moonwave.toml` and `moonwave.json` (TOML takes precedence) map to [`luaudocs.toml`](/guide/configuration):

| Moonwave                        | LuauDocs               |
| :------------------------------ | :--------------------- |
| `gitRepoUrl`, `gitSourceBranch` | `[repo] url`, `branch` |
| `docusaurus.tagline`            | `description`          |
| `docusaurus.url` + `baseUrl`    | `[docs] url`           |
| `docusaurus.favicon`            | `[site] favicon`       |
| `navbar.title`                  | `[site] siteTitle`     |
| `navbar.logo`                   | `[site] logo`          |
| `navbar.items`                  | `[[site.nav]]`         |
| `footer.copyright`              | `[site] footer`        |
| `changelog = false`             | `[docs] changelog`     |
| `home.includeReadme`            | `[docs] includeReadme` |

If `gitRepoUrl` or `docusaurus.url` is missing, `docusaurus.organizationName` and `projectName` fill in your GitHub repo and `*.github.io` URL. Since Moonwave appends `navbar.items` to its default bar while `[[site.nav]]` replaces the whole navbar, the converter prepends explicit Guide, API, and Changelog links ahead of your custom items. Docusaurus-only build keys (`deploymentBranch`, `onBrokenLinks`, `onBrokenMarkdownLinks`, `trailingSlash`) are ignored.

Standard source folders (`src/`, `lib/`) map to `[source] entries`, and `.moonwave/static/*` copies into `public/` (including `CNAME`).

Hand-written guides under `docs/` move to `guide/`, and Markdown files under `pages/` move to the docs root:

- `.mdx` files rename to `.md`, stripping `import`/`export` statements and converting `{/* */}` comments into HTML comments.
- `/docs/...` and `.mdx` links rewrite to `/guide/...` and `.md` in both Markdown links and HTML `href`/`src` attributes. `.moonwave/static/` paths rewrite to root `/` paths.
- Code fence options convert from `title="init.lua"` and `showLineNumbers` to `[init.lua]` and `:line-numbers`.
- `sidebar_label`, `sidebar_position`, and `description` frontmatter carry over unchanged, along with `_category_.json` and `.yml` files (`label`, `position`, `collapsed`, `collapsible`). Unsupported keys like `link` or `className` show up in the migration report.
- Co-located images and assets copy as-is.
- `draft` and `unlisted` pages stay unpublished and are flagged in the migration report along with any `slug` or `id` frontmatter overrides.

`home.bannerImage` and `home.features` convert into `index.md` using [VitePress's home layout](https://vitepress.dev/reference/default-theme-home-page), including your README if `home.includeReadme` is enabled. `.moonwave/custom.css` moves to `custom.css` with common Infima variables (`--ifm-color-primary*`, `--ifm-background-color`, `[data-theme="dark"]`) mapped to VitePress equivalents (`--vp-c-brand-*`, `--vp-c-bg`, `.dark`).

Your doc comments work without changes. `--[=[ ]=]` blocks, `:::note` and `:::caution` callouts (including `:::tip[Title]`), `<Tabs>`/`<TabItem>` blocks, and `@__index` (accepted as a no-op) are all supported. See [Reference: Markup](/guide/reference/markup).

## What you port by hand

The migration report lists anything that needs a manual pass:

- **Custom components.** MDX or Docusaurus components (like `<TOCInline>`) are listed per page so you can swap them for standard Markdown.
- **Unmapped CSS variables.** Replace any remaining `--ifm-*` variables in `custom.css` with [VitePress theme variables](https://vitepress.dev/guide/extending-default-theme).
- **Blog and React pages.** `blog/` and `.js`/`.html` files under `pages/` have no VitePress equivalent.

## What has no equivalent

`classOrder`, `apiCategories`, and `autoSectionPath` aren't needed because [access paths](/guide/how-it-works#access-paths-not-folders) organize the API sidebar automatically. For guides, `sidebar_position` frontmatter and `_category_` files replace `.moonwave/sidebars.js`.
