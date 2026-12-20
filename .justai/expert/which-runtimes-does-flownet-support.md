---
tags:
  - flownet
  - runtime
  - bun
  - rust

summary: |
  Flownet supports two runtimes for both node (`fnode`) and flow (`fnet`) projects: `bun`
  (the default) and `rust`. The runtime is chosen when the project is created and is written
  in the project file (`s::runtime.type`). The legacy Node.js/Rollup runtime has been removed;
  projects without a `runtime.type` line build on `bun`, and `runtime.type: node` is refused
  with a hint to run `fnode migrate` or `fnet migrate`.

queries:
  # Questions
  - "Which runtimes does Flownet support?"
  - "Can I write a Flownet flow in Rust?"
  - "Does Flownet support Bun?"
  - "How do I choose the runtime of a Flownet project?"
  - "Where is the runtime of a project set?"
  - "Is the node runtime still supported?"

  # Noun/keyword phrases
  - "Flownet runtimes"
  - "--runtime bun"
  - "--runtime rust"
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
| node (`fnode`) | `bun` (default), `rust` |
| flow (`fnet`) | `bun` (default), `rust` |

Flownet supports **Bun** and **Rust** only. The legacy Node.js/Rollup runtime and Python runtime have been removed:
- A project file without a `runtime.type` line defaults to `bun`.
- A project file that explicitly says `runtime.type: node` is refused at build time (`Unsupported runtime type 'node'. Supported: bun, rust.`) with a hint to run `fnode migrate` or `fnet migrate` (`move-a-project-from-the-node-runtime-to-bun.md`).
- Node/Rollup-only `features:` keys (such as `terser`, `workbox`, `rollup`, `rollup_output`, `babel`, `polyfill`, `gzip`, `visualizer`, `analyzer`, `browsersync`) are accepted silently when they only disable (`false` or an object whose leaves are all `false`); values that ask for a removed feature emit a warning (`Ignored Node/Rollup-only feature(s): ...`) and the Bun build continues.
- Python programs and Node.js consumers can still use Flownet outputs across process boundaries (compiled binaries, MCP, `call/1`, HTTP/WS, or `pipeline:`/`shell:`).

Choose the runtime when creating a project:

```bash
fnode create --name hello                 # defaults to bun
fnode create --name hello --runtime rust
fnet create --name my-flow --runtime rust
```

It is written in the project file:

```yaml
features:
  s::runtime.type: bun
```

## What a Bun build gives

- **Library:** ES module (`dist/default/esm/index.js`) by default; add `cjs: true` to emit a CommonJS library (`dist/default/cjs/index.cjs` and `exports["."].require`) alongside it (`build-a-project-as-commonjs.md`).
- **Types (`dts: true`):** TypeScript declarations under `dist/default/types/` (`how-does-a-node-give-its-types-to-typescript.md`).
- **Styles (`css: true`):** `.css` files bundled into the output (`bring-a-style-sheet-with-a-node.md`).
- **Source maps:** `external` by default; configure `sourcemap: none|linked|external|inline` (`say-whether-a-build-writes-source-maps.md`).
- **Production vs dev:** builds for production unless `--dev` is passed (`process.env.NODE_ENV` is inlined as `"production"` in production builds; `process.env["NODE_ENV"]` is read at runtime).

## The page of a project that runs in a terminal

Every Bun project that does not say `app: false` gets a browser page (`dist/app`). A flow that uses Node/terminal-only builtins (`readline`, etc.) cannot be bundled for the browser:
- If nothing asked for a page (`app: true`, `app/index.js`, or a `form:` step), the page is skipped with a warning while the library and CLI still build.
- If the project explicitly asked for a page, the build stops with an error.

## Related

- `move-a-project-from-the-node-runtime-to-bun.md`
- `how-does-a-node-give-its-types-to-typescript.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `bring-a-style-sheet-with-a-node.md`
- `say-whether-a-build-writes-source-maps.md`
- `what-is-a-reference-core.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `create-your-first-node.md`
- `write-a-flow-in-rust.md`
- `reference/rust.md`
