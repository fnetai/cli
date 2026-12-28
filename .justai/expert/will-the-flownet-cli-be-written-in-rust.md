---
tags:
  - flownet
  - cli
  - rust
  - bun
  - frun
  - fbin
  - fservice
  - fnode
  - fnet
  - vision

summary: |
  Partly, and over time. All five commands are Bun programs today. They are five separate
  binaries on purpose, so that each one can move to Rust on its own when its time comes.
  frun, fbin and fservice come first (fnetai/cli#479). fnet and fnode, the compilers, stay
  on Bun for a long time. The Rust code of @fnet/yaml, @fnet/shell-flow and @fnet/service lives in
  their own repos, next to their Bun Cores. A command keeps its name, its options, its output
  and its exit codes when it moves.

queries:
  # Questions
  - "Will the Flownet CLI be written in Rust?"
  - "Is the Flownet CLI going to move from Bun to Rust?"
  - "Which Flownet commands will be rewritten in Rust?"
  - "Why are fnode, fnet, frun, fbin and fservice separate binaries?"
  - "Why are the Flownet binaries so large?"
  - "Why not ship one binary for all five commands?"
  - "Will fnet and fnode be written in Rust?"
  - "What language is the Flownet CLI written in?"
  - "Will anything change for me when a command moves to Rust?"
  - "Will @fnet/yaml, @fnet/shell-flow and @fnet/service have Rust versions?"
  - "Where will the Rust version of a Flownet node live?"
  - "Can one node project have a Bun Core and a Rust Core?"

  # Noun/keyword phrases
  - "Flownet CLI in Rust"
  - "frun fbin fservice Rust"
  - "five separate binaries"
  - "CLI conformance corpus"
  - "Rust rewrite of the CLI"
  - "fnet-yaml fnet-shell-flow fnet-service crates"
  - "t::rust::s::runtime.type"

  # Imperative/task forms
  - "Understand where the Flownet CLI is going"
  - "Plan work on frun, fbin or fservice"

  # Symptoms
  - "Each Flownet binary is about 140 MB"
  - "Homebrew installs over 700 MB for the Flownet CLI"
---

# Will the Flownet CLI be written in Rust?

Partly, and over time. It is a plan: no command has moved yet, and all five are still Bun
programs.

- **Five binaries on purpose.** `fnode`, `fnet`, `frun`, `fbin` and `fservice` are separate
  binaries so that each one can move to Rust on its own, when its time comes. Do not merge
  them into one executable.
- **frun, fbin and fservice first.** They started as Bun prototypes of an idea, and their
  code is small. Their behaviour lives in `@fnet/yaml`, `@fnet/shell-flow` and
  `@fnet/service`. Those get Rust Cores in their own repos, next to their Bun Cores.
- **fnet and fnode much later.** They are the compilers, and moving them is a large job.

## Today

The five commands (`fnode`, `fnet`, `frun`, `fbin`, `fservice`) are Bun programs. A release
compiles each of them with `bun build --compile`. Each binary carries the Bun runtime, about
140 MB raw on darwin-arm64 since Bun 1.5.0.

## Five binaries on purpose

The commands are five separate binaries so that each one can move to Rust on its own, when
its time comes, without the others. Do not merge them into one executable that dispatches on
its name. A smaller download is not worth that.

To make the Bun binaries smaller in the meantime, use `bun --trim` on each binary
(fnetai/cli#478).

## The order

| Command | When | Why |
| --- | --- | --- |
| `fservice` | first | small and close to the operating system: launchd, systemd and Windows services |
| `fbin` | next | binary install, PATH and pid lock: kernel-level work. `fbin compile` keeps calling `bun` from the PATH. |
| `frun` | after `fbin` | its own code is small, but it needs Rust versions of `@fnet/yaml` and `@fnet/shell-flow` that behave exactly like them |
| `fnet`, `fnode` | much later | they are the compilers, built on Nunjucks templates, Flownet's schema compiler and npm, and the projects they make are Bun or Rust projects. Moving them is a large job. It will be decided when the time comes. |

The plan is fnetai/cli#479.

## Where the Rust code lives

The Rust code lives in the node repos, not in the CLI. `fnetai/yaml`, `fnetai/shell-flow` and
`fnetai/service` each get a Rust Core (`src/index.rs`) next to the Bun one (`src/index.js`),
in the same project. Python Cores once sat next to them in the same way (`src/index.py`,
now retired). The Rust CLIs then depend on those crates:

| CLI | Rust crates it needs |
| --- | --- |
| `fservice` | `fnet-service` |
| `frun` | `fnet-yaml`, `fnet-shell-flow` |
| `fbin` | none (its own code) |

One `fnode.yml` builds both Cores with a tag, and the CLI needs nothing new for it:

```yaml
t::rust::entry: src/index.rs
features:
  s::runtime.type: bun
  t::rust::s::runtime.type: rust
```

`fnode build` builds the Bun package. `fnode build --ftag rust` builds the Rust Core with
Cargo. Both read the same `fnet/input.yaml`. A repo's own test suite (for example
`frun test-all` in `fnetai/yaml`) is the corpus that both Cores must pass.

## Why Rust for these

- **Size.** A Rust binary is a few MB. A Bun binary carries the whole runtime.
- **Start-up.** These commands are called often and finish quickly. A Rust binary starts
  without loading a runtime first.
- **The work they do.** Processes, binaries and services are kernel-level work, and Rust is
  the language Flownet already uses for small, fast programs (`reference/rust.md`).
- **The direction of Flownet.** Flownet is built for Bun and Rust. The Node.js runtime is being
  removed (fnetai/cli#470).

## What stays the same for you

When a command moves, it keeps its name, commands, options, output and exit codes.

Three steps make that safe:

1. **A conformance corpus for the command.** Each case has a command, its input and its
   environment, and the expected stdout, stderr, exit code and effect on files. The Bun
   binary and the Rust binary must both pass it on macOS, Linux and Windows.
2. **Side by side.** For at least one release, the Rust binary ships next to the Bun one as
   an opt-in.
3. **The switch.** Once the corpus passes on all three systems and real projects have run
   on the Rust binary, the release ships it under the same name.

## Related

- `which-commands-does-the-flownet-cli-install.md`: the five commands.
- `what-is-frun.md`, `what-is-fbin.md`, `what-is-fservice.md`: what each one does.
- `reference/rust.md`: the Rust runtime of `fnode` and `fnet`.
- `build-a-bun-core-and-a-rust-core-from-one-project.md`: how one project holds both Cores today.
- `reference/vision.md`: the bigger picture.
