---
tags:
  - flownet
  - typescript
  - bun
  - rust
  - check
  - cli
  - configuration

summary: |
  How to type check a Flownet node or flow project with `fnode check`, `fnet check`, or opt-in
  `features.check: true` (using `bun check` on Bun 1.5.0+ and `cargo check` on Rust), including
  the `// @ts-check` requirement for JavaScript files, `@types/bun` workspace installation,
  build ordering, and why `.d.ts` generation stays on `tsc`.

queries:
  # Questions
  - "How do I type check a Flownet node or flow?"
  - "What does fnode check or fnet check do?"
  - "How does features.check work in fnode.yml or fnet.yml?"
  - "Why did bun check print No type errors in a plain JavaScript project?"
  - "Does Flownet still use tsc for .d.ts files?"
  - "Which Bun version is required for fnode check?"

  # Noun/keyword phrases
  - "fnode check"
  - "fnet check"
  - "features.check"
  - "bun check Flownet"
  - "cargo check Flownet"
  - "@types/bun workspace"

  # Imperative/task forms
  - "Enable type checking during fnode build"
  - "Type check a TypeScript or @ts-check JavaScript node"
  - "Run cargo check on a Rust node or flow"
---

# Type check a project (`fnode check` / `fnet check`)

> **Important (plain JavaScript):** On the Bun runtime, `bun check` checks TypeScript files (`.ts` / `.tsx`) and JavaScript files that opt in with `// @ts-check`. A plain `.js` file **without** `// @ts-check` is **not** type-checked, even though `bun check` still prints `No type errors in N files`. Add `// @ts-check` at the top of a `.js` file (with JSDoc types) or write the file in TypeScript.

## Run on demand

After building a project:

```bash
fnode check
fnet check
```

All flags after `check` are forwarded unchanged (except `--ftag` and `--fworkspace` before `--`):

```bash
fnode check --no-pretty
fnode check --incremental
fnet check --fworkspace bun
```

- **Bun runtime (requires Bun 1.5.0 or newer):** writes `tsconfig.check.json` inside `.workspace/<name>/` (extending `tsconfig.json` with `types: ["bun"]` and `paths` pointing at `.workspace/<name>/node_modules/@types/*` and `.workspace/<name>/node_modules/*` so dependencies resolve from root `src/` without touching `tsconfig.json`) and runs `bun check -p tsconfig.check.json`, passing exit code and output through unchanged. If you pass your own `-p`/`--project` or positional file arguments, `tsconfig.check.json` steps aside so your flags work directly (and `--types` always overrides). When you pass explicit file paths, the check does not see workspace packages, so omit file arguments unless you pass your own `-p`. If Bun is older than `1.5.0`, the command stops with a clear message asking you to upgrade (`bun upgrade`).
  - If `@types/bun` is not yet installed in the workspace, `fnode check` / `fnet check` prints one line to stderr and installs `@types/bun@^1.5.0` into the workspace (`bun add -d --no-save`) so `node:*` imports and `process` / `Bun` globals resolve without false errors.
- **Rust runtime:** runs `cargo check` inside `.workspace/<name>/`, forwarding flags and honoring `CARGO_TARGET_DIR`.

## Check automatically during build (`features.check: true`)

Type checking is opt-in and off by default:

```yaml
features:
  check: true
```

- Only a boolean (`true` / `false`) is accepted; any other value stops the build naming `features.check`.
- **Bun runtime:**
  - Adds `@types/bun` (`^1.5.0`) to the generated workspace's `devDependencies` (if your project already specifies `@types/bun`, your version is kept). `devDependencies` are stripped before publishing, so `@types/bun` never enters a published package.
  - Runs `bun check` **after** `bun install` and **before** bundling (`build.js`). After a failed check there is no `dist/`.
  - `--mode file` only writes workspace files and does not run `bun check`.
- **Rust runtime:** `cargo build` already type-checks the crate, so `features.check: true` changes nothing in a normal build and `--mode file` stays files only.

## Packages without type definitions

Importing a package that ships no `.d.ts` files (such as `@fnet/yaml`) reports `Could not find a declaration file for module '...'`. This is standard TypeScript behavior. Either install the matching `@types/<pkg>` package as a dev dependency, or add a small `.d.ts` file (for example `declare module '@fnet/yaml';`).

## Declaration files (`.d.ts`)

`bun check` only checks types and does not emit `.d.ts` files. `features.dts: true` continues to generate declarations using `bunx --package typescript@5.9.3 tsc` (see `how-does-a-node-give-its-types-to-typescript.md`).
