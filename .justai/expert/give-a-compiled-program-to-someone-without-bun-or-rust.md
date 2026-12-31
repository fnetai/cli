---
tags:
  - flownet
  - deploy
  - binary
  - aot
  - release
  - archive
  - homebrew
  - bun
  - rust
  - how-to

summary: |
  How to give a Flownet node or flow (Bun or Rust) to someone who has neither Bun nor Rust
  installed, using deploy `type: binary`. Covers all four project kinds (Bun node, Bun flow,
  Rust node, Rust flow), archive layout, `checksums.txt`, `manifest.json`, optional Homebrew
  formula, non-page `features.copy` files beside the binary, the version rule (`target.version`
  wins over nearby `package.json`), and experimental host-only `features.cli.aot: true`
  (including what Bun's `TS100064` warning means).

queries:
  - "How do I give my program to someone who has no Bun and no Rust?"
  - "How do I build release archives for a Flownet project?"
  - "How do I use deploy type: binary for a Bun node or flow?"
  - "How do I use deploy type: binary for a Rust flow?"
  - "Which deploy targets work for each Flownet project kind?"
  - "How does features.cli.aot work?"
  - "What does Bun warning TS100064 mean with --aot?"
  - "Why does --aot refuse a target for another system?"
  - "Which version does --version print after type: binary?"
  - "Where do features.copy files go in a binary release archive?"
  - "How does params.homebrew handle features.copy files?"
  - "type: binary"
  - "features.cli.aot"
  - "fbin compile --aot"
  - "TS100064"
---

# Give a compiled program to someone without Bun or Rust

To give a Flownet node or flow (Bun or Rust) to someone who has neither Bun nor Rust
installed, add a `type: binary` target to `targets:` and run `fnode deploy` or `fnet deploy`.
It compiles a standalone executable (never running `strip` or `patchelf` on Bun binaries),
packs it into a `.tar.gz` (Unix) or `.zip` (Windows) archive alongside any non-page
`features.copy` files, and writes `checksums.txt`, `manifest.json`, and an optional Homebrew
formula under `.workspace/<name>/.out/<bin>-binary/`. It uploads nothing. Use
`dryRun: true` to build and inspect the archives without bumping `version:`.

## 1. Deploy targets by project kind

| Target | Bun node | Bun flow | Rust node | Rust flow |
| --- | --- | --- | --- | --- |
| `binary` | yes | yes | yes | yes |
| `image` | yes | yes | yes | yes |
| `npm` | yes | yes | refused | refused |
| `atom` | yes | yes | refused | refused |
| `crates` | refused | refused | yes | refused |
| `gcs` | yes | yes | refused | yes |

## 2. Example (`fnode.yml` / `fnet.yml`)

```yaml
name: greeter
version: 0.1.0
features:
  runtime:
    type: bun   # or rust
  cli:
    enabled: true
targets:
  release:
    type: binary
    enabled: true
    dryRun: true
    version: 1.0.0
    params:
      targets: auto
```

Pair it with a minimal `src/index.js` (Bun):

```js
export default async function ({ name = 'world' } = {}) {
  return { greeting: `Hello, ${name}!` };
}
```

Or `src/index.rs` (Rust):

```rust
use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let name = input.get("name").and_then(|v| v.as_str()).unwrap_or("world");
    Ok(json!({ "greeting": format!("Hello, {name}!") }))
}
```

Build the release archive:

```bash
fnode deploy
```

For a flow project, use `fnet.yml`, `src/index.yml`, and `fnet deploy`. Unpack the archive in
`.workspace/<name>/.out/greeter-binary/` and run `./greeter --version` or
`./greeter --name Ada`.

## 3. Version rule

The release version comes from `target.version` (patch-bumped on deploy and written back on
live deploys; `dryRun: true` does not write it back) or, when omitted, from the project's
`cargo::version` / `npm::version` / `version` (default `0.1.0`).

- **Bun:** compiled with `--define __FNET_VERSION__="..."`, which wins over any nearby
  `package.json`. `--version`, MCP `initialize`, and A2A agent card all report that version.
- **Rust:** built from a self-contained staged crate whose `Cargo.toml` carries the release
  version. `VERSION`, `MCP_SERVER_VERSION`, and `A2A_VERSION` all read
  `env!("CARGO_PKG_VERSION")`, so user code reading `CARGO_PKG_VERSION` sees it too.
- `--version` keeps each runtime's existing format: `<version>` on Bun, `<name> <version>` on
  Rust.
- Dry runs and `type: binary` builds keep the **project's** version in `.workspace/<name>/.bin/`
  (the raised target version never lands there). On Rust, the build that runs as part of every
  deploy still writes `.workspace/<name>/.bin/<bin>` with the project's version, just like
  `fnode build`.

## 4. Names, `targets`, and `features.copy`

- **Binary name:** resolved the same way as `cli:compile` (on Bun: `params.bin` / `params.name` >
  `features.cli.bin` > `npm::bin` > project name > folder name; on Rust: `params.bin` /
  `params.name` > `features.cli.bin` > crate name, ignoring `npm::bin`) and checked before
  compiling (scoped names like `@scope/pkg` or `../` are refused up front).
- **`params.targets`:** accepts `auto`, Flownet shorthands (`darwin-arm64`, `darwin-x64`,
  `linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `windows-x64`,
  `windows-arm64`), or standard Rust triples. Bun cross-compiles by itself; Rust needs the
  target installed (`rustup target add <triple>`) and a cross-linker.
- **`features.copy`:** page files under `dist/app/esm` are embedded inside the program.
  Non-page files go into the archive beside the program at the `dest` path the project gave
  them. Symlinks pointing inside the project are dereferenced into real files; symlinks
  pointing outside, dangling symlinks, ancestor symlink cycles, `dest` leaving the archive
  (`../`), and filenames colliding with the program's own name (case-insensitive; also `.exe`)
  are refused. Inside copied folders or a wildcard, `.env`, `.env.*` (except `.env.example`),
  `*.fnet`, `.npmrc`, and `.git` are refused unless excluded with a `!` pattern or listed
  directly by file path in `src`. When non-page copied files are present and `params.homebrew`
  is set, the formula installs everything into `libexec` and writes an `exec` wrapper into
  `bin` (`libexec.install "<bin>", ...` listing the archive's explicit top-level entries, including hidden dotfiles/folders, and `bin.write_exec_script libexec/"<bin>"`); an archive
  with the program alone keeps `bin.install "<bin>"`.

## 5. `features.cli.aot: true` (experimental)

Set `features.cli.aot: true` (beside `trim`) to compile Bun programs to machine code at build
time across `cli:compile`, `type: binary`, and `fnet window:compile` (plain `fnet window`
skips it to keep development builds fast). For a single file, use `fbin compile --aot`.

```yaml
features:
  cli:
    aot: true
```

- **This system only:** `--aot` compiles only for the machine it runs on. Asking for any
  other target fails before building and names the target. On `binary` and `image` targets,
  set `params.aot: false` to compile without AOT for that target.
- **`.env` and `bunfig.toml`:** Bun turns both off by default with `--aot`. Flownet keeps
  `.env` autoload on with `--aot`, and keeps `bunfig.toml` autoload on with `--aot` and
  `trim: false` (unless you turn them off explicitly). `--sourcemap` is omitted with `--aot`
  because Bun ignores it there.
- **Rust:** accepted as a no-op because Rust already compiles to machine code.
- **What `TS100064` means:** Bun may print:
  `warn: TS100064: this call loads a module whose name isn't a constant, so it throws at run time if the module isn't in the executable.`
  This usually comes from dynamic `process.getBuiltinModule(name)` calls inside generated
  helpers (for example stdout diversion). Built-in modules already linked into the executable
  still work; if your own code dynamically imports a module from disk at runtime, import it by
  a constant name.

## 6. What the other computer needs

- **Linux (Rust):** a Rust binary compiled on a newer glibc system will not start on an older
  Linux distribution (`GLIBC_… not found`). Build on the oldest Linux you intend to support,
  or target `linux-x64-musl` / `linux-arm64-musl`.
- **Linux Alpine (Bun):** Bun binaries need `libstdc++` and `libgcc` installed on Alpine.
- **macOS:** binaries downloaded through a browser are blocked by Gatekeeper unless signed
  and notarized with an Apple Developer ID. Flownet's default build is ad-hoc signed only.

## Related

- `compile-a-project-to-a-single-binary.md` — `cli:compile`, `cli:install`, and `trim`
- `put-a-flow-into-a-container-image.md` — `type: image` container images
- `reference/deploy.md` — all deploy targets, versioning, and secrets
- `reference/fbin.md` — `fbin compile` options and `.fbin.json`
