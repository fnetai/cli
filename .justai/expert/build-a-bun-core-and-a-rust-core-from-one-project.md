---
tags:
  - flownet
  - fnode
  - rust
  - bun
  - runtime
  - tags
  - entry

summary: |
  Yes. One node project can hold a Bun Core (`src/index.js`) and a Rust Core (`src/index.rs`).
  Put the Rust choice behind a tag in `fnode.yml` (`t::rust::entry: src/index.rs` and
  `t::rust::s::runtime.type: rust`). `fnode build` writes into `.workspace/bun/` and
  `fnode build --ftag rust` writes into `.workspace/rust/` — both coexist side by side.

queries:
  # Questions
  - "Can one node project have a Bun Core and a Rust Core?"
  - "How do I build the same node in Bun and in Rust?"
  - "How do I keep src/index.js and src/index.rs in one Flownet project?"
  - "Can a node repo publish to npm and to crates.io?"
  - "How do I write a Rust version of a Bun node in the same repo?"

  # Noun/keyword phrases
  - "two Cores in one project"
  - "t::rust::s::runtime.type"
  - "t::rust::entry"
  - "fnode build --ftag rust"
  - "Bun Core and Rust Core"

  # Imperative/task forms
  - "Add a Rust Core next to a Bun Core"
  - "Build a node for both runtimes"
---

# Build a Bun Core and a Rust Core from one project

One node project can hold both Cores. The tag chooses which one a build uses.

## `fnode.yml`

```yaml
t::rust::entry: src/index.rs

features:
  s::runtime.type: bun
  t::rust::s::runtime.type: rust
```

- `src/index.js` is the Bun Core, built by default.
- `src/index.rs` is the Rust Core, built when the `rust` tag is given (`reference/rust.md` shows how a Rust
  Core is written).
- Both read the same input schema, `fnet/input.yaml`.

## Build

```bash
fnode build               # builds into .workspace/bun/
fnode build --ftag rust   # builds into .workspace/rust/; binary in .workspace/rust/.bin/
```

Both workspaces coexist under `.workspace/`:

- `fnode cli` runs `.workspace/bun/`; `fnode cli --ftag rust` (or `fnode cli --fworkspace rust`)
  runs `.workspace/rust/`.
- `fnode cli:compile` and `fnode cli:install` accept `--fworkspace` and `--ftag` so you can
  compile or install either runtime without rebuilding the other.
- Named workspaces (`--fworkspace rust-alt` or `features.workspace: rust-alt`) get their own
  folder and isolated `CARGO_TARGET_DIR` (`share-one-cargo-target-dir-across-workspaces.md`).

## The runtimes still do not mix

These are two builds of one project, not one build with two runtimes. The Bun package cannot
import the Rust Core, and the Rust Core cannot import the Bun one
(`what-is-a-reference-core.md`). Each build is complete on its own runtime.

## Prove the two Cores agree

Run the project's own test cases against both builds. In `fnetai/yaml`, for example,
`frun test-all` runs its `--config` cases. A Rust Core is ready when it passes the same cases
as the Bun Core.

## Limits

- **Publishing both.** A crates.io target (`type: crates`, `reference/rust.md`) next to the npm
  target in `fnet/targets.yaml` works with `--ftag` / `--fworkspace` selecting one workspace per
  deploy run. Target-level `workspace:` selection inside `targets.yaml` is not implemented yet.

## Where this is used

The Rust Cores of `@fnet/yaml`, `@fnet/shell-flow` and `@fnet/service` are planned this way:
in their own repos, next to their Bun Cores (`will-the-flownet-cli-be-written-in-rust.md`).

Checked with the Flownet CLI 1.70.0 on a copy of `fnetai/yaml`. The Rust build ran, the plain
build stayed Bun, and both read the same `fnet/input.yaml`.
