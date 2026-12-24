---
tags:
  - flownet
  - runtime
  - node
  - bun
  - migrate
  - commonjs

summary: |
  The legacy Node.js/Rollup runtime has been removed; Flownet supports Bun and Rust only.
  `fnode migrate` (for a node project) and `fnet migrate` (for a flow project) rewrite an
  older project's `runtime.type: node` (or omitted runtime) to `runtime.type: bun`, verify
  that it builds cleanly on Bun, and update the project file in place.

queries:
  # Questions
  - "How do I move a Flownet project from the node runtime to bun?"
  - "Why does my build say Unsupported runtime type 'node'?"
  - "What does fnode migrate do?"
  - "Does a package others require() keep working on bun?"

  # Noun/keyword phrases
  - "fnode migrate"
  - "fnet migrate"
  - "Unsupported runtime type 'node'"

  # Imperative/task forms
  - "Migrate a node project to bun"
  - "Update fnode.yml from node runtime to bun"
---

# Move a project from the node runtime to bun

Flownet supports **Bun** and **Rust** only — the legacy Node.js/Rollup runtime has been removed.

- Projects without a `runtime.type` line now default to `bun`.
- Projects with `runtime.type: node` fail at build time (`Unsupported runtime type 'node'. Supported: bun, rust.`) with a hint to run `fnode migrate` or `fnet migrate`.
- Disabling-only values for removed Node/Rollup-only keys under `features:` (such as `iife: false`, `terser: false`, or `rollup: { iife: false }`) are accepted silently; values that ask for a removed feature emit a warning (`Ignored Node/Rollup-only feature(s): ...`) and the Bun build continues.

## Move it

In the project's folder:

```bash
fnode migrate --dry-run    # a node; fnet migrate for a flow project
fnode migrate              # verifies the Bun build, updates the project file, keeps CJS by default
fnode migrate --no-cjs     # omit s::cjs: true if callers do not use require()
```

`migrate` copies the project to a temporary directory, rewrites `runtime.type` to `bun` (and adds `s::cjs: true` unless the project already says `cjs: false` or you pass `--no-cjs`), and runs a Bun build first. Your project file is updated only if the Bun build succeeds (and left untouched on `--dry-run`). `--yes` is still accepted for existing scripts.

## It also writes paths from the project root

`migrate` rewrites old flat-workspace `../` paths in `copy:`, `dependencies:`, and inline or
standalone `$play` / `$meta.play` `write.file` entries before running its test build on Bun,
so a `runtime: node` project with old paths migrates in one pass (and stays untouched on
`--dry-run` or if the test build fails). It also prints a read-only list of flat
`.workspace/<entry>` references, single-level quoted `../x` source paths (`../../x`), removed
`fnode node`/`npm`/`npx` commands, and `fnode bun test` globs/paths (`fnode bun test ../../tests`).
See `from-which-folder-are-the-paths-of-a-project-file-read.md`.

## CommonJS: who require()s the package

Bun builds an ES module library by default. To keep the CommonJS surface that the removed Node runtime used to emit, `migrate` adds `s::cjs: true` by default unless the project already says `cjs: false` or you pass `--no-cjs` (`build-a-project-as-commonjs.md`).

## What it edits

Only the lines it needs, so the file's comments and order stay intact:

- `s::runtime.type: node` (or `runtime: type: node`) becomes `bun` in place;
- with no runtime said, `s::runtime.type: bun` goes first under `features:`;
- `s::cjs: true` is added by default (unless `cjs: false` is already set or `--no-cjs` is passed); with `--cjs`, an existing `cjs: false` becomes `true`; with `--no-cjs`, an existing `cjs: true` becomes `false`.

A tagged runtime (`t::rs::s::runtime.type: rust`) and commented lines are left alone. A Rust project stays on Rust: only its old paths are rewritten, and without any `migrate` says so and ends with 1; a project already declaring `runtime.type: bun` reports that it is already on Bun.

## After it

Run `fnode build` / `fnet build`, verify your tests, and publish a new version.
