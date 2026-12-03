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
  `@fnet/cli` installs five commands. `fnode` works on node projects and `fnet` on flow
  projects: create, build, run, deploy. `frun` runs the command groups a project defines.
  `fbin` compiles and installs binaries in `~/.fnet/bin`. `fservice` registers a program as a
  system service. This document says which command to reach for.

queries:
  - "What are the Flownet CLI commands?"
  - "What is the difference between fnode, fnet and frun?"
  - "What is frun?"
  - "What is fbin?"
  - "What is fservice?"
  - "Which Flownet command builds a project?"
  - "Which Flownet command runs a project?"
  - "How do I run npm or bun inside a Flownet project?"
  - "How do I see what commands a Flownet project has?"
  - "How do I turn a Flownet project into a binary?"
  - "How do I run a Flownet project as a system service?"
  - "fnode --help"
---

# The five commands: fnode, fnet, frun, fbin, fservice

| Command | Works on | Use it to |
| --- | --- | --- |
| `fnode` | a node project (`fnode.yml`) | create, build, run and deploy a node |
| `fnet` | a flow project (`fnet.yml`) | create, build, run and deploy a flow |
| `frun` | any Flownet project | run the command groups the project defines |
| `fbin` | your machine | compile a program to a binary, install it in `~/.fnet/bin` |
| `fservice` | your machine | run a program as a system service |

Every command prints its list with `--help`.

## fnode and fnet

The two have the same subcommands; `fnode` reads `fnode.yml`, `fnet` reads `fnet.yml`.

| Subcommand | Does |
| --- | --- |
| `create --name <name>` | make a new project |
| `build` | generate `.workspace/` and build it; `--ftag <tag>` selects tagged parts of the project file |
| `cli` | run the built program; arguments after it go to your function or flow |
| `cli:dev` | run from source, without bundling |
| `deploy` | build, then publish to the enabled targets of `fnet/targets.yaml` |
| `yml -i <file> -t <tag>` | print a project file the way the CLI reads it |
| `express` | make a throwaway project to try something |
| `install` | install the project as a binary |

They also pass tools through to the generated workspace, so you never `cd` into
`.workspace/`:

```bash
fnode npm ls              # npm, run inside .workspace/
fnode node script.js      # node, same place
```

## frun

A project describes how it is built, tested and published in the `commands:` section of its
project file. `frun` runs those groups and is the same in a node project and a flow project.

```yaml
# fnode.yml
commands:
  check:
    - fnode build --ftag dev
    - fnode cli:dev --name test
```

```bash
frun --list         # the groups this project has
frun check          # run one
```

When you open a Flownet project you did not write, `frun --list` is the first thing to run.

## fbin

```bash
fbin setup          # once: initialise the bin directory
fbin path           # add the bin directory to the PATH
fbin list           # what is installed
```

`fbin compile` turns a command line project into a single binary; `fbin install` puts a
binary in `~/.fnet/bin`.

## fservice

```bash
fservice manifest create     # describe the service
fservice register            # hand it to the system service manager
fservice start | stop | restart | status
fservice list
```

## Related

- `install-the-flownet-cli.md`
- `make-your-first-node.md`
- `make-your-first-flow.md`
