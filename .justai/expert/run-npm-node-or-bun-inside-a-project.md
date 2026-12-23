---
tags:
  - flownet
  - cli
  - workspace
  - passthrough
  - bun

summary: |
  `fnode bun …` and `fnet bun …` run Bun inside the project's `.workspace/`: `fnode bun pm ls`,
  `fnode bun test`, `fnode bun x <package>`. You do not `cd` into the workspace. Flownet builds
  and runs on Bun alone: the commands `fnode npm`, `fnode node` and `fnode npx` (and the `fnet`
  ones) were removed with the Node.js runtime; Bun does what they did.

queries:
  # Questions
  - "How do I run npm inside a Flownet project?"
  - "How do I run a script in the workspace?"
  - "Should I cd into .workspace?"
  - "Where is node_modules in a Flownet project?"
  - "Where did fnode npm go?"
  - "How do I run node --test in a Flownet project?"
  - "What replaces npx in a Flownet project?"

  # Noun/keyword phrases
  - "fnode bun"
  - "fnode npm"
  - "fnode node"
  - "fnode npx"
  - "Passthrough commands"
  - "fnode bun pm ls"

  # Imperative/task forms
  - "Run a script in the workspace"
  - "Run a tool inside .workspace without cd"
  - "List the dependencies of a project"
  - "Run the tests of a node"

  # Symptoms
  - "There is no node_modules in my project folder"
  - "Unknown command: npm"
---

# Run Bun inside a project

The dependencies and the build of a project live in `.workspace/<name>/` (by default
`.workspace/bun/` or `.workspace/rust/`). To run Bun there, put `fnode` or `fnet` in front of it:

```bash
fnode bun pm ls                      # the installed dependencies
fnode bun outdated                   # which dependencies have newer versions
fnode bun test ../../tests           # the tests, with Bun's test runner
fnode bun x <package>                # run a package's command (what npx did)
fnode bun --version
```

Pass `--fworkspace <name>` to target a specific workspace (for example
`fnode bun --fworkspace custom-bun pm ls`). You do not need to `cd` into `.workspace/<name>/`.

If you **do** run a command directly inside `.workspace/<name>/`, the CLI reads
`.fnet-workspace.json` (before looking for a project file) to find the owning project root and
verify the command kind (`fnode` vs `fnet`). Relative CLI arguments you pass (`--entry`,
`--flows`, `-i`/`-o`) still count from where you stand (`cwd`). Subfolders inside
`.workspace/<name>/` are not searched upward.
`fnode migrate`, `fnet migrate`, `fnode project -u`, and `fnet project -u` also resolve back to
the owning project root. `frun` is the exception on purpose: it reads the project file in `cwd`
(the generated copy when run inside `.workspace/<name>/`).

The arguments go to Bun as you typed them, and the command ends with Bun's exit code, so
`fnode bun test ../../tests && fnode deploy` stops when the tests fail. The same holds for `cli`,
`serve`, `compile` and the other commands that run the built program.

Because Flownet's workspace flag is `--fworkspace` (not `--workspace`), Cargo's `--workspace`
and your own program's `--workspace` pass straight through without `--`:

```bash
fnode cargo check --workspace --release --ftag rust
fnode cli --workspace mine
```

## `fnode npm`, `fnode node` and `fnode npx` are gone

Flownet builds and runs on Bun alone (Bun and Rust are its runtimes). With the Node.js runtime
(fnetai/cli#470), the commands `npm`, `node` and `npx` of `fnode` and `fnet` were removed too,
with no stand-in. What they were used for:

| Before | Now |
| --- | --- |
| `fnode npm ls`, `fnode npm outdated`, `fnode npm update` | `fnode bun pm ls`, `fnode bun outdated`, `fnode bun update` |
| `fnode node --test ../tests/*.test.mjs` | `fnode bun test ../../tests` (pass a folder, not a glob; see `how-do-i-run-the-tests-of-my-project.md`) |
| `fnode npx <package>` | `fnode bun x <package>` |

The build's own tools run with Bun as well: it formats what it writes with `bun fmt` and runs
its build script with `bun run`. `bun fmt` follows the formatting settings it finds in the
project or in a folder above it: `.prettierrc`, `.editorconfig`, or `[fmt]` in `bunfig.toml`. They
change how the generated files look, not what they do; an unknown key in `[fmt]` stops the build.
Without Bun on the PATH a build stops and says so; it does
not fall back to npm or npx.

Before 1.28.0 these commands always ended with `0`, and an argument with a space reached the
tool inside double quotes.

## Related

- `what-is-the-workspace-folder.md`
- `keep-several-workspaces-in-one-project.md`
- `how-do-i-run-the-tests-of-my-project.md`
- `what-is-fnode.md`
- `reference/bun.md`
