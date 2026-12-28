---
tags:
  - flownet
  - node
  - flow
  - build
  - commonjs
  - esm
  - runtime

summary: |
  A project is built as ES modules unless its project file says project.format: cjs. A
  CommonJS project gets a CommonJS library (dist/default/cjs/index.cjs) beside the ES module
  one. Under the bun runtime (the sole JS runtime after the Node.js runtime was removed) the
  program is an ES module in either format. An ES module project gets a CommonJS library too
  with features.cjs: true, matching what the removed node runtime previously emitted.

queries:
  # Questions
  - "How do I build a Flownet project as CommonJS?"
  - "What does project.format: cjs do?"
  - "Can a Flownet node be required from CommonJS code?"
  - "Which file is the program of a CommonJS project?"
  - "Does the bun runtime build CommonJS?"
  - "How does a package that others require move from the node runtime to bun?"
  - "features.cjs: true under bun"
  - "Can a project with format cjs have a CLI program?"
  - "Does a CommonJS node project still get its command line, HTTP and MCP modes?"

  # Noun/keyword phrases
  - "project.format: cjs"
  - "cli.format"
  - "dist/default/cjs/index.cjs"
  - "dist/cli/esm/index.cjs"

  # Imperative/task forms
  - "Build a node as CommonJS"
  - "Use a node with require"

  # Symptoms
  - "argsParser is not a function"
  - "Module not found ./dist/cli/esm/index.cjs"
  - "Code splitting is currently only supported when format is set to esm"
  - "does not provide an export named 'default'"
  - "callLib is not a function"
  - "LibClass is not a constructor"
  - "Module is not a constructor"
  - "A flow that calls an npm package fails when the package is required"
---

# Build a project as CommonJS

A project is built as ES modules. To build it as CommonJS, say so in the project file:

```yaml
features:
  project:
    format: cjs
```

What comes out:

| Output | Bun build |
| --- | --- |
| The library | `dist/default/cjs/index.cjs`, and `dist/default/esm/index.js` unless `features.esm: false` |
| The program | `dist/cli/esm/index.js`, an ES module |

`package.json` names the ES module library as `main` and `import`, and the CommonJS one as
`require`. `fnet cli`, `fnode cli` and `fnet play` run the program from where it is built.

What a consumer gets:

| Project | `import x from 'pkg'` | `require('pkg')` |
| --- | --- | --- |
| a flow (`fnet`) | the engine | `engine` (the Engine class itself, with non-enumerable `default` and `__esModule: true`; proven by `fnet-reference/fnet/call/12.yml`) |
| a node (`fnode`) | `{ default: fn }` | `fn` (with non-enumerable `default` and `__esModule: true`) |

A node written as CommonJS (`module.exports = fn`) gives its function directly from `require('pkg')` too (with non-enumerable `default` pointing to itself and `__esModule: true`), unless it has named exports or its own `default` property. A non-function default stays `{ default: value }`.

## An ES module package that others require (bun)

Under the removed node runtime, an ES module project always got a CommonJS library too
(`dist/default/cjs/index.cjs`, the `require` entry). Under the bun runtime an ES module project
is built as an ES module only. A package written as an ES module that other code takes with
`require()` says so:

```yaml
features:
  runtime:
    type: bun
  cjs: true
```

