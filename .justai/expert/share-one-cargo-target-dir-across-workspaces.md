---
tags:
  - flownet
  - rust
  - cargo
  - workspace
  - fworkspace

summary: |
  When `CARGO_TARGET_DIR` is set, the default `rust` workspace uses that resolved directory
  verbatim (so shared caches stay fast), while every named workspace (e.g. `rust-alt`) gets
  its own isolated subdirectory `<resolved>/<name>-<hash8>` so workspaces never overwrite each
  other's artifacts. Relative `CARGO_TARGET_DIR` values resolve from `.workspace/<name>/`.

queries:
  # Questions
  - "How do I share one CARGO_TARGET_DIR across workspaces?"
  - "Does CARGO_TARGET_DIR isolate named Rust workspaces?"
  - "Where are Cargo artifacts written for --fworkspace rust-alt?"
  - "From which folder is a relative CARGO_TARGET_DIR resolved?"

  # Noun/keyword phrases
  - "CARGO_TARGET_DIR"
  - "cargoTargetDirOf"
  - "rust-alt-<hash8>"
  - "shared Cargo target dir"

  # Imperative/task forms
  - "Share CARGO_TARGET_DIR in CI"
  - "Isolate Rust workspace build artifacts"
---

# Share one `CARGO_TARGET_DIR` across workspaces

Sharing one `CARGO_TARGET_DIR` across builds keeps Cargo fast in CI and on developer
machines, but two named workspaces of the same project compiling the same crate name into the
exact same folder would overwrite each other's binaries.

Flownet solves both at once:

| Workspace | `CARGO_TARGET_DIR` unset | `CARGO_TARGET_DIR` set |
| --- | --- | --- |
| Default (`rust`) | `.workspace/rust/target/` | resolved `CARGO_TARGET_DIR` **verbatim** |
| Named (`rust-alt`, etc.) | `.workspace/rust-alt/target/` | `<resolved>/<name>-<hash8>/` |

`<hash8>` is the first 8 hex characters of the SHA-256 hash of the workspace's absolute path,
so even two projects with the same workspace name never collide.

## Relative `CARGO_TARGET_DIR`

A relative `CARGO_TARGET_DIR` resolves from the **workspace folder** (`.workspace/<name>/`),
not from the shell's current directory:

```bash
CARGO_TARGET_DIR=../../shared-target fnode build --ftag rust
CARGO_TARGET_DIR=../../shared-target fnode build --ftag rust --fworkspace rust-alt
```

- Default `rust` writes to `<project>/shared-target/`.
- Named `rust-alt` writes to `<project>/shared-target/rust-alt-<hash8>/`.

## Where this applies

The same rule runs for every command operating inside a Rust workspace:

- `fnode build` / `fnet build`
- `fnode cli:dev`, `fnode cli:compile`, `fnode cargo`, `fnode bun`, `fnode with`
- `type: crates` and `type: binary` deploy staging

When `CARGO_TARGET_DIR` is unset, Flownet does not set it, so your `.cargo/config.toml`
`build.target-dir` setting continues to work unchanged.

## Related

- `keep-several-workspaces-in-one-project.md`
- `reference/rust.md`
- `build-a-bun-core-and-a-rust-core-from-one-project.md`
