---
tags:
  - flownet
  - runtime
  - node
  - bun
  - migrate
  - commonjs

summary: |
  The node runtime is deprecated and goes away in Flownet 2.0. `fnode migrate` (a node) and
  `fnet migrate` (a flow) move a project to bun: they build it as it is and as it would be,
  compare what the package publishes, keep a CommonJS library (cjs: true) when the package gave
  one, and write runtime.type: bun into the project file when you agree.

queries:
  # Questions
  - "How do I move a Flownet project from the node runtime to bun?"
  - "Why does my build say the node runtime is deprecated?"
  - "What does fnode migrate do?"
  - "Will my package change when it moves to bun?"
  - "Does a package others require() keep working on bun?"

  # Noun/keyword phrases
  - "fnode migrate"
  - "fnet migrate"
  - "node runtime deprecated"
  - "FNET_NODE_RUNTIME_QUIET"

  # Imperative/task forms
  - "Migrate a node project to bun"
  - "Check what changes before moving to bun"
---

# Move a project from the node runtime to bun

The node runtime (Rollup and Babel, the MCP SDK v1) is deprecated and goes away in Flownet 2.0
(fnetai/cli#196). Bun builds faster, gives the MCP SDK v2, the program as one binary, and
every feature added since. A build on the node runtime says so once on standard error. What
it builds does not change. `FNET_NODE_RUNTIME_QUIET=1` keeps the warning silent.

A project builds with the node runtime when its project file says `runtime.type: node`, or says
no runtime at all (the default, kept so that no project changes by itself).

## Move it

In the project's folder:

```bash
fnode migrate --dry-run    # a node; fnet migrate for a flow project
fnode migrate              # writes the project file when you agree
```

`migrate` does not touch your folder until the end. It works on two copies of it:
1. it builds the project as it is, on the node runtime;
2. it builds the project as it would be, on bun;
3. it compares what the package publishes:
   - `package.json` `main`, `module`, `types`, `exports`, `bin`, `files`, `type`;
   - the files under `dist/` (source maps and the layout of the types left out);
   - the names `import()` and `require()` give, read by Node when it is on the PATH.

It prints the lines the project file would get and what would change. With no change it
writes the project file. With a change it asks first; `--yes` writes without asking. A run
without a terminal does not write unless it says `--yes`.

```
Building the project as it is (node runtime)...
Building it on bun with a CommonJS library (cjs: true)...

fnode.yml would say: s::runtime.type: bun, s::cjs: true
What the package publishes stays the same.
```

## CommonJS: who require()s the package

The node runtime always built a CommonJS library beside the ES module one
(`dist/default/cjs/index.cjs`, the `require` entry of `package.json`). Bun builds one only when
the project says `cjs: true` (`build-a-project-as-commonjs.md`). So `migrate` adds `cjs: true`
when the package gave a CommonJS library, and the package keeps its `require` entry.

A package that no program takes with `require()` can leave it out: `--no-cjs`. Then the
comparison shows what goes (the `require` entry, `dist/default/cjs/index.cjs`). Publish it as a
new minor version, since `require('pkg')` stops working. `--cjs` asks for it whatever the
package gave.

## What it edits

Only the lines it needs, so the file's comments and order stay:

- `s::runtime.type: node` (or `runtime: type: node`) becomes `bun` in place;
- with no runtime said, `s::runtime.type: bun` goes first under `features:`;
- `s::cjs: true` goes after it, or a `cjs:` directly under `features:` becomes `true`.

A tagged runtime (`t::py::s::runtime.type: python`) and a commented line are left as they are.
A project on another runtime (python, rust) is refused; one already on bun is told so.

## After it

Build it (`fnode build` / `fnet build`), run its tests, and publish it as a new version: a
patch when nothing changed in what it publishes, a minor when something did.

Since 1.48.0.
