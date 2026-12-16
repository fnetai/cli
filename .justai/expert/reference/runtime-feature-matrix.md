---
tags:
  - flownet
  - runtime
  - bun
  - rust
  - python
  - matrix
  - parity
  - reference

summary: |
  The permanent, CI-verified Runtime x Feature Matrix for `@fnet/cli` across Bun, Rust,
  Python, and Node (deprecated). Generated directly from `matrix/runtime-features.yml` and
  checked on every pull request by `scripts/matrix/run.mjs` so no cell can go stale. Covers
  the runtime-isolation principle (Bun, Rust, and Python do not mix in-process; cross-runtime
  composition happens through process orchestration), current parity status per feature,
  and how to run the matrix probes locally.

queries:
  # Questions
  - "What features does the Rust runtime support in Flownet?"
  - "What features does the Python runtime support in Flownet?"
  - "Does a Rust node support HTTP, MCP, webhook, or secrets?"
  - "Can I build a flow project (fnet) in Rust or Python?"
  - "Why are UI and browser features n/a for Python?"
  - "Can a Bun flow call a Rust node?"
  - "How does Flownet keep the runtime feature matrix accurate?"

  # Noun/keyword phrases
  - "runtime feature matrix"
  - "Bun Rust Python parity"
  - "isolated runtimes principle"
  - "matrix/runtime-features.yml"

  # Imperative/task forms
  - "Check which runtime supports a Flownet feature"
  - "Run the Flownet runtime feature matrix probes"
---

<!-- Generated from matrix/runtime-features.yml by scripts/matrix/generate-doc.mjs. Do not edit by hand. -->

# Runtime × Feature Matrix

Flownet treats each runtime (**Bun**, **Rust**, **Python**, and the deprecated **Node** runtime) as an **isolated space**:

- A Bun flow cannot import a Rust or Python node in-process; cross-runtime orchestration happens only across a process boundary (a compiled/installed binary invoked via `pipeline:` or `shell:`).
- **Bun** and **Rust** target full parity inside their own spaces.
- **Python** targets full parity for every non-UX capability (browser/React/form features are `n/a` by design).
- **Node** is deprecated (`fnetai/cli#196`) and kept for backward-compatibility maintenance only.

Every `yes`, `partial`, and `no` cell below is backed by an automated probe in `scripts/matrix/run.mjs` and verified in CI:
if a `yes`/`partial` probe fails, or a `no` probe starts passing, CI fails until `matrix/runtime-features.yml` and this page are updated together.

## Summary

