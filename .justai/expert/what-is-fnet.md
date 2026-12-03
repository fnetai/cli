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
  - "What is the fnet command?"
  - "What does fnet do?"
  - "What is the fnet command for?"
  - "fnet --help"
  - "Which command builds a Flownet flow?"
  - "Which command runs a Flownet flow?"
  - "fnet command"
  - "fnet commands"
  - "fnet create build cli deploy"
  - "List the fnet subcommands"
---

# What is `fnet`?

`fnet` is the command for flow projects: the ones with an `fnet.yml`.

| Subcommand | Does |
| --- | --- |
| `fnet create --name <name>` | make a new flow project |
| `fnet build` | generate the Layers and build |
| `fnet cli` | run the built flow |
| `fnet cli:dev` | run the generated source, without bundling |
| `fnet deploy` | build, then publish to the enabled targets |

The subcommands are the same as those of `fnode`; only the project type differs.

`fnet` is also the short name of Flownet itself; see `what-does-fnet-mean.md`.

## Related

- `what-is-a-flow.md`
- `create-your-first-flow.md`
- `what-is-fnode.md`
