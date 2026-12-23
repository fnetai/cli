---
tags:
  - flownet
  - workspace
  - fworkspace
  - runtime
  - cli
  - tags

summary: |
  Each build writes into its own named folder under `.workspace/<name>/` (default:
  `.workspace/bun/` for Bun and `.workspace/rust/` for Rust), so multiple runtimes and
  variants live side by side without overwriting each other. Use `--fworkspace <name>` on
  the command line or `features.workspace: <name>` in the project file to choose a name.
  The flag starts with `f` so `cargo --workspace` and your own program's `--workspace`
  pass straight through without `--`.

queries:
  # Questions
  - "How do I keep several workspaces in one Flownet project?"
  - "What is --fworkspace?"
  - "What is features.workspace?"
  - "Why is the flag named --fworkspace instead of --workspace?"
  - "Can I keep a Bun workspace and a Rust workspace at the same time?"
  - "How do I run a command inside a named workspace?"
  - "Can I pass --workspace to cargo or my own program?"

  # Noun/keyword phrases
  - "--fworkspace"
  - "features.workspace"
  - ".workspace/<name>"
  - "named workspace"
  - "multiple workspaces"

  # Imperative/task forms
  - "Build into a named workspace"
  - "Switch between two workspaces in one project"
  - "Pass --workspace to cargo through fnode"

  # Symptoms
  - "Workspace is not built yet"
  - "belongs to the rust runtime, not bun"
  - "Refusing to overwrite rust workspace"
---

# Keep several workspaces in one project

One project often needs more than one build at the same time — a Bun build next to a Rust
build, or two Rust builds with different tags. Previously they shared a single flat
`.workspace/`, so each build replaced the last one. Now every build lives in its own folder
under `.workspace/<name>/`, marked by `.fnet-workspace.json`.

## Default names

Without a workspace name, the runtime names the folder:

- Bun build: `.workspace/bun/`
- Rust build: `.workspace/rust/`

The names `bun` and `rust` belong exclusively to their runtimes, even when the folder does
not exist yet. Trying to put a Bun build into `--fworkspace rust` (or `features.workspace: rust`)
stops before touching anything.

## Choose a workspace name

Set it in the project file (including per tag), or override it on the command line:

```yaml
# fnode.yml
features:
  runtime:
    type: bun
  workspace: bun-main
t::rust::features:
  runtime:
    type: rust
  workspace: rust-a
t::rust-b::features:
  runtime:
    type: rust
  workspace: rust-b
```

```bash
fnode build --fworkspace custom-bun
fnode cli --fworkspace custom-bun
fnode bun --fworkspace custom-bun pm ls
```

Priority is `--fworkspace` > `features.workspace` > `runtime.type`.

A valid name starts with a lowercase letter or digit, contains only `[a-z0-9._-]`, does not
end with `.`, and is not a Windows reserved device name (`con`, `prn`, `aux`, `nul`, `com1`–`com9`,
`lpt1`–`lpt9`).

## Runtime safety

- A build refuses to overwrite an existing workspace whose `.fnet-workspace.json` records a
  different runtime (name both runtimes and the folder).
- A run command with `--fworkspace <name>` and no `--ftag` reads the runtime from that
  workspace's marker. Passing an `--ftag` that picks a different runtime stops with an error.
- Running a command directly inside `.workspace/<name>/` with no flags uses that workspace's
  marker. A bare `fnode build` inside `.workspace/<name>/` stops if the project without flags
  would build a different workspace or runtime — it never guesses an `--ftag`.

## Why `--fworkspace` starts with `f`

`--fworkspace` follows `--ftag` and `--fargs`: the leading `f` marks a Flownet CLI flag.
Because of that, Cargo's own `--workspace` and a user program's own `--workspace` reach the
tool and program unchanged, with no `--` separator needed:

```bash
fnode cargo check --workspace --release --ftag rust
fnode cli --workspace mine
```

`--fworkspace` is stripped only before `--`.

## Related

- `what-is-the-workspace-folder.md`
- `build-a-bun-core-and-a-rust-core-from-one-project.md`
- `share-one-cargo-target-dir-across-workspaces.md`
