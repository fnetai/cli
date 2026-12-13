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

## The node underneath

Every subcommand that touches the system calls the node `@fnet/service`: launchd on macOS,
systemd on Linux, the service control manager on Windows. Since `@fnet/service` 0.2.0 (the CLI
after 1.43.0):

- **No password prompt.** A system service (the default) needs root. Without root, the command
  says so (`SERVICE_NEEDS_ROOT`): run it with `sudo`, or make the manifest a service of the user
  (`system: false`), which needs neither root nor sudo.
- **`fservice stop` stops.** On macOS a stopped service used to come back 10 s later.
- **Only its own services.** A name that is a service of the system or of another tool is left
  alone (`SERVICE_FOREIGN`). Services registered by an older `fservice` are recognised as its
  own.
- **Variables stay private.** The `env` of a manifest is readable by the service's account only.
- **Windows works.** Each service runs a small host compiled when it is registered; a program
  must be an `.exe`. A service of the user is not supported on Windows.

What each action does on each platform, where the files and logs are, the errors, and the
symptoms: the reference of `@fnet/service` (repo `fnetai/service`,
`.justai/expert/reference/service.md`).

## Related

- `what-is-fbin.md`
- `which-commands-does-the-flownet-cli-install.md`
