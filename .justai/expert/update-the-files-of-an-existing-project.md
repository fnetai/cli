---
tags:
  - flownet
  - project
  - update
  - template

summary: |
  `fnode project -u` (or `fnet project -u`) writes the files of the project template that
  the project does not have, then builds. It never changes a file that exists. With
  `--vscode-files` it also writes the `.vscode` folder.

queries:
  # Questions
  - "What does fnode project -u do?"
  - "What does fnet project --update do to an existing project?"
  - "How do I update the files of an existing Flownet project?"
  - "Does project -u overwrite my files?"
  - "How do I add the .vscode folder to an existing project?"

  # Noun/keyword phrases
  - "fnode project -u"
  - "fnet project -u"
  - "fnode project --update"
  - "project -u --vscode-files"
  - "project template files"

  # Imperative/task forms
  - "Update an existing project to the current template"
  - "Restore a missing fnet/targets.yaml"
  - "Add launch.json and tasks.json to a project"

  # Symptoms
  - "fnet/flows.yaml came back after fnet project -u"
  - "fnet/targets.yaml came back after project -u"
  - "The .vscode folder came back after project -u"
---

# Update the files of an existing project

```bash
fnode project -u        # in a node project
fnet project -u         # in a flow project
```

The command does two things:

1. It writes every file of the project template that the project does not have. These are
   the files `create` writes: the project file, `fnet/targets.yaml`, `.gitignore`, and in a
   flow project `fnet/flows.yaml`.
2. It builds the project.

A file that exists is left as it is, whatever is in it.

## What it cannot know

The command sees only that a file is missing, not why. A file of the template that you
removed on purpose is written again. A flow project that keeps its flows in `src/` gets the
Hello World `fnet/flows.yaml` back, and with it `fnet/targets.yaml`. Remove them again after
the command; the flows named by `flows:` in `fnet.yml` are the ones that are built.

## The `.vscode` folder

The editor files are not part of the template. They are written only when asked for:

```bash
fnode project -u --vscode-files
```

Before 1.28.0 they were part of the template, so `project -u` brought back a `.vscode`
folder that a project had removed (fnetai/cli#11).

## Related

- `what-does-create-write-into-a-new-project.md`
- `which-files-of-a-flownet-project-do-i-write.md`
