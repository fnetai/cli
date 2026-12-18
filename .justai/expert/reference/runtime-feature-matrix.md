---
tags:
  - flownet
  - runtime
  - bun
  - rust
  - matrix
  - parity
  - reference

summary: |
  The permanent, CI-verified Runtime x Feature Matrix for `@fnet/cli` across Bun, Rust,
  and Node (deprecated). Generated directly from `matrix/runtime-features.yml` and
  checked on every pull request by `scripts/matrix/run.mjs` using shared per-feature
  behavioural probes parameterised by runtime so no cell can go stale. Covers the
  runtime-isolation principle (Bun and Rust do not mix in-process; cross-runtime
  composition happens through process orchestration), per-cell verification level (run vs
  file), and how to run the matrix probes locally.

queries:
  # Questions
  - "What features does the Rust runtime support in Flownet?"
  - "Does a Rust node support HTTP, MCP, webhook, or secrets?"
  - "Can I build a flow project (fnet) in Rust?"
  - "Can a Bun flow call a Rust node?"
  - "How does Flownet keep the runtime feature matrix accurate?"

  # Noun/keyword phrases
  - "runtime feature matrix"
  - "Bun Rust parity"
  - "isolated runtimes principle"
  - "matrix/runtime-features.yml"

  # Imperative/task forms
  - "Check which runtime supports a Flownet feature"
  - "Run the Flownet runtime feature matrix probes"
---

<!-- Generated from matrix/runtime-features.yml by scripts/matrix/generate-doc.mjs. Do not edit by hand. -->

# Runtime × Feature Matrix

Last verified baseline: **2026-12-18 (`4b4a003`)** (re-verified on every push and pull request by the `runtime x feature matrix` CI job).

Flownet treats each runtime (**Bun**, **Rust**, and the deprecated **Node** runtime) as an **isolated space**:

- A Bun flow cannot import a Rust node in-process; cross-runtime orchestration happens only across a process boundary (a compiled/installed binary invoked via `call: bin:<name>`, `pipeline:`, or `shell:`).
- **Bun** and **Rust** target full parity inside their own spaces.
- **Node** is deprecated (`fnetai/cli#196`) and kept for backward-compatibility maintenance only (checked offline at the generated-file level).

Every feature row has **one shared behavioural probe** parameterised by runtime (`scripts/matrix/run.mjs`):
if a `yes`/`partial` probe fails, or a `no` probe starts passing, CI fails until `matrix/runtime-features.yml` and this page are updated together.

## Summary

