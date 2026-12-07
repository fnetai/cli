---
tags:
  - flownet
  - cli
  - fnet
  - flow

summary: |
  `fnet` is the command for flow projects, the ones with an `fnet.yml`. It has the same
  subcommands as `fnode`: create, build, run, deploy.

queries:
  # Questions
  - "What is the fnet command?"
  - "What does fnet do?"
  - "What is the fnet command for?"
  - "Which command builds a Flownet flow?"
  - "Which command runs a Flownet flow?"

  # Noun/keyword phrases
  - "fnet --help"
  - "fnet command"
  - "fnet commands"
  - "fnet create build cli deploy"

  # Imperative/task forms
  - "List the fnet subcommands"
  - "Understand what the fnet command does"
  - "Build and run a flow project"
---

# What is `fnet`?

`fnet` is the command for flow projects: the ones with an `fnet.yml`.

| Subcommand | Does |
| --- | --- |
| `fnet create --name <name>` | make a new flow project |
| `fnet build` | generate the Layers and build |
| `fnet cli` | run the built flow |
| `fnet cli:dev` | run the generated source, without bundling |
| `fnet app` | serve the built page of a flow with forms |
| `fnet play` | build, then play the play lists of the flows file (`$play`): a flow with forms checked without a browser |
| `fnet deploy` | build, then publish to the enabled targets |

The subcommands are the same as those of `fnode`; only the project type differs.

`fnet` is also the short name of Flownet itself; see `what-does-fnet-mean.md`.

## Related

- `what-is-a-flow.md`
- `create-your-first-flow.md`
- `what-is-fnode.md`
