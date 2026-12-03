---
tags:
  - flownet
  - cli
  - fbin
  - binary

summary: |
  `fbin` compiles a command line program into one standalone binary and keeps installed
  binaries in `~/.fnet/bin`, so that a tool made with Flownet can be run by its name from
  anywhere.

queries:
  - "What is fbin?"
  - "What does fbin do?"
  - "What is the fbin command for?"
  - "What is ~/.fnet/bin?"
  - "How do I see which Flownet binaries are installed?"
  - "fbin --help"
  - "fbin"
  - "fbin compile"
  - "fbin install"
  - "fbin list"
  - "~/.fnet/bin"
  - "Flownet binary management"
  - "List installed binaries"
---

# What is `fbin`?

`fbin` manages binaries.

- It compiles a command line program into one standalone executable.
- It installs binaries into `~/.fnet/bin` and keeps a list of them.

| Subcommand | Does |
| --- | --- |
| `fbin setup` | initialise the bin system |
| `fbin path` | add the bin directory to the PATH |
| `fbin compile` | compile a command line project to a binary |
| `fbin install` | install a binary to the bin directory |
| `fbin list` | list installed binaries |
| `fbin uninstall` | remove one |

You rarely call `fbin compile` by hand: inside a project, `fnode cli:compile` does it for the
project.

## Related

- `compile-a-project-to-a-single-binary.md`
- `what-is-fservice.md`
