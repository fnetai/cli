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
  with a hint to run `fnode migrate` or `fnet migrate`. Why only these two: with Bun and Rust
  as the only targets, Flownet uses each to the full, and the confusion between Bun and Node
  is gone.

queries:
  # Questions
  - "Which runtimes does Flownet support?"
  - "Can I write a Flownet flow in Rust?"
  - "Does Flownet support Bun?"
  - "How do I choose the runtime of a Flownet project?"
  - "Where is the runtime of a project set?"
  - "Is the node runtime still supported?"
  - "Why does Flownet support only Bun and Rust?"
  - "Why was the Node.js runtime removed?"
  - "Does Flownet use npm, npx or node anywhere?"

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

## Why only Bun and Rust

The owner's reason for removing the Node.js runtime from the code base (fnetai/cli#470): when
the targets are Bun and Rust alone, Flownet can use what each of them does to the full, and the
confusion between Bun and Node goes away. There is no common ground to keep for a second
JavaScript runtime, and no "is this Node or Bun?" question in a project.

On the Bun side that means Bun does the work end to end:

| Job | Bun does it with |
| --- | --- |
| install the dependencies | `bun install` |
| build | `Bun.build` / `bun run build` |
| format what the build writes | `bun fmt` (Bun 1.5; it replaced `prettier`) |
| run the tests | `bun test` (it runs `node:test` suites too) |
| run a package's command | `bun x` (what `npx` did) |
| pack an archive | `bun pm pack` |
| compile a program | `fbin compile` (`bun build --compile`) |

`npm`, `npx` and `node` are not called by the build, and the commands `fnode npm`, `fnode node`
and `fnode npx` (and the `fnet` ones) were removed (`run-npm-node-or-bun-inside-a-project.md`).
Bun and Rust builds coexist side by side inside `.workspace/bun/` and `.workspace/rust/`
(`keep-several-workspaces-in-one-project.md`).
Still on the way: `.d.ts` files written by `bun build --dts` instead of `tsc`, `bun publish`
for the npm target, and Bun images for the docker targets. On the Rust side, a Rust Core and a
Rust flow compile with Cargo alone (`reference/rust.md`). Before a dependency, the first
question is whether Bun already does it (`reference/bun.md`, "Why built-ins first").

The CLI follows the same two runtimes. Its five commands are Bun programs today. `frun`, `fbin`
and `fservice` move to Rust one by one when their time comes (fnetai/cli#479). `fnet` and `fnode`,
the compilers, stay on Bun for a long time (`will-the-flownet-cli-be-written-in-rust.md`).

