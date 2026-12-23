---
tags:
  - flownet
  - binary
  - fbin
  - cli

summary: |
  `fnode cli:compile` compiles the built command line program of a project into one
  standalone executable, `.workspace/<name>/.bin/<name>`. It runs without the project folder around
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
  - ".workspace/<name>/.bin"
  - "fnode cli:install"

  # Imperative/task forms
  - "Compile a node to a binary"
  - "Run my tool without the project folder"
  - "Make a standalone executable from a node"
  - "Install my tool so that it runs by name"
  - "Why is my compiled binary so big?"
  - "How do I make a compiled Flownet binary smaller?"
  - "features.cli.trim"
---

# Compile a project to a single binary

```bash
fnode build
fnode cli:compile
```

This runs `fbin compile` on the built command line program and writes one executable:

```text
.workspace/bun/.bin/hello
```

```bash
./.workspace/bun/.bin/hello --name Ada
```

```text
{
  message: "Hello, Ada!",
}
```

The binary contains the program and its runtime; it does not need the project folder.

Beside it, `hello.fbin.json` records what was built: the project's name and version, the
target, the Bun that compiled it, its SHA-256. A crash points at the source: the source map is
inside the binary. The binary loads `.env` from the folder it runs in, as every program Bun
compiles does, unless it was compiled with `--no-autoload-dotenv`. Another system:
`fbin compile --target linux-x64` (`reference/fbin.md`).

`fnode cli:install` then hands the binary to `fbin install`, which puts it in `~/.fnet/bin`
so that it can be run by name. `fnode install` does both in one step.

## Why is the binary about 140 MB, and how do I make it smaller?

It carries the Bun runtime: since Bun 1.5.0 that is about 140 MB in every compiled program,
whatever the program's own size. Say `features.cli.trim: true` in the project file and
`fnode cli:compile` (or `fnet cli:compile`) compiles with Bun's `--trim`: the Bun and Node.js
APIs the program never calls are left out, and a flow CLI goes from 140 MB to about 72 MB.

```yaml
features:
  cli:
    trim: true          # or: trim: { locales: [en] }
```

`fbin compile --trim` does the same for any program. Bun calls `--trim` experimental: a call to
an API that was left out throws `ERR_FEATURE_REMOVED`, so run the trimmed binary before
shipping it. `eval` and `new Function` stay, so input validation (Ajv) keeps working. The
`.fbin.json` beside it says `trim`. Details: `reference/fbin.md`, `--trim`.

## Related

- `what-is-fbin.md`
- `reference/fbin.md`
- `build-a-node-and-run-the-built-program.md`
- `what-is-fservice.md`