| Runtime | Role | yes | partial | no | n/a | run-checked | file-checked |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Bun** | Primary JS/TS runtime (reference target for full parity) | 39 | 1 | 1 | 1 | 33 | 8 |
| **Rust** | Native systems runtime (target: full parity with Bun) | 34 | 1 | 4 | 3 | 32 | 7 |
| **Node (deprecated)** | Legacy Node/Rollup runtime (deprecated in #196; offline file-level checks) | 24 | 6 | 6 | 6 | 1 | 35 |

Legend: **yes** = works end-to-end (probe must pass) · `partial` = subset works, see note (probe must pass) · `no` = absent/refused/broken today (probe must fail) · `n/a` = intentionally out of scope · `*(run)*` = verified by live execution · `*(file)*` = verified from generated workspace files without executing.

## Core & Build

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `fnode create --runtime <rt>` | `fnode-create` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Scaffolds fnode.yml + src/index.js · **Rust:** Scaffolds fnode.yml + src/index.rs · **Node:** Deprecated; scaffolds node runtime |
| `fnode build --mode file` | `build-mode-file` | **yes** *(file)* | **yes** *(file)* | **yes** *(file)* | **Bun:** Generates build.js, package.json, tsconfig.json, src/ · **Rust:** Generates Cargo.toml, src/lib.rs, src/bin/cli.rs, package.json · **Node:** Generates rollup.config.mjs, package.json, src/ |
| `fnode build --dev` | `build-dev` | **yes** *(run)* | **yes** *(run)* | partial *(file)* | **Bun:** Builds default, cli, and app bundles · **Rust:** Compiles Cargo debug binary to .workspace/.bin/ · **Node:** Deprecated; offline file-level check only |
| Custom `entry:` / `--entry` | `custom-entry` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Resolves ./src/bun/matrix.js · **Rust:** Includes Core via #[path = ...] pub mod core · **Node:** Wires custom entry into src/default/index.js |
| Async Core (`async` entry function) | `async-core` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Awaits export default async natively · **Rust:** Auto-detects pub async fn default and wires tokio · **Node:** Generated CLI awaits async default |
| Error handling: non-zero exit + message on stderr | `error-exit-message` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Exits 1 with error message on stderr · **Rust:** Exits 1 with Error: <message> on stderr · **Node:** Generated CLI catches and exits 1 |
| Structured error output (clean stderr, no raw traceback / `FlowError`) | `structured-error-format` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Clean error message without raw runtime traceback · **Rust:** crate::FlowError (name/code/status) + clean stderr line · **Node:** Generated CLI formats Error message |
| Generated `.workspace/README.md` with project title | `readme-generation` | **yes** *(file)* | **yes** *(file)* | **yes** *(file)* | **Bun:** Renders # fnode-reference · **Rust:** Renders # fnode-reference (matches Bun content/howto/input/output with fallback) · **Node:** Renders # fnode-reference |

## Schema, Validation & Output

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `input:` schema -> typed CLI flags (`string`/`integer`/`boolean`) | `input-schema-flags` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** @fnet/args keeps --name 007 as string, parses int/bool/dots/repeats · **Rust:** cli.rs types flags from input: schema (string/i64/bool/dots/repeats) · **Node:** Generates src/default/input.args.js from input: schema |
| `input:` JSON Schema keyword validation (`required`, `minimum`, ...) | `input-schema-validation` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Ajv 2020-12 standalone + ajv-formats full (verified on mx-bun-core: required, minimum, $ref, email, date, uri; pipeline validation is partial/later) · **Rust:** jsonschema crate (draft 2020-12/7, $ref, ajv-formats parity) + defaults pass; ON in fnode create, opt-in via features.runtime.validate_input: true · **Node:** Generates Ajv src/default/validate_input.js |
| `output:` JSON Schema carried into build/CLI metadata | `output-schema` | partial *(file)* | partial *(file)* | partial *(file)* | **Bun:** Used for MCP outputSchema & Atom metadata; no default CLI validator · **Rust:** Emits OUTPUT_SCHEMA_JSON / output_schema() in lib.rs + MCP outputSchema; no default CLI validator (matches Bun) · **Node:** Carried in generated CLI/MCP metadata |
| `--stdout-format json` (valid JSON on stdout) | `stdout-format-json` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Prints valid JSON (indented) on stdout · **Rust:** Prints compact single-line JSON for nodes and 2-space pretty JSON for flows (matching Bun) · **Node:** Generated CLI includes --stdout-format handling |
| `--json '<object>'` CLI input flag | `json-input-flag` | **yes** *(run)* | **yes** *(run)* | no *(file)* | **Bun:** Deep-merges fargs < --json '<object>' < CLI flags (Ajv-validated); skipped if no input/params or json is declared · **Rust:** Deep-merges --json '<object>' with CLI flags (warns on stderr when non-object is dropped) · **Node:** Not present in generated CLI |
| `fnode cli --help` & `--version` | `cli-help-version` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Prints usage/schema on --help and version on --version · **Rust:** Prints usage + curated input schema on --help and <name> <version> on --version · **Node:** Generated CLI wires @fnet/args (--help/--version) |
| `fnode cli --help` generated from `input:` schema (names, types, descriptions, defaults, required) | `cli-help-from-schema` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** @fnet/args prints raw input: schema as YAML (names, types, descriptions, defaults, enums, required) · **Rust:** print_help() lists curated --<flag> lines with types, (required), descriptions, defaults, enums, and resolved $ref · **Node:** Generated CLI passes inputSchema to @fnet/args |

## CLI Modes & Protocols

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `--cli-mode pipeline` (NDJSON lines) | `pipeline-lines` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Processes NDJSON lines from stdin and writes JSON lines (no per-line schema validation/defaults yet; #269) · **Rust:** Processes NDJSON lines from stdin (validates/fills defaults when validate_input: true), reports failed lines on stderr and continues · **Node:** Generated CLI includes pipeline lines mode |
| `--cli-mode pipeline --pipeline-mode full` (multiline JSON) | `pipeline-full` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Reads full multiline JSON payload from stdin (no schema validation/defaults yet; #269) · **Rust:** Reads full multiline JSON payload from stdin (--pipeline-mode full; validates/fills defaults when validate_input: true) · **Node:** Generated CLI includes --pipeline-mode full |
| `--cli-mode pipeline --pipeline-format text` | `pipeline-text` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Reads plain text lines from stdin as { data } · **Rust:** Reads plain text from stdin as { data } (--pipeline-format text; skips schema validation and defaults) · **Node:** Generated CLI includes --pipeline-format text |
| `--cli-mode http` (`POST /<name>`, `--cli-port`/`--cli-host`) | `http` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Serves POST /<name> returning 200 JSON · **Rust:** Serves POST /<name> (or cli.http.path) returning 200 JSON, CORS, 405/404/500, --cli-port/--cli-host & cli.port/cli.host env · **Node:** Generated CLI includes HTTP server mode |
| `--cli-mode webhook` (HMAC-SHA256 `x-hub-signature-256`) | `webhook` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** 401 unsigned, 200 with valid HMAC-SHA256 signature · **Rust:** Raw-bytes HMAC-SHA256 (x-hub-signature-256), 401/400/404/405/500/200, CORS, --webhook-* & cli.port/cli.host env · **Node:** Generated CLI includes webhook mode |
| `--cli-mode websocket` | `websocket` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Answers JSON messages over WebSocket · **Rust:** Answers JSON & plain-text ({data}) WebSocket messages, parallel runs, processing_error keeping socket open, --ws-heartbeat · **Node:** Generated CLI includes WebSocketServer |
| `--cli-mode mcp` (tools: `tools/list`, `tools/call`) | `mcp-tools` | **yes** *(run)* | **yes** *(run)* | partial *(file)* | **Bun:** MCP SDK v2 stdio server lists and invokes tool · **Rust:** MCP stdio + Streamable HTTP server (rmcp 3.15) lists and invokes tool, validates input/output schemas, maps FlowError to _meta['ai.flownet/error'] · **Node:** Deprecated MCP SDK v1 server |
| `--cli-mode mcp` (project resources: `cli.mcp.resources: true`) | `mcp-resources` | **yes** *(run)* | **yes** *(run)* | no *(file)* | **Bun:** Serves flownet://<name>/readme & /input over MCP resources/list and resources/read · **Rust:** Serves flownet://<name>/readme & /input over MCP resources/list and resources/read · **Node:** Project resources require MCP SDK v2 (bun) or rust |
| `--cli-mode a2a` (on `fnode`) | `a2a` | no *(run)* | no *(run)* | no *(file)* | **Bun:** A2A is currently fnet flow-only (via skill:) · **Rust:** Unknown CLI mode: a2a · **Node:** Not supported on node runtime |

## Runtime Primitives & Types

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `secrets:` declaration, runtime lookup & build guard | `secrets` | **yes** *(run)* | **yes** *(run)* | no *(file)* | **Bun:** Generates src/default/secrets.js and reads env/.fnet/secrets.fnet/host provider · **Rust:** Generates Context::secret() (env/.fnet/secrets.fnet/host provider), SECRETS/SECRETS_SAID metadata, and error/panic redaction · **Node:** Refused at build (bun/rust runtimes only) |
| `features.host: true` (single-file Atom host artifact) | `host-bundle` | **yes** *(file)* | no *(file)* | no *(file)* | **Bun:** Emits .workspace/dist/host/esm/index.js · **Rust:** features.host ignored · **Node:** Bun runtime only (warns and skips host build on node) |
| `features.app` (browser / UI layer) | `app-ux-layer` | **yes** *(file)* | no *(file)* | **yes** *(file)* | **Bun:** Emits .workspace/dist/app/esm/{index.html,index.js} · **Rust:** features.app ignored (no browser/Tauri layer yet) · **Node:** Generates src/app/ React host |
| Library types / declarations (`dts` / Rust crate / `.pyi`) | `types-declarations` | **yes** *(file)* | **yes** *(file)* | **yes** *(file)* | **Bun:** Emits .d.ts files under dist/default/types/ · **Rust:** Natively typed Rust crate (pub mod core, FlowError, call) · **Node:** Configured for tsc .d.ts generation |
| `features.cjs` / `features.json` (JS bundler outputs) | `cjs-json-bundler` | **yes** *(file)* | n/a | **yes** *(file)* | **Bun:** Emits dist/default/{esm,cjs} · **Rust:** JS bundler flags are not applicable to Rust · **Node:** Rollup emits cjs + esm |

## Binaries, Tooling & Lifecycle

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| `fnode cli:compile` (standalone executable) | `cli-compile` | **yes** *(run)* | **yes** *(run)* | n/a | **Bun:** bun build --compile -> runnable .workspace/.bin/<name> · **Rust:** cargo build --release stages .workspace/.bin/<name> (+ cli:compile:dev for debug) · **Node:** Deprecated runtime; use bun for standalone JS binaries |
| `fnode install` / `fbin` installation | `fnode-install-fbin` | **yes** *(run)* | **yes** *(run)* | n/a | **Bun:** Installs runnable compiled binary into ~/.fnet/bin · **Rust:** Installs runnable native release binary into ~/.fnet/bin · **Node:** Deprecated runtime |
| Runtime test/CLI pass-through (`bun` / `cargo test`) | `unit-test-passthrough` | **yes** *(run)* | **yes** *(run)* | n/a | **Bun:** fnode bun runs inside .workspace · **Rust:** fnode cargo test runs inside .workspace · **Node:** Deprecated runtime |
| `fnode migrate --dry-run` (node -> bun) | `migrate-cmd` | **yes** *(run)* | n/a | **yes** *(run)* | **Bun:** Reports project already uses bun · **Rust:** migrate only moves deprecated node runtime projects to bun · **Node:** Plans rewrite from node runtime to bun + cjs: true |

## Deploy & Flows

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| Native registry deploy (`npm` / `crates.io`, `dryRun: true`) | `deploy-native-dryrun` | **yes** *(run)* | **yes** *(run)* | partial *(file)* | **Bun:** type: npm dryRun stages valid package.json with dist/* · **Rust:** type: crates dryRun stages self-contained crate under .workspace/.out/<name>/, verifies with cargo package --list + cargo publish --dry-run without uploading or bumping version; type: binary stages host/cross archives + checksums.txt + optional Homebrew formula · **Node:** Deprecated; uses npm deployer after full build |
| Atom deploy target (`type: atom`, `dryRun: true`) | `deploy-atom-dryrun` | **yes** *(run)* | no *(run)* | partial *(file)* | **Bun:** Packs archive and passes dry-run against Atom registry · **Rust:** Refused: cannot publish a rust node yet · **Node:** Deprecated; JS archive accepted by atom deployer |
| `fnet create --runtime <rt>` | `fnet-flow-create` | **yes** *(run)* | **yes** *(run)* | **yes** *(file)* | **Bun:** Scaffolds fnet.yml + src/index.yml with Bun runtime · **Rust:** Scaffolds fnet.yml + src/index.yml with Rust runtime (s::runtime.type: rust) · **Node:** Deprecated; scaffolds fnet.yml with node runtime |
| Flow projects (`fnet build --mode file` with native runtime output) | `fnet-flow-build` | **yes** *(file)* | **yes** *(file)* | **yes** *(file)* | **Bun:** Generates native Bun flow (build.js, no rollup.config.mjs) · **Rust:** Generates native Rust flow crate (Cargo.toml, flow_engine.rs, flows/*.rs) · **Node:** Deprecated Rollup JS flow |
| Flow execution (`fnet build` + `fnet cli --stdout-format json`) | `fnet-flow-run` | **yes** *(run)* | **yes** *(run)* | partial *(file)* | **Bun:** Builds and runs native Bun flow returning 2-space pretty JSON on stdout · **Rust:** Compiles native Rust flow crate and runs binary returning 2-space pretty JSON on stdout (byte-identical to Bun) · **Node:** Deprecated Rollup JS flow; offline file-level check only |
| Flow MCP multi-tool server (`tool:` triggers + project resources) | `fnet-flow-mcp-tools` | **yes** *(run)* | **yes** *(run)* | no *(file)* | **Bun:** Serves multiple flow tool: triggers + flownet://<name>/{readme,input,flows,bpmn} resources over MCP stdio & Streamable HTTP · **Rust:** Serves multiple flow tool: triggers + byte-identical flownet://<name>/{readme,input,flows,bpmn} resources over MCP stdio & Streamable HTTP · **Node:** Deprecated runtime; multi-tool MCP flows require bun or rust |
| Flow runtime guard (`fnet build` refuses or warns on non-JS runtime) | `fnet-unsupported-runtime-guard` | n/a | n/a | n/a | **Bun:** Native Bun flow runtime is supported · **Rust:** Native Rust flow runtime is supported · **Node:** Deprecated JS flow runtime (emits node deprecation warning) |
| Cross-runtime process orchestration (`pipeline:` calling compiled binary) | `cross-runtime-pipeline` | **yes** *(run)* | **yes** *(run)* | n/a | **Bun:** Bun flow invokes compiled Bun/Rust binary via pipeline: (NDJSON + --stdout-format json) · **Rust:** Rust binary answers both --cli-mode pipeline and --stdout-format json from a Bun flow · **Node:** Deprecated runtime |

## CLI Modes

| Feature | Probe | Bun | Rust | Node (deprecated) | Notes |
| --- | --- | --- | --- | --- | --- |
| Call mode (`--cli-mode call`, `call/1` protocol) | `call-mode` | **yes** *(run)* | **yes** *(run)* | n/a | **Bun:** Always compiled in Bun node & flow CLIs; early fd-level stdout diversion on Unix (full JS fallback on Windows), strict input checks, FlowError envelopes · **Rust:** Always compiled with zero extra crates; POSIX dup/dup2 and Windows SetStdHandle/WriteFile diversion, main-thread async catch_unwind, canonical error envelopes · **Node:** Deprecated runtime |

## Running and updating the matrix

```bash
# Verify all runtimes against matrix/runtime-features.yml
bun scripts/matrix/run.mjs

# Verify a single runtime or feature (or via frun inside fnode-reference/)
bun scripts/matrix/run.mjs --runtime rust
bun scripts/matrix/run.mjs --feature cli-mode-http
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
