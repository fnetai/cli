---
tags:
  - flownet
  - binary
  - fbin
  - cli

summary: |
  `fnode cli:compile` compiles the built command line program of a project into one
  standalone executable, `.workspace/.bin/<name>`. It runs without the project folder around
  it.

queries:
  # Questions
  - "How do I turn a Flownet project into a binary?"
  - "How do I compile a Flownet node to an executable?"
  - "Where is the compiled binary of a Flownet project?"
  - "How do I install my Flownet tool so I can run it by name?"

  # Noun/keyword phrases
  - "fnode cli:compile"
  - "fnode compile"
  - "Standalone executable"
  - ".workspace/.bin"
  - "fnode cli:install"

  # Imperative/task forms
  - "Compile a node to a binary"
  - "Run my tool without the project folder"
  - "Make a standalone executable from a node"
  - "Install my tool so that it runs by name"
---

# Compile a project to a single binary

```bash
fnode build
fnode cli:compile
```

This runs `fbin compile` on the built command line program and writes one executable:

```text
.workspace/.bin/hello
```

```bash
./.workspace/.bin/hello --name Ada
```

```text
{
  message: "Hello, Ada!",
}
```

The binary contains the program and its runtime; it does not need the project folder.

`fnode cli:install` then hands the binary to `fbin install`, which puts it in `~/.fnet/bin`
so that it can be run by name.

## Related

- `what-is-fbin.md`
- `build-a-node-and-run-the-built-program.md`
- `what-is-fservice.md`
