---
tags:
  - flownet
  - fnode
  - entry
  - cli
  - tags

summary: |
  A node project builds `src/index.<ext>` by default, and can build another file instead with
  `entry:` in `fnode.yml` (optionally behind a tag, `t::<tag>::entry:`) or `--entry <path>` on
  `fnode build`, `fnode build:dev`, `fnode file` and `fnode deploy`. Pass-through commands
  (`fnode cli`, `fnode bun`, `fnode npm`, etc.) never read `--entry`, so a node whose own input
  has an `entry` flag keeps receiving it.

queries:
  # Questions
  - "How do I choose a different entry file for a Flownet node?"
  - "How does fnode --entry work?"
  - "How do I keep several node entries in one fnode project?"
  - "Does fnode cli accept --entry as a flag of my own program?"
  - "What is the precedence between --entry and entry in fnode.yml?"

  # Noun/keyword phrases
  - "fnode build --entry"
  - "entry in fnode.yml"
  - "t::tag::entry"
  - "fnode custom entry file"
  - "Entry file not found"

  # Imperative/task forms
  - "Build a node from a file other than src/index.js"
  - "Switch between node entry files with a tag"
  - "Override the entry file of a node on the command line"
---

# Choose the entry file of a node (`entry:` and `--entry`)

By default, `fnode build` builds `src/index.js` (or `src/index.py` under Python). When a project holds several variants or keeps its Core under another path, name the file in `fnode.yml` or on the command line — the same way `flows:` and `--flow` choose the flows file of a flow project.

## Precedence

1. `--entry <path>` on `fnode build`, `fnode build:dev`, `fnode file`, or `fnode deploy`
2. `entry: <path>` in `fnode.yml` (supports `@fnet/yaml` tags such as `t::<tag>::entry:`)
3. Default: `src/index.<ext>`

Paths are resolved relative to the project folder (the folder holding `fnode.yml`). The path is checked only when building (`fnode build`, `fnode build:dev`, `fnode file`, `fnode deploy`), so an already built project keeps running `fnode cli` or `fnode install` without re-checking `entry:`. If the path does not exist, the build stops with `Entry file not found: <path>`; if it points to a folder rather than a file, it stops with `Entry path is not a file: <path>`.

## In `fnode.yml`

```yaml
name: multi-entry

features:
  s::runtime.type: bun

t::greet::entry: ./src/greet.js
t::farewell::entry: ./src/farewell.js
```

Build with a tag:

```bash
fnode build --ftag greet
fnode cli --name Ada
```

## On the command line

```bash
fnode build --entry ./src/farewell.js
fnode cli --name Ada
```

## Pass-through commands keep `--entry` for your program

Only `fnode build`, `fnode build:dev`, `fnode file`, and `fnode deploy` read `--entry`. Pass-through commands (`fnode cli`, `fnode bun`, `fnode npm`, `fnode python`, etc.) leave `--entry` untouched, so a node whose own input schema has an `entry` parameter still receives it:

```bash
fnode cli --name Ada --entry custom-value
```

## Python scope and PyPI caveat

Under Python, `entry:` / `--entry` adds the entry file's folder to `sys.path`, so an entry such as `./src/tools/run.py` can import modules placed beside it (`from helper import greet`):

```yaml
name: py-multi-entry

features:
  s::runtime.type: python

entry: ./src/tools/run.py
```

`entry:` covers running the CLI from `.workspace` (`fnode cli`), not the library package or a `pip install`. Because the `pypi` deploy target packages `src/` and imports `src/index.py`, `fnode deploy` refuses a `pypi` target when `entry:` or `--entry` is set. Remove `entry:` / `--entry` to publish `src/index.py` to PyPI.

## Related

- `what-is-fnode.md`
- `keep-a-javascript-and-a-python-core-in-one-node.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
