---
tags:
  - flownet
  - cli
  - fnode
  - node

summary: |
  `fnode` is the command for node projects, the ones with an `fnode.yml`. It creates the
  project, builds it, runs it and deploys it.

queries:
  # Questions
  - "What is fnode?"
  - "What does fnode do?"
  - "What is the fnode command for?"
  - "Which command builds a Flownet node?"
  - "Which command runs a Flownet node?"

  # Noun/keyword phrases
  - "fnode --help"
  - "fnode"
  - "fnode commands"
  - "fnode create build cli deploy"

  # Imperative/task forms
  - "List the fnode subcommands"
  - "Understand what the fnode command does"
  - "Build and run a node project"
---

# What is `fnode`?

`fnode` is the command for node projects: the ones with an `fnode.yml`.

| Subcommand | Does |
| --- | --- |
| `fnode create --name <name>` | make a new node project |
| `fnode build` | generate the Layers and build |
| `fnode cli` | run the built program |
| `fnode cli:dev` | run from source, without bundling |
| `fnode deploy` | build, then publish to the enabled targets |

`fnode --help` lists the rest.

## Related

- `what-is-a-node.md`
- `create-your-first-node.md`
- `what-is-fnet.md`
