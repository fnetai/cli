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
  `t::rust::s::runtime.type: rust`). `fnode build` then builds the Bun package and
  `fnode build --ftag rust` builds the Rust one. The two are separate builds, so the runtimes
  still do not mix. Both share one `.workspace/` for now, so rebuild before you install
  or publish.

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
fnode build               # the Bun package
fnode build --ftag rust   # the Rust Core, compiled with Cargo; the binary is in .workspace/.bin/
```

`fnode cli:compile` and `fnode cli:install` take no tag. They work on whatever was built last
(they read `.workspace/package.json`), so build the runtime you want right before them.

## The runtimes still do not mix

These are two builds of one project, not one build with two runtimes. The Bun package cannot
import the Rust Core, and the Rust Core cannot import the Bun one
(`what-is-a-reference-core.md`). Each build is complete on its own runtime.

## Prove the two Cores agree

Run the project's own test cases against both builds. In `fnetai/yaml`, for example,
`frun test-all` runs its `--config` cases. A Rust Core is ready when it passes the same cases
as the Bun Core.

## Today's limits

- **One `.workspace/` for both.** Each build replaces the generated files, but keeps `.bin`
  and Cargo's `target/`. After a Rust build, a Bun build can leave the Rust binary in
  `.workspace/.bin`, and `fnode cli:install` would install it (fnetai/cli#483). Build the
  runtime you mean right before `cli:install`, `install` or `deploy`. One workspace per
  runtime is being designed (fnetai/cli#484).
- **Pass-through commands run the last build.** `fnode cli`, `fnode bun`, `fnode cargo`,
  `fnode cli:compile` and similar run what `.workspace/` holds now, whichever runtime built it.
  They read `--ftag` as one tag for the project's tagged values and do not forward it to the
  program, npm, bun or Cargo (since fnetai/cli#482); they do not build. Run
  `fnode build --ftag rust` first.
- **Publishing both.** A crates.io target (`type: crates`, `reference/rust.md`) next to the npm
  target in `fnet/targets.yaml` has not been tried from one project yet. Which build each
  target publishes is part of fnetai/cli#484.

## Where this is used

The Rust Cores of `@fnet/yaml`, `@fnet/shell-flow` and `@fnet/service` are planned this way:
in their own repos, next to their Bun Cores (`will-the-flownet-cli-be-written-in-rust.md`).

Checked with the Flownet CLI 1.70.0 on a copy of `fnetai/yaml`. The Rust build ran, the plain
build stayed Bun, and both read the same `fnet/input.yaml`.
