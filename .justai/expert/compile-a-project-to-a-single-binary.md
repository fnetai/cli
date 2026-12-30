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

## Binary size and trimming (`--trim`, on by default)

A compiled Bun binary carries the Bun runtime: since Bun 1.5.0 that is about 140 MB whatever
the program's own size. Compiled Bun binaries are **trimmed by default** across `fbin compile`,
`fnode cli:compile` / `fnet cli:compile`, `fnode install` / `fnet install`, and the generated
`bun run cli:compile` script: unused Bun and Node.js APIs are left out, so a Flownet CLI drops
from 140 MB to about 69–72 MB. (`cli:compile:dev` stays untrimmed unless `features.cli.trim` is
set explicitly.)

```yaml
features:
  cli:
    trim: false                 # turn trim off (or pass: fbin compile --no-trim)
    # trim: { locales: [en] }   # keep only these locales (wins over the default)
```

- **No build-time warning is printed.** If a trimmed binary calls an API that was left out, it
  fails with `ERR_FEATURE_REMOVED` and prints:
  `This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).`
- `eval` and `new Function` stay available under `--trim` for templates and dynamic JavaScript code.
- Under `--trim`, Bun does not autoload `bunfig.toml` unless `--autoload-bunfig` is passed.
- The `.fbin.json` beside the binary records `trim`. Details: `reference/fbin.md`, `--trim`.

## Related

- `give-a-compiled-program-to-someone-without-bun-or-rust.md` — `type: binary` release archives for all four project kinds and `features.cli.aot`
- `what-is-fbin.md`
- `reference/fbin.md`
- `build-a-node-and-run-the-built-program.md`
- `what-is-fservice.md`
