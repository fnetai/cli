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
  # Questions
  - "What is fbin?"
  - "What does fbin do?"
  - "What is the fbin command for?"
  - "What is ~/.fnet/bin?"
  - "How do I see which Flownet binaries are installed?"

  # Noun/keyword phrases
  - "fbin --help"
  - "fbin"
  - "fbin compile"
  - "fbin install"
  - "fbin list"
  - "~/.fnet/bin"
  - "Flownet binary management"

  # Imperative/task forms
  - "List installed binaries"
  - "Understand what fbin is for"
  - "Compile and install a binary"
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

## Further

Every option, the record beside a binary (`<binary>.fbin.json`), installing over a running
copy, what `fbin list` says of each binary, the PATH on each system, what changed and the
symptoms: `reference/fbin.md`.

## Related

- `compile-a-project-to-a-single-binary.md`
- `what-is-fservice.md`