Then the library is built twice from the same source, `dist/default/esm/index.js` and
`dist/default/cjs/index.cjs`, and `package.json` names the second as `require`: the same
surface the removed node runtime gave, with the same named exports both ways (`require('pkg')` and
`import * as m from 'pkg'` give `default` and every named export). This is how such a package
moves from the removed node runtime to bun unchanged (since 1.48.0, fnetai/cli#196). Proven by
`fnet-reference/fnet/call/12.yml` (`frun call-12`): flows that call an npm package itself, a
part of it and a class, played through `require()`.

- When `default` is the only export and it is a function (or async function or class),
  `require('pkg')` returns that function directly with non-enumerable `default` (pointing to
  itself) and `__esModule: true`, so `require('pkg')(…)`, `require('pkg').default(…)`, and
  bundler interop all work — matching what the removed node runtime gave. When named exports
  are also present, when `default` is not a function (e.g. an object or primitive), or when
  the function already has its own `default` property (or is non-extensible), the wrapper
  object is left unchanged.
- `import.meta.url`, `.dirname` and `.filename` in the project's own files are read when the
  CommonJS library runs, from what Node gives it (`__filename`, `__dirname`), as rollup did;
  not the build machine's paths.
- A source with a top-level `await` cannot be built as CommonJS: the build stops.

It is not `project.format: cjs`: that one is for a project whose own source is CommonJS, and
its ES module library carries the CommonJS module under `default` only.

## The CLI of a CommonJS project

A project with `format: cjs`, a node or a flow, has its command line program (its CLI) as any
other project: `fnode cli` and `fnet cli` run it, and it has the same modes (command line,
HTTP, MCP). Only the format of the built file differs:

- **The program.** The program is always built as an ES module (`dist/cli/esm/index.js`) and run with `bun`.
- **The source the CLI writes** (`src/cli/`, `src/default/input.args.js`) is ES module syntax
  in either format. The build turns it into the format of the output.
- **`cli/index.js`** (with `cli.extend: true`) can be an ES module (`export default`) or
  CommonJS (`module.exports = fn`, `exports.default = fn`).
- **`__dirname` in a CommonJS source.** The ES module library is built with bun for the node
  target, so a `require` in the source works when Node imports it. A `__dirname` in the source
  is written into it as the folder of the source on the machine that built it; read files
  next to the code from `import.meta` in an ES module source, or use the CommonJS library.

## A flow that calls a package

A flow of a CommonJS project calls packages as in any other project, in both libraries:

```yaml
- read:
    call: npm:@fnet/yaml        # the package itself: its default export
- pick:
    import: npm:dot-prop        # a part of it, by its name
    call: getProperty
- make:
    from: npm:yocto-queue       # a class that is its default export
    import: default
    new: []
```

Under the bun runtime, a step that takes the package itself takes its default out
(since 1.38.0). bun's CommonJS output reads `import x from 'pkg'` in Node's way: `x` is
the whole of what `require('pkg')` gives, and for a package that is an ES module, or was
built from one, that is `{ default: ... }`. The step then had an object where it expected the
function or the class. Only such a step is written differently, and only in a CommonJS
project under bun (in both of its libraries, which are built from the same code; the ES
module one never got that object from an ES module package).

A step that reads a part of a package (`import: npm:<package>` with
`call: use:e::<member>`) finds the member in both libraries, whether it is a member of what
the package gives by default or one of its named exports (since 1.38.1, `call/11.yml`). Up to
1.38.0 the two libraries read it differently: the ES module one from the default, the
CommonJS one of bun from the whole of what `require()` gives, so each failed where the other
ran (fnetai/cli#157).

Check the CommonJS library of a project with a play list that says `format: cjs`
(`reference/play.md`, `call/09.yml`).

## Before

Up to 1.37.0, under the bun runtime, a flow of a CommonJS project that called a package which
is an ES module ran in the ES module library and in the program, and failed in the CommonJS
library: `callLib is not a function` (`call: npm:<package>`), `LibClass is not a constructor`
or `Module is not a constructor` (`new:` with `import: default`). fnetai/cli#148.

Up to 1.32.0 a CommonJS project built, but its program did not run:
- Under the node runtime it was an ES module made of `require` calls, and its script named
  `index.cjs`, which was not there (`Module not found`). Run by hand it stopped with
  `argsParser is not a function`. Its MCP server stopped at its first import.
- Under the bun runtime the build stopped: `Code splitting is currently only supported when
  format is set to "esm"`.

fnetai/cli#106.

## Related

- `which-runtimes-does-flownet-support.md`
- `build-a-node-and-run-the-built-program.md`
- `reference/mcp.md`
