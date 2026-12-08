# Changelog

Notable changes to LuauDocs, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [semantic versioning](https://semver.org/spec/v2.0.0.html). While the major version is 0, a minor bump may include breaking changes.

## [0.6.2] - 2026-12-08

### Fixed

- Fix outline rail, route transitions, and M3E tokens. ([09dd25d](https://github.com/kohltastrophe/luaudocs/commit/09dd25d92441d46fec6f31e77b34837ad5a44a8f))

## [0.6.1] - 2026-12-08

### Fixed

- Handle mid-transition clicks and interruptions. ([a27fda0](https://github.com/kohltastrophe/luaudocs/commit/a27fda0c49b97cc749e791eef8d4d21a3671cfba))

## [0.6.0] - 2026-12-08

### Added

- Polish M3E 1.5.0 runtime, View Transitions, and TonalSpot solver. ([734e6f2](https://github.com/kohltastrophe/luaudocs/commit/734e6f224829950de2d2ea13562cf7e01ca9044b))
- Infer project metadata and add declarative site branding. ([0c7cca8](https://github.com/kohltastrophe/luaudocs/commit/0c7cca8103c0ef4c6b5e04ebeb3b4c94343b7ffc))
- Support named entries and hide unsurfaced internal modules. ([92ca326](https://github.com/kohltastrophe/luaudocs/commit/92ca32602c8064e204d95fbe728a132f8914c1a1))
- Add single-pass check command. ([5eb9847](https://github.com/kohltastrophe/luaudocs/commit/5eb98479b9155e77dbdf04d88da5a1275f04a2cf))

### Fixed

- Ignore generated public/_headers in site gitignore. ([72172bf](https://github.com/kohltastrophe/luaudocs/commit/72172bf699baa1d39f67dc6a5d54326cbd0b2f41))

## [0.5.0] - 2026-12-07

### Added

- Add content-addressed IR caching, worker sharding, and accuracy fixes. ([e5493da](https://github.com/kohltastrophe/luaudocs/commit/e5493da79bc78ff61d0aea5df8dc586a86d4c227))
- Add parallel IR cache workers, deep doc-model validation, and 32 MB dependency cap. ([d601ecf](https://github.com/kohltastrophe/luaudocs/commit/d601ecfff96a430386a42a060e70d77c9c0e681e))
- Split VitePress site-meta, watch alias roots, and add extraNav and _headers. ([fa72d34](https://github.com/kohltastrophe/luaudocs/commit/fa72d34fd1bf50d80e6a107163995d0ff835497b))
- Emit explicit heading anchors, improve symbol resolution, and simplify llms.txt. ([cccdfdc](https://github.com/kohltastrophe/luaudocs/commit/cccdfdc50deb0e066e14eb71d894d1599479e722))
- Ship Material 3 Expressive runtime theme and API tree rows. ([72a42be](https://github.com/kohltastrophe/luaudocs/commit/72a42be2f4e2a243eece20953234cc746ff39e19))

## [0.4.0] - 2026-11-30

### Added

- Support parsing Luau declaration (.d.luau) files. ([1b47ca1](https://github.com/kohltastrophe/luaudocs/commit/1b47ca14c7004636f8bf4b7544b61b5b70311c5a))

### Fixed

- Harden strict Luau extractor, declarations, and model resolution. ([ab37656](https://github.com/kohltastrophe/luaudocs/commit/ab37656afbbc89b93917a0e473e6b77b3bf27904))
- Harden doc model caching, Markdown rendering, and accessibility. ([d6c1eff](https://github.com/kohltastrophe/luaudocs/commit/d6c1eff8e911b6149ab3538a984fd7755fda9345))
- Harden CLI, dev watcher, Moonwave import, and build scripts. ([6c80f2c](https://github.com/kohltastrophe/luaudocs/commit/6c80f2c66ce176cc32ddee3c7333d1533b255020))
- Harden scaffolded Pages workflow and refresh documentation. ([0f2d8b7](https://github.com/kohltastrophe/luaudocs/commit/0f2d8b70e0a7a3f81464f6ac87970bffb6afa085))
- Handle Windows docs.dir drive paths and directory case flips. ([59ca091](https://github.com/kohltastrophe/luaudocs/commit/59ca091df78cac9cf9d23ee6de0f40dedfa2f0bd))

## [0.3.2] - 2026-11-04

### Changed

- Release parsed CSTs after extraction. ([07d2889](https://github.com/kohltastrophe/luaudocs/commit/07d288967d34946d132f5cc85e0fb3a5f54eb338))

### Fixed

- Avoid false-positive member realms on project tables. ([976106e](https://github.com/kohltastrophe/luaudocs/commit/976106e4869d7823edec574520c8cafa1d9ef633))
- Fold literal binary expressions during surface evaluation. ([6a67952](https://github.com/kohltastrophe/luaudocs/commit/6a67952d428802d5f37e48936913ae5cb98ca66a))
- Preserve tags on respelled type aliases. ([bcff882](https://github.com/kohltastrophe/luaudocs/commit/bcff882d9ee04a7bdf2845d0d068b105f51fec09))
- Handle nested generic alias references in rendered pages. ([028147b](https://github.com/kohltastrophe/luaudocs/commit/028147badbb5be3b4a4de92e9dfb1e36f47bc70e))
- Unshallow shallow Git clones before VitePress build. ([433fb0b](https://github.com/kohltastrophe/luaudocs/commit/433fb0b72dc734ae3bb4276ee1be2066480e064b))

## [0.3.1] - 2026-10-21

### Changed

- Pin scaffolded workflows and guide commands to luaudocs@latest.

### Fixed

- Bound comment tag scanning and reject duplicate custom tags.
- Harden remote doc model fetching and VitePress link escaping.

## [0.3.0] - 2026-10-14

### Added

- Expand extractor class discovery, runtime aliases, and diagnostics.
- Add luaudocs llms, cross-site doc model linking, and rendering fixes.

### Fixed

- Stage Lute downloads via process-specific temp files.

## [0.2.0] - 2026-09-01

### Added

- Read _category_ sidecars and scope sidebar_position to siblings.
- Reload luaudocs.toml in place during dev.

### Fixed

- Highlight ancestor sidebar groups above the current page.

## [0.1.0] - 2026-08-10

### Added

- Add Luau documentation extractor, static site generator, and CLI.

[0.6.2]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.6.2
[0.6.1]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.6.1
[0.6.0]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.6.0
[0.5.0]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.5.0
[0.4.0]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.4.0
[0.3.2]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.3.2
[0.3.1]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.3.1
[0.3.0]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.3.0
[0.2.0]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.2.0
[0.1.0]: https://github.com/kohltastrophe/luaudocs/releases/tag/v0.1.0
