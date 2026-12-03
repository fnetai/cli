---
tags:
  - flownet
  - cli
  - fservice
  - service

summary: |
  `fservice` runs a program as a system service. You describe the service in a manifest,
  register it with the service manager of the operating system, and then start, stop and check
  it with the same commands on every platform.

queries:
  # Questions
  - "What is fservice?"
  - "What does fservice do?"
  - "What is the fservice CLI for?"
  - "How do I run a Flownet project as a system service?"
  - "How do I see which Flownet services are registered?"

  # Noun/keyword phrases
  - "fservice --help"
  - "fservice"
  - "fservice manifest"
  - "fservice register"
  - "fservice list"
  - "Service manifest"
  - "System service"

  # Imperative/task forms
  - "Keep a program running in the background"
  - "Understand what fservice is for"
  - "Register a program as a system service"
  - "Start and stop a service"
---

# What is `fservice`?

`fservice` runs a program as a system service: something the operating system keeps running
in the background.

1. Describe the service in a manifest: which binary, which arguments.
2. Register the manifest with the system service manager.
3. Start, stop and check it.

| Subcommand | Does |
| --- | --- |
| `fservice manifest create` | create a service manifest |
| `fservice manifest list` | list the manifests |
| `fservice register` | register a manifest as a system service |
| `fservice start`, `stop`, `restart` | control a registered service |
| `fservice status` | check one service |
| `fservice list` | list all registered services |
| `fservice unregister` | remove a service from the system |

The binary a service runs is usually one installed with `fbin`.

## Related

- `what-is-fbin.md`
- `which-commands-does-the-flownet-cli-install.md`