| Runtime | Role | yes | partial | no | n/a |
| --- | --- | ---: | ---: | ---: | ---: |
| **Bun** | Primary JS/TS runtime (reference target for full parity) | 31 | 1 | 2 | 0 |
| **Rust** | Native systems runtime (target: full parity with Bun) | 16 | 0 | 16 | 2 |
| **Python** | Non-UX runtime (target: full parity with Bun for non-UX features) | 6 | 1 | 24 | 3 |
| **Node (deprecated)** | Legacy Node/Rollup runtime (deprecated in #196; file-level checks only) | 18 | 7 | 5 | 4 |

Legend: **yes** = works end-to-end (probe must pass) · `partial` = subset works, see note (probe must pass) · `no` = absent/refused/broken today (probe must fail) · `n/a` = intentionally out of scope for this runtime.

## Core & Build

| Feature | Bun | Rust | Python | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `fnode create --runtime <rt>` | **yes** (`bun-create`) | **yes** (`rust-create`) | **yes** (`py-create`) | **yes** (`node-create`) | **Bun:** Scaffolds fnode.yml + src/index.js · **Rust:** Scaffolds fnode.yml + src/index.rs · **Py:** Scaffolds fnode.yml + src/index.py · **Node:** Deprecated; scaffolds node runtime |
| `fnode build --mode file` | **yes** (`bun-build-file`) | **yes** (`rust-build-file`) | **yes** (`py-build-file`) | **yes** (`node-build-file`) | **Bun:** Generates build.js, package.json, tsconfig.json, src/ · **Rust:** Generates Cargo.toml, src/lib.rs, src/bin/cli.rs, package.json · **Py:** Generates src/cli/index.py, fnode.yml, README.md, src/default symlink · **Node:** Generates rollup.config.mjs, package.json, src/ |
| `fnode build --dev` | **yes** (`bun-build-dev`) | **yes** (`rust-build-dev`) | **yes** (`py-build-dev`) | partial (`node-build-file`) | **Bun:** Builds default, cli, and app bundles · **Rust:** Compiles Cargo debug binary to .workspace/.bin/ · **Py:** Prepares .workspace/.conda env and cli entry · **Node:** Deprecated; verified via --mode file (offline) |
| Custom `entry:` / `--entry` | **yes** (`bun-entry`) | **yes** (`rust-entry`) | **yes** (`py-entry`) | **yes** (`node-entry`) | **Bun:** Resolves ./src/bun/hello.js · **Rust:** Includes Core via #[path = ...] pub mod core · **Py:** Loads entry via importlib.util · **Node:** Resolves custom entry in generated src/default/index.js |
| Async Core (`async` entry function) | **yes** (`bun-async`) | **yes** (`rust-async`) | no (`py-async`) | **yes** (`node-async`) | **Bun:** Awaits export default async natively · **Rust:** Auto-detects pub async fn default and wires tokio · **Py:** index.py prints <coroutine object> without asyncio.run · **Node:** Generated CLI awaits async default |
| Structured error handling (stderr + exit 1) | **yes** (`bun-error`) | **yes** (`rust-error`) | partial (`py-error`) | partial (`node-build-file`) | **Bun:** Writes error message to stderr and exits 1 · **Rust:** crate::FlowError (name/code/status) + Error: <msg> on stderr, exit 1 · **Py:** Exits 1 with raw traceback; no FlowError type yet · **Node:** Deprecated; JS Error handling in generated CLI |
| Generated `.workspace/README.md` with project title | **yes** (`bun-readme`) | no (`rust-readme`) | **yes** (`py-readme`) | **yes** (`node-readme`) | **Bun:** Renders # <project-name> · **Rust:** Bug: H1 renders blank '# ' in template/fnode/rust/readme.md.njk · **Py:** Renders # <project-name> · **Node:** Renders # <project-name> |

## Schema, Validation & Output

| Feature | Bun | Rust | Python | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `input:` schema -> typed CLI flags (`string`/`integer`/`boolean`) | **yes** (`bun-input-flags`) | **yes** (`rust-input-flags`) | no (`py-input-flags`) | **yes** (`node-input-flags`) | **Bun:** @fnet/args keeps --name 007 as string, parses int/bool/dots/repeats · **Rust:** cli.rs types flags from input: schema (string/i64/bool/dots/repeats) · **Py:** index.py parses raw string pairs only; count stays str · **Node:** Generates src/default/input.args.js from input: schema |
| `input:` JSON Schema keyword validation (`required`, `minimum`, ...) | **yes** (`bun-input-validation`) | no (`rust-input-validation`) | no (`py-input-validation`) | **yes** (`node-input-validation`) | **Bun:** Ajv rejects missing required fields and minimum: 1 violations · **Rust:** serde checks struct fields only; JSON Schema keywords like minimum: 1 pass · **Py:** No input schema validation · **Node:** Generates Ajv src/default/validate_input.js |
| `output:` JSON Schema carried into build/CLI metadata | partial (`bun-output-schema`) | no (`rust-output-schema`) | no (`py-output-schema`) | partial (`node-output-schema`) | **Bun:** Used for MCP outputSchema & Atom metadata; no default CLI output validator · **Rust:** output: ignored in generated lib.rs and cli.rs · **Py:** output: ignored in generated index.py · **Node:** Carried in generated CLI/MCP metadata |
| `--stdout-format json` (valid JSON on stdout) | **yes** (`bun-stdout-json`) | **yes** (`rust-stdout-json`) | no (`py-stdout-json`) | partial (`node-stdout-json`) | **Bun:** Prints valid JSON (indented) on stdout · **Rust:** Prints compact single-line JSON on stdout · **Py:** Leaks --stdout-format into **kwargs; prints Python repr() · **Node:** Generated CLI includes --stdout-format handling |
| `--json '<object>'` CLI input flag | no (`bun-json-input`) | **yes** (`rust-json-input`) | no (`py-json-input`) | no (`node-json-input`) | **Bun:** Reverse parity gap: Bun CLI does not parse --json '<object>' · **Rust:** Merges --json '<object>' with CLI flags · **Py:** Leaks --json into **kwargs · **Node:** Not present in generated CLI |
| `fnode cli --help` & `--version` | **yes** (`bun-help-version`) | **yes** (`rust-help-version`) | no (`py-help-version`) | **yes** (`node-help-version`) | **Bun:** Prints usage/schema on --help and version on --version · **Rust:** Prints usage on --help and <name> <version> on --version · **Py:** --version leaks into **kwargs and executes the Core · **Node:** Generated CLI supports --help and --version |

## CLI Modes & Protocols

| Feature | Bun | Rust | Python | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `--cli-mode pipeline` (NDJSON lines) | **yes** (`bun-pipeline-lines`) | **yes** (`rust-pipeline-lines`) | no (`py-pipeline-lines`) | **yes** (`node-pipeline-file`) | **Bun:** Processes NDJSON lines from stdin and writes JSON lines · **Rust:** Processes NDJSON lines from stdin and writes JSON lines · **Py:** No pipeline mode; --cli-mode leaks into **kwargs · **Node:** Generated CLI includes pipeline mode |
| `--cli-mode pipeline` (`--pipeline-mode full` & `--pipeline-format text`) | **yes** (`bun-pipeline-full-text`) | no (`rust-pipeline-full-text`) | no (`py-pipeline-lines`) | **yes** (`node-pipeline-file`) | **Bun:** Supports multiline JSON (--pipeline-mode full) and plain text lines · **Rust:** NDJSON lines only; multiline full JSON and text format fail · **Py:** No pipeline mode · **Node:** Generated CLI includes full/text pipeline options |
| `--cli-mode http` (`POST /<name>`, `--cli-port`/`--cli-host`) | **yes** (`bun-http`) | no (`rust-http`) | no (`py-http`) | **yes** (`node-http-file`) | **Bun:** Serves POST /<name> returning 200 JSON · **Rust:** Unknown CLI mode: http (only default, pipeline exist) · **Py:** No HTTP mode · **Node:** Generated CLI includes HTTP server mode |
| `--cli-mode webhook` (HMAC-SHA256 `x-hub-signature-256`) | **yes** (`bun-webhook`) | no (`rust-webhook`) | no (`py-webhook`) | **yes** (`node-webhook-file`) | **Bun:** 401 unsigned, 200 with valid HMAC-SHA256 signature · **Rust:** Unknown CLI mode: webhook · **Py:** No webhook mode · **Node:** Generated CLI includes webhook mode |
| `--cli-mode websocket` | **yes** (`bun-websocket-file`) | no (`rust-websocket`) | no (`py-websocket`) | **yes** (`node-websocket-file`) | **Bun:** Generated CLI includes WebSocket server mode (runtime verified in #253) · **Rust:** Unknown CLI mode: websocket · **Py:** No WebSocket mode · **Node:** Generated CLI includes WebSocket server mode |
| `--cli-mode mcp` (tools: `tools/list`, `tools/call`) | **yes** (`bun-mcp-file`) | no (`rust-mcp`) | no (`py-mcp`) | partial (`node-mcp-file`) | **Bun:** MCP SDK v2 server with stdio & HTTP transports · **Rust:** Unknown CLI mode: mcp · **Py:** No MCP mode · **Node:** Deprecated MCP SDK v1 server |
| `--cli-mode mcp` (project resources: `cli.mcp.resources: true`) | **yes** (`bun-mcp-resources-file`) | no (`rust-mcp`) | no (`py-mcp`) | no (`node-mcp-resources-file`) | **Bun:** Exposes flownet://<name>/readme & /input resources · **Rust:** No MCP mode · **Py:** No MCP mode · **Node:** Project resources require MCP SDK v2 (bun) |
| `--cli-mode a2a` (on `fnode`) | no (`bun-a2a`) | no (`rust-a2a`) | no (`py-a2a`) | no (`node-a2a-file`) | **Bun:** A2A is currently fnet flow-only (via skill:) · **Rust:** Unknown CLI mode: a2a · **Py:** No A2A mode · **Node:** Not supported on node runtime |

## Runtime Primitives & Types

| Feature | Bun | Rust | Python | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `secrets:` declaration, lookup & build guard | **yes** (`bun-secrets`) | no (`rust-secrets`) | no (`py-secrets`) | no (`node-secrets`) | **Bun:** Generates src/default/secrets.js and reads env/.fnet/secrets.fnet · **Rust:** Explicitly refused at build (bun runtime only) · **Py:** Explicitly refused at build (bun runtime only) · **Node:** Explicitly refused at build (bun runtime only) |
| `features.host: true` (single-file Atom host artifact) | **yes** (`bun-host`) | no (`rust-host`) | no (`py-host`) | no (`node-host-file`) | **Bun:** Emits .workspace/dist/host/esm/index.js · **Rust:** features.host ignored · **Py:** features.host ignored · **Node:** Bun runtime only (warns and skips host build on node) |
| `features.app` (browser / UI layer) | **yes** (`bun-app`) | no (`rust-app`) | n/a | **yes** (`node-app-file`) | **Bun:** Emits .workspace/dist/app/esm/{index.html,index.js} · **Rust:** features.app ignored (no browser/Tauri layer yet) · **Py:** UX/browser/React out of scope for Python by design · **Node:** Generates src/app/ React host |
| Library types / declarations (`dts` / Rust crate / `.pyi`) | **yes** (`bun-dts`) | **yes** (`rust-types`) | no (`py-types`) | **yes** (`node-dts-file`) | **Bun:** Emits .d.ts files under dist/default/types/ · **Rust:** Natively typed Rust crate (pub mod core, FlowError, call) · **Py:** No .pyi stubs or py.typed generated · **Node:** Configured for tsc .d.ts generation |
| `features.cjs` / `features.json` (JS bundler outputs) | **yes** (`bun-cjs`) | n/a | n/a | **yes** (`node-cjs-file`) | **Bun:** Emits dist/default/{esm,cjs} · **Rust:** JS bundler flags are not applicable to Rust · **Py:** JS bundler flags are not applicable to Python · **Node:** Rollup emits cjs + esm |

## Binaries, Tooling & Lifecycle

| Feature | Bun | Rust | Python | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `fnode cli:compile` (standalone executable) | **yes** (`bun-compile`) | **yes** (`rust-compile`) | no (`py-compile`) | n/a | **Bun:** bun build --compile -> .workspace/.bin/<name> + .fbin.json · **Rust:** cargo build --release -> .workspace/.bin/<name> + .fbin.json · **Py:** Script not found 'cli:compile' · **Node:** Deprecated runtime; use bun for standalone JS binaries |
| `fnode install` / `fbin` installation | **yes** (`bun-install`) | **yes** (`rust-install`) | no (`py-install`) | n/a | **Bun:** Installs compiled binary atomically into ~/.fnet/bin · **Rust:** Installs release native binary + .fbin.json into ~/.fnet/bin · **Py:** Fails: CLI entry point dist/cli/esm/index.js not found · **Node:** Deprecated runtime |
| Runtime test/CLI pass-through (`bun` / `cargo test` / `python`) | **yes** (`bun-passthrough`) | **yes** (`rust-cargo-test`) | **yes** (`py-passthrough`) | n/a | **Bun:** fnode bun runs inside .workspace · **Rust:** fnode cargo test runs inside .workspace · **Py:** fnode python uses .workspace/.conda/bin/python · **Node:** Deprecated runtime |
| `fnode migrate --dry-run` (node -> bun) | **yes** (`bun-migrate`) | n/a | n/a | **yes** (`node-migrate`) | **Bun:** Reports project already uses bun · **Rust:** migrate only moves deprecated node runtime projects to bun · **Py:** migrate only moves deprecated node runtime projects to bun · **Node:** Plans rewrite from node runtime to bun + cjs: true |

## Deploy & Flows

| Feature | Bun | Rust | Python | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| Native registry deploy (`npm` / `crates.io` / `pypi`, `dryRun: true`) | **yes** (`bun-deploy-npm`) | no (`rust-deploy-crates`) | no (`py-deploy-pypi`) | partial (`node-build-file`) | **Bun:** type: npm dryRun stages valid package.json with dist/* · **Rust:** type: rust is legacy JS-app wrapper (expects dist/app/esm); no crates.io publish · **Py:** type: pypi ignores dryRun and fails in pip install -e . · **Node:** Deprecated; uses npm deployer after full build |
| Atom deploy target (`type: atom`, runtime accepted) | **yes** (`bun-deploy-atom-accepted`) | no (`rust-deploy-atom`) | no (`py-deploy-atom`) | partial (`node-build-file`) | **Bun:** Accepted by atom deployer (reaches registry check) · **Rust:** Refused: cannot publish a rust node yet · **Py:** Refused: cannot publish a python node yet · **Node:** Deprecated; JS archive accepted by atom deployer |
| Flow projects (`fnet build --mode file` with native runtime output) | **yes** (`bun-fnet-flow`) | no (`rust-fnet-flow`) | no (`py-fnet-flow`) | **yes** (`node-fnet-flow`) | **Bun:** Generates native Bun flow (build.js, no rollup.config.mjs) · **Rust:** Refused: rust runtime does not support flow projects (fnet) yet · **Py:** Bug: silently falls back to deprecated Node/Rollup JS flow (rollup.config.mjs) · **Node:** Deprecated Rollup JS flow |
| Cross-runtime process orchestration (`pipeline:` calling compiled binary) | **yes** (`cross-bun-to-rust`) | **yes** (`cross-bun-to-rust`) | no (`py-install`) | n/a | **Bun:** Bun flow invokes prebuilt Rust binary via pipeline: (NDJSON + --stdout-format json) · **Rust:** Rust binary serves both --cli-mode pipeline and --stdout-format json to Bun flows · **Py:** Python node has no standalone binary or pipeline JSON mode yet · **Node:** Deprecated runtime |

## Running and updating the matrix

```bash
# Verify all runtimes against matrix/runtime-features.yml
bun scripts/matrix/run.mjs

# Verify a single runtime or feature (or via frun inside fnode-reference/)
bun scripts/matrix/run.mjs --runtime rust
cd fnode-reference && frun matrix-rust

# Regenerate this page after editing matrix/runtime-features.yml
bun scripts/matrix/generate-doc.mjs
bun scripts/matrix/generate-doc.mjs --check
```

## Related

- `reference/rust.md`
- `reference/program.md`
- `reference/deploy.md`
- `which-runtimes-does-flownet-support.md`
