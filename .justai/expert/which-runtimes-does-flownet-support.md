---
tags:
  - flownet
  - runtime
  - node
  - bun
  - rust

summary: |
  A node project runs on `bun` (the default), `rust`, or `node` (deprecated). A flow
  project runs on `bun` (the default), `rust`, or `node` (deprecated). The runtime is chosen
  when the project is created and is written in the project file. The node runtime is deprecated
  and goes away in 2.0; `fnode migrate` / `fnet migrate` move a project to bun
  (move-a-project-from-the-node-runtime-to-bun.md).

queries:
  # Questions
  - "Which runtimes does Flownet support?"
  - "Can I write a Flownet flow in Rust?"
  - "Does Flownet support Bun?"
  - "How do I choose the runtime of a Flownet project?"
  - "Where is the runtime of a project set?"
  - "Is the node runtime deprecated?"

  # Noun/keyword phrases
  - "Flownet runtimes"
  - "--runtime bun"
  - "Does a bun build write CommonJS?"
  - "Cannot require a package built with the bun runtime"
  - "exports has no require entry"
  - "Does a bun build write source maps?"
  - "s::runtime.type"

  # Imperative/task forms
  - "Create a node with the Bun runtime"
  - "Choose the runtime of a project"
  - "Learn which runtimes a node can use"
---

# Which runtimes does Flownet support?

| Project | Runtimes |
| --- | --- |
| node (`fnode`) | `bun` (default), `rust`, `node` |
| flow (`fnet`) | `bun` (default), `rust`, `node` |

Python is not a Flownet runtime (Flownet supports Bun and Rust, plus the deprecated Node runtime); Python programs can still use Flownet outputs via the CLI binary, MCP, `call/1`, or HTTP/WS, and Bun or Rust flows can invoke external Python scripts or tools via `pipeline:` or `shell:` (for example `uv run --script`).

Bun is where Flownet goes: the CLI itself runs on Bun (or as standalone compiled binaries, with no Node.js required — see `install-the-flownet-cli.md`), while the project-level `node` runtime (bundled with rollup) stays only for the projects that have it and gets no new features. Choose another when you create the project:

```bash
fnode create --name hello --runtime node
```

Up to 1.28.0 `create` chose `node` when `--runtime` was not given.

It is written in the project file:

```yaml
features:
  s::runtime.type: bun
```

A project file without the line runs on `node`, as it always did: an older project keeps its
runtime.

## What a node and a bun build give

The same project gives the same library and program under both, types that say the same
and a page that looks the same. What differs in the package:

| | node runtime | bun runtime |
| --- | --- | --- |
| The library | ES module and CommonJS (`dist/default/esm`, `dist/default/cjs`) | ES module only; both with `cjs: true` (since 1.48.0) |
| `exports` in package.json | `import` and `require` | `import` only; both with `cjs: true` |
| Types (`dts: true`) | one file | the entry and the declarations it reaches, in their folders |
| Styles (`css: true`) | in the code, as written; `.scss` compiled | in the code, as written; `.css` only (`bring-a-style-sheet-with-a-node.md`) |
| Source maps | only with `sourcemap: true`: beside each output, named by it | beside each output, not named by it; since 1.42.0 `sourcemap: none` writes none and `linked` names them (`say-whether-a-build-writes-source-maps.md`) |

A package built with the bun runtime is loaded with `import` (and with `require()` too when it says `cjs: true`). Its package.json names only
what the build wrote; up to 1.28.0 it also named a CommonJS file and a types file that were
not there (fnetai/cli#92, #48).

Both build for production unless the build is asked for development (`fnode build --dev`):
the page of an app carries the production builds of the packages in it. In the built code
`process.env.NODE_ENV`, written with a dot, is that word and not what the environment says
when the code runs; `process.env["NODE_ENV"]` is read when it runs.

Up to 1.28.0 the bun build did not say which it was: the page of a React app carried
React's development build, several times the size, and code of the Core read
`process.env.NODE_ENV` from the environment. And from 1.22.0 up to 1.28.0 `--dev` ran the
same build as without it, under both runtimes.

## The page of a project that runs in a terminal

Every project that does not say `app: false` gets a page (`dist/app`). A flow that asks in
a terminal (`prompt:`) uses a package that needs what only Node.js has (`readline`), and
its page cannot be built.

| | node runtime | bun runtime |
| --- | --- | --- |
| The page cannot be built, and nothing asks for one | rollup writes a page all the same, with what it could not take in left as an import | the page is left out with a warning; the library and the program are built |
| The page cannot be built, and the project asks for one (`app: true`, an `app/index.js` of its own, a form step) | the same | the build stops |

Only that reason is let pass. A page that cannot be built for another reason (an import
that cannot be found) stops the build under the bun runtime whether a page was asked for or
not: the page is the one output that takes the packages in, so that is where it is noticed.

Up to 1.28.0 the bun build stopped in both cases, with
`Browser build cannot require() Node.js builtin`, and a terminal flow needed `app: false`
to build at all (fnetai/cli#50).

## Related

- `how-does-a-node-give-its-types-to-typescript.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `bring-a-style-sheet-with-a-node.md`
- `say-whether-a-build-writes-source-maps.md`
- `what-is-a-reference-core.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `create-your-first-node.md`
- `write-a-flow-in-rust.md`
- `reference/rust.md`
