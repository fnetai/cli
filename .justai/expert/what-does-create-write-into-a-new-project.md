---
tags:
  - flownet
  - create
  - project
  - getting-started

summary: |
  `fnode create` and `fnet create` write a few files (the project file, `.gitignore`, for a
  node `fnet/targets.yaml`, for a flow `src/index.yml`), build once, and run `git init`.

queries:
  # Questions
  - "What does fnode create write into a new project?"
  - "What does fnet create write into a new project?"
  - "Which files does a new Flownet project have?"
  - "Which options does fnode create take?"
  - "How do I create a project without building it?"

  # Noun/keyword phrases
  - "fnode create options"
  - "fnet create options"
  - "--no-build, --no-git"
  - "files of a new project"

  # Imperative/task forms
  - "Create a project from a script or an agent"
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

`--runtime` chooses the runtime: `bun` (the default), `rust`, or `node` (deprecated). Up to 1.28.0 the default was `node`.

## Related

- `create-your-first-node.md`
- `create-your-first-flow.md`
- `update-the-files-of-an-existing-project.md`
- `which-files-of-a-flownet-project-do-i-write.md`
