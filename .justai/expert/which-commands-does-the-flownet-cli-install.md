---
tags:
  - flownet
  - cli
  - fnode
  - fnet
  - frun
  - fbin
  - fservice

summary: |
  Installing `@fnet/cli` puts five commands on the PATH: `fnode` for node projects, `fnet`
  for flow projects, `frun` to run a project's command groups, `fbin` for binaries and
  `fservice` for system services.

queries:
  # Questions
  - "Which commands does Flownet install?"
  - "How many CLIs does Flownet have?"
  - "What are the Flownet CLI commands?"
  - "What are fnode, fnet, frun, fbin and fservice?"
  - "What is the difference between fnode, fnet and frun?"
  - "Which Flownet command do I use for what?"

  # Noun/keyword phrases
  - "fnode fnet frun fbin fservice"
  - "Flownet CLI commands list"
  - "Five commands"

  # Imperative/task forms
  - "List the Flownet commands"
  - "Understand the five Flownet commands"
  - "Pick the right Flownet command"

  # Symptoms
  - "I do not know which Flownet command to use"
---

# Which commands does the Flownet CLI install?

Five.

| Command | In short |
| --- | --- |
| `fnode` | work on a node project: create, build, run, deploy |
| `fnet` | work on a flow project: create, build, run, deploy |
| `frun` | run the command groups a project defines |
| `fbin` | compile a program to a binary and install it |
| `fservice` | run a program as a system service |

Each one lists its subcommands with `--help`, and all five print the same version with
`--version`.

## Related

- `what-is-fnode.md`
- `what-is-fnet.md`
- `what-is-frun.md`
- `what-is-fbin.md`
- `what-is-fservice.md`
