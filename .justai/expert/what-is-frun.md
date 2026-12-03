---
tags:
  - flownet
  - cli
  - frun
  - commands
  - shell-flow

summary: |
  `frun` runs the command groups a project defines in the `commands:` section of its project
  file. It works the same in a node project and in a flow project. `frun --list` shows the
  groups.

queries:
  # Questions
  - "What is frun?"
  - "What does frun do?"
  - "What is the frun command for?"
  - "How do I see what commands a Flownet project has?"
  - "How do I run the build or test of a Flownet project?"
  - "What is the commands section of a Flownet project?"

  # Noun/keyword phrases
  - "frun"
  - "frun --list"
  - "Command groups"
  - "commands: section"

  # Imperative/task forms
  - "List the commands of a project"
  - "Run a command group"
  - "Understand what frun is for"
  - "Find out how a project is built and tested"

  # Symptoms
  - "I opened a Flownet project and do not know how to build it"
---

# What is `frun`?

`frun` runs the command groups of a project.

A project says how it is built, tested and published in the `commands:` section of its
project file:

```yaml
# fnode.yml
commands:
  check:
    - fnode build --ftag dev
    - fnode cli:dev --name test
```

```bash
frun --list     # the groups this project has
frun check      # run one
```

It is the same command in a node project and in a flow project. When you open a Flownet
project you did not write, `frun --list` is the first thing to run.

The groups are run by the node `@fnet/shell-flow`; its documents describe everything a group
can contain.

## Related

- `which-commands-does-the-flownet-cli-install.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
