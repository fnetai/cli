---
tags:
  - flownet
  - create
  - project
  - vscode
  - getting-started

summary: |
  `fnode create` and `fnet create` write a few files (the project file, `.gitignore`, for a
  node `fnet/targets.yaml`, for a flow `src/index.yml`), build once, and run `git init`. The
  `.vscode` folder is written only with `--vscode-files`. VS Code is opened only in an
  interactive terminal, or with `--vscode`.

queries:
  # Questions
  - "What does fnode create write into a new project?"
  - "What does fnet create write into a new project?"
  - "Which files does a new Flownet project have?"
  - "Does fnode create write a .vscode folder?"
  - "How do I get launch.json and tasks.json in a Flownet project?"
  - "Does fnode create open VS Code?"
  - "Which options does fnode create take?"
  - "How do I create a project without building it?"

  # Noun/keyword phrases
  - "fnode create options"
  - "fnet create options"
  - "--vscode-files"
  - "--vscode, --no-vscode"
  - "--no-build, --no-git"
  - ".vscode/launch.json"
  - ".vscode/tasks.json"
  - "files of a new project"

  # Imperative/task forms
  - "Create a project with the VS Code files"
  - "Create a project without opening the editor"
  - "Create a project from a script or an agent"
  - "Add the .vscode folder to an existing project"
  - "Debug a Flownet project in VS Code"

  # Symptoms
  - "VS Code opens when I create a project"
  - "My new project has no .vscode folder"
  - "There is no launch.json in my new project"
  - "fnode create opened an editor window while an agent was running it"
---

# What does `create` write into a new project?

```bash
fnode create --name hello        # a node project
fnet create --name hello-flow    # a flow project
```

| Step | What happens | Turn it off |
| --- | --- | --- |
| 1 | the folder `hello/` and the files below are written | |
| 2 | the project is built once (`fnode build` or `fnet build`) | `--no-build` |
| 3 | `git init --initial-branch=main`, when git is installed | `--no-git` |
| 4 | VS Code opens the folder, in an interactive terminal | `--no-vscode` |

The files:

```text
hello/                           hello-flow/
|- fnode.yml                     |- fnet.yml
|- fnet/targets.yaml             |- src/index.yml
|- .gitignore                    '- .gitignore
'- src/index.js   (first build)
```

A flow project has its flow in `src/index.yml` and its deploy targets under `targets:` in
`fnet.yml`, so it has no `fnet/` folder. Before 1.28.0 `fnet create` wrote
`fnet/flows.yaml` and `fnet/targets.yaml`; a project in that layout keeps working
(fnetai/cli#10).

`--runtime` chooses the runtime: `bun` (the default), `node`, and for a node project also
`python`. Up to 1.28.0 the default was `node`.

## The `.vscode` folder

A new project has no `.vscode` folder. Ask for it:

```bash
fnode create --name hello --vscode-files
```

It writes `.vscode/launch.json` (debug the built command line program and the app) and
`.vscode/tasks.json` (build, watch, deploy as tasks). For a project that exists:

```bash
fnode project -u --vscode-files
```

A file that is already there is never overwritten. The generated `.gitignore` lists
`.vscode`, so the folder stays on your machine.

## Opening the editor

`--vscode` opens VS Code when the project is ready, `--no-vscode` does not. Without either,
`create` opens it only when it runs in a terminal a person is typing in. Run by a script, a
CI job or an agent, it opens nothing. VS Code is opened with the `code` command; when that
is not on the PATH, this step is skipped.

The two options are separate: `--vscode` opens the editor, `--vscode-files` writes the
folder.

## Before 1.28.0

`create` always wrote `.vscode/`, and `project -u` wrote it again into a project that had
removed it. `--vscode` was on by default everywhere, so an agent that ran `fnode create`
opened an editor window unless it passed `--no-vscode` (fnetai/cli#11).

## Related

- `create-your-first-node.md`
- `create-your-first-flow.md`
- `update-the-files-of-an-existing-project.md`
- `which-files-of-a-flownet-project-do-i-write.md`
