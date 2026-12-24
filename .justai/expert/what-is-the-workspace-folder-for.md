---
tags:
  - flownet
  - workspace
  - layers
  - concept

summary: |
  `.workspace/` is the project itself in full — its Core and its Layers, where every tool runs.
  Each `.workspace/<name>/` is one complete project, and the source folder beside it holds only
  what it is made from. Dependencies live in the workspace, the build runs there, `fnode cli`
  starts the program there, and the published package is taken from there.

queries:
  # Questions
  - "What is the purpose of the .workspace folder?"
  - "What is the .workspace folder for?"
  - "Why does a Flownet project have a .workspace folder?"
  - "Why is package.json not in the project root?"
  - "Where do fnode commands run?"
  - "In which folder does fnode cli run my node?"
  - "Where is a Flownet package published from?"
  - "Why are generated files kept apart from my files?"

  # Noun/keyword phrases
  - "Purpose of .workspace"
  - ".workspace purpose"
  - "Role of the workspace"
  - "Working directory of fnode cli"
  - "Generated side of a project"
  - "Core and .workspace"

  # Imperative/task forms
  - "Understand what the .workspace folder is for"
  - "Explain why Flownet keeps generated files in .workspace"
  - "Learn where the tools of a project run"

  # Symptoms
  - "My project root has no package.json and no node_modules"
  - "A relative file path is not found when I run fnode cli"
---

# What is the `.workspace` folder for?

`.workspace/` holds the project itself in full — its **Core** and its **Layers**, where every
tool runs. Each `.workspace/<name>/` is one such complete project, and the source folder is
what it is made from.

## Every tool runs there

| You type, in the project root | What happens, inside `.workspace/<name>/` |
| --- | --- |
| `fnode build` | the files are written, the dependencies installed, the bundler run |
| `fnode build --update` | renews chosen package versions (Bun `.cache/` ranges or Rust `cargo update`) |
| `fnode cli`, `fnode cli:dev` | the `cli` or `cli:dev` script of the generated `package.json` |
| `fnode bun pm ls`, `fnode bun test ../../tests` | Bun, with `.workspace/<name>/` as its folder |
| `fnode cli:compile` | the binary is written to `.workspace/<name>/.bin/` |
| `fnode deploy` | a build, then the package is published from this folder |

`fnet` does the same for a flow project. You stay in the project root; the CLI goes into the
active workspace (`.workspace/bun/` or `.workspace/rust/`, or your `--fworkspace <name>`) for
you.

The running program has `.workspace/<name>/` as its working directory (two levels below the
project root). A relative path in your code starts there, so a file beside `fnode.yml` is
`../../file`.

## Why it is a folder of its own

- **Your folder holds only decisions.** The function or the flow, the project file, the
  publish targets. A person or an agent reads the whole project in one look, because the
  package around it is somewhere else.
- **The generated side can change while your files stay the same.** Another tag, another
  workspace name, another feature in the project file, or a newer CLI gives a different
  `.workspace/<name>/` from the same files.
- **Nothing in it is an original.** What has to last is written to your files, not here:
  `fnode deploy` writes the new version number to the targets of the project, not to the generated
  `package.json`. That is why the folder can be thrown away at any time.

## Related

- What is in it: `what-is-the-workspace-folder.md`
- `keep-several-workspaces-in-one-project.md`
- `is-it-safe-to-delete-the-workspace-folder.md`
- `how-do-i-run-the-tests-of-my-project.md`
- `what-is-core-and-what-are-layers.md`
- `run-npm-node-or-bun-inside-a-project.md`
