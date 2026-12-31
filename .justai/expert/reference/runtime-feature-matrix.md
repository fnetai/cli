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
  The permanent, CI-verified Runtime x Feature Matrix for `@fnet/cli` across Bun and Rust.
  Generated directly from `matrix/runtime-features.yml` and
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

Flownet treats each runtime (**Bun** and **Rust**) as an **isolated space**:

- A Bun flow cannot import a Rust node in-process; cross-runtime orchestration happens only across a process boundary (a compiled/installed binary invoked via `call: bin:<name>`, `pipeline:`, or `shell:`).
- **Bun** and **Rust** target full parity inside their own spaces.

Every feature row has **one shared behavioural probe** parameterised by runtime (`scripts/matrix/run.mjs`):
if a `yes`/`partial` probe fails, or a `no` probe starts passing, CI fails until `matrix/runtime-features.yml` and this page are updated together.

## Summary

| Runtime | Role | yes | partial | no | n/a | run-checked | file-checked |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Bun** | Primary JS/TS runtime (reference target for full parity) | 40 | 1 | 2 | 1 | 35 | 8 |
| **Rust** | Native systems runtime (target: full parity with Bun) | 35 | 1 | 5 | 3 | 34 | 7 |

Legend: **yes** = works end-to-end (probe must pass) · `partial` = subset works, see note (probe must pass) · `no` = absent/refused/broken today (probe must fail) · `n/a` = intentionally out of scope · `*(run)*` = verified by live execution · `*(file)*` = verified from generated workspace files without executing.

## Core & Build

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| `fnode create --runtime <rt>` | `fnode-create` | **yes** *(run)* | **yes** *(run)* | **Bun:** Scaffolds fnode.yml + src/index.js · **Rust:** Scaffolds fnode.yml + src/index.rs |
| `fnode build --mode file` | `build-mode-file` | **yes** *(file)* | **yes** *(file)* | **Bun:** Generates build.js, package.json, tsconfig.json, src/ · **Rust:** Generates Cargo.toml, src/lib.rs, src/bin/cli.rs, package.json |
| `fnode build --dev` | `build-dev` | **yes** *(run)* | **yes** *(run)* | **Bun:** Builds default, cli, and app bundles · **Rust:** Compiles Cargo debug binary to .workspace/rust/.bin/ |
| Custom `entry:` / `--entry` | `custom-entry` | **yes** *(run)* | **yes** *(run)* | **Bun:** Resolves ./src/bun/matrix.js · **Rust:** Includes Core via #[path = ...] pub mod core |
| Async Core (`async` entry function) | `async-core` | **yes** *(run)* | **yes** *(run)* | **Bun:** Awaits export default async natively · **Rust:** Auto-detects pub async fn default and wires tokio |
| Error handling: non-zero exit + message on stderr | `error-exit-message` | **yes** *(run)* | **yes** *(run)* | **Bun:** Exits 1 with error message on stderr · **Rust:** Exits 1 with Error: <message> on stderr |
| Structured error output (clean stderr, no raw traceback / `FlowError`) | `structured-error-format` | **yes** *(run)* | **yes** *(run)* | **Bun:** Clean error message without raw runtime traceback · **Rust:** crate::FlowError (name/code/status) + clean stderr line |
| Generated `.workspace/<name>/README.md` with project title | `readme-generation` | **yes** *(file)* | **yes** *(file)* | **Bun:** Renders # fnode-reference · **Rust:** Renders # fnode-reference (matches Bun content/howto/input/output with fallback) |

## Schema, Validation & Output

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| `input:` schema -> typed CLI flags (`string`/`integer`/`boolean`) | `input-schema-flags` | **yes** *(run)* | **yes** *(run)* | **Bun:** Shared built-in flag reader (no @fnet/args) keeps --name 007 as string, parses int/bool/dots/repeats, matches yargs-parser 22.0.1 for undeclared flags · **Rust:** cli.rs types flags from input: schema (string/i64/bool/dots/repeats) |
| `input:` JSON Schema keyword validation (`required`, `minimum`, ...) | `input-schema-validation` | **yes** *(run)* | **yes** *(run)* | **Bun:** Flownet's own standalone validator with built-in `ajv-formats` full parity (no `ajv-formats` dep, no Ajv compiler for `input:` or MCP SDK v2 tool/prompt/elicitation schemas; uncovered/invalid schemas fail build naming path, keyword, and features.runtime.validate_input: false; default ON across default/call/pipeline-JSON/http/webhook/websocket) · **Rust:** Flownet's own standalone Rust validator from the shared schema model for both `input:` and MCP tool schemas (Bun/Ajv message, params, and default parity; no jsonschema crate; `regex` crate only for translated patterns/regex formats, `regress` only for lookaround/backref patterns and `format: regex`; uncovered/invalid schemas, oversized `multipleOf` divisors, or unguarded recursive `$ref` cycles fail build naming path, keyword, and features.runtime.validate_input: false) |
| `output:` JSON Schema carried into build/CLI metadata | `output-schema` | partial *(file)* | partial *(file)* | **Bun:** Used for MCP outputSchema & Atom metadata; no default CLI validator · **Rust:** Emits OUTPUT_SCHEMA_JSON / output_schema() in lib.rs + MCP outputSchema; no default CLI validator (matches Bun) |
| `--stdout-format json` (valid JSON on stdout) | `stdout-format-json` | **yes** *(run)* | **yes** *(run)* | **Bun:** Prints valid JSON (indented) on stdout · **Rust:** Prints compact single-line JSON for nodes and 2-space pretty JSON for flows (matching Bun) |
| `--json '<object>'` CLI input flag | `json-input-flag` | **yes** *(run)* | **yes** *(run)* | **Bun:** Deep-merges fargs < --json '<object>' < CLI flags (schema-validated); skipped if no input/params or json is declared · **Rust:** Deep-merges --json '<object>' with CLI flags (warns on stderr when non-object is dropped) |
| `fnode cli --help` & `--version` | `cli-help-version` | **yes** *(run)* | **yes** *(run)* | **Bun:** Prints usage/schema on --help and version on --version · **Rust:** Prints usage + curated input schema on --help and <name> <version> on --version |
| `fnode cli --help` generated from `input:` schema (names, types, descriptions, defaults, required) | `cli-help-from-schema` | **yes** *(run)* | **yes** *(run)* | **Bun:** Shared builder-generated --help lists curated --<flag> lines with types, (required), descriptions, defaults, enums, and resolved $ref (--help=schema prints JSON) · **Rust:** print_help() lists curated --<flag> lines with types, (required), descriptions, defaults, enums, and resolved $ref |

## CLI Modes & Protocols

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| `--cli-mode pipeline` (NDJSON lines) | `pipeline-lines` | **yes** *(run)* | **yes** *(run)* | **Bun:** Processes NDJSON lines from stdin and writes JSON lines (validates/fills defaults in JSON mode unless validate_input: false; #269) · **Rust:** Processes NDJSON lines from stdin (validates/fills defaults in JSON mode unless validate_input: false), reports failed lines on stderr and continues |
| `--cli-mode pipeline --pipeline-mode full` (multiline JSON) | `pipeline-full` | **yes** *(run)* | **yes** *(run)* | **Bun:** Reads full multiline JSON payload from stdin (validates/fills defaults in JSON mode unless validate_input: false; #269) · **Rust:** Reads full multiline JSON payload from stdin (--pipeline-mode full; validates/fills defaults in JSON mode unless validate_input: false) |
| `--cli-mode pipeline --pipeline-format text` | `pipeline-text` | **yes** *(run)* | **yes** *(run)* | **Bun:** Reads plain text lines from stdin as { data } · **Rust:** Reads plain text from stdin as { data } (--pipeline-format text; skips schema validation and defaults) |
| `--cli-mode http` (`POST /<name>`, `--cli-port`/`--cli-host`) | `http` | **yes** *(run)* | **yes** *(run)* | **Bun:** Serves POST /<name> returning 200 JSON · **Rust:** Serves POST /<name> (or cli.http.path) returning 200 JSON, CORS, 405/404/500, --cli-port/--cli-host & cli.port/cli.host env |
| `--cli-mode webhook` (HMAC-SHA256 `x-hub-signature-256`) | `webhook` | **yes** *(run)* | **yes** *(run)* | **Bun:** 401 unsigned, 200 with valid HMAC-SHA256 signature · **Rust:** Raw-bytes HMAC-SHA256 (x-hub-signature-256), 401/400/404/405/500/200, CORS, --webhook-* & cli.port/cli.host env |
| `--cli-mode websocket` | `websocket` | **yes** *(run)* | **yes** *(run)* | **Bun:** Answers JSON messages over WebSocket · **Rust:** Answers JSON & plain-text ({data}) WebSocket messages, parallel runs, processing_error keeping socket open, --ws-heartbeat |
| `--cli-mode mcp` (tools: `tools/list`, `tools/call`) | `mcp-tools` | **yes** *(run)* | **yes** *(run)* | **Bun:** MCP SDK v2 stdio server lists and invokes tool · **Rust:** MCP stdio + Streamable HTTP server (rmcp 3.15) lists and invokes tool, validates input/output schemas, maps FlowError to _meta['ai.flownet/error'] |
| `--cli-mode mcp` (project resources: `cli.mcp.resources: true`) | `mcp-resources` | **yes** *(run)* | **yes** *(run)* | **Bun:** Serves flownet://<name>/readme & /input over MCP resources/list and resources/read · **Rust:** Serves flownet://<name>/readme & /input over MCP resources/list and resources/read |
| `--cli-mode a2a` (on `fnode`) | `a2a` | no *(run)* | no *(run)* | **Bun:** A2A is currently fnet flow-only (via skill:) · **Rust:** Unknown CLI mode: a2a |
| `--cli-mode app` (embedded page + `call: api:<flow>`) | `app` | no *(run)* | no *(run)* | **Bun:** Works in a flow project (`fnet`): serves embedded `dist/app` and `POST /api/<flow>` from one handler over `--app-transport http` or `stdio` · **Rust:** Works in a flow project (`fnet`): builds the page via Bun in `.page/`, embeds it in the binary, and serves `POST /api/<flow>` over `--app-transport http` or `stdio` |

## Runtime Primitives & Types

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| `secrets:` declaration, runtime lookup & build guard | `secrets` | **yes** *(run)* | **yes** *(run)* | **Bun:** Generates src/default/secrets.js and reads env/.fnet/secrets.fnet/host provider · **Rust:** Generates Context::secret() (env/.fnet/secrets.fnet/host provider), SECRETS/SECRETS_SAID metadata, and error/panic redaction |
| `features.host: true` (single-file Atom host artifact) | `host-bundle` | **yes** *(file)* | no *(file)* | **Bun:** Emits .workspace/bun/dist/host/esm/index.js · **Rust:** Refused at build time (turn off for Rust with t::rust::s::features.host: false) |
| `features.app` (browser / UI layer) | `app-ux-layer` | **yes** *(file)* | no *(file)* | **Bun:** Emits .workspace/bun/dist/app/esm/{index.html,index.js} · **Rust:** Refused on fnode / plain Rust flows; supported on Rust flows with features.cli.app.enabled: true (page built via Bun in .page/) |
| Library types / declarations (`dts` / Rust crate / `.pyi`) | `types-declarations` | **yes** *(file)* | **yes** *(file)* | **Bun:** Emits .d.ts files under dist/default/types/ · **Rust:** Natively typed Rust crate (pub mod core, FlowError, call) |
| `features.cjs` (CommonJS dual-output library) | `cjs-json-bundler` | **yes** *(file)* | n/a | **Bun:** Emits dist/default/{esm,cjs} · **Rust:** JS bundler flags are not applicable to Rust |

## Binaries, Tooling & Lifecycle

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| `fnode cli:compile` (standalone executable) | `cli-compile` | **yes** *(run)* | **yes** *(run)* | **Bun:** bun build --compile -> runnable .workspace/bun/.bin/<name> · **Rust:** cargo build --release stages .workspace/rust/.bin/<name> (+ cli:compile:dev for debug) |
| `fnode install` / `fbin` installation | `fnode-install-fbin` | **yes** *(run)* | **yes** *(run)* | **Bun:** Installs runnable compiled binary into ~/.fnet/bin · **Rust:** Installs runnable native release binary into ~/.fnet/bin |
| Runtime test/CLI pass-through (`bun` / `cargo test`) | `unit-test-passthrough` | **yes** *(run)* | **yes** *(run)* | **Bun:** fnode bun runs inside .workspace · **Rust:** fnode cargo test runs inside .workspace |
| `fnode migrate --dry-run` (node -> bun) | `migrate-cmd` | **yes** *(run)* | n/a | **Bun:** Reports project already uses bun · **Rust:** migrate only moves removed node runtime projects to bun |

## Deploy & Flows

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| Native registry deploy (`npm` / `crates.io`, `dryRun: true`) | `deploy-native-dryrun` | **yes** *(run)* | **yes** *(run)* | **Bun:** type: npm dryRun stages valid package.json with dist/* · **Rust:** Rust nodes: type: crates dryRun stages self-contained crate under .workspace/rust/.out/<name>/, verifies with cargo package --list + cargo publish --dry-run without uploading or bumping version; Rust nodes & flows: type: binary stages host/cross archives + checksums.txt + optional Homebrew formula and type: image builds container images; Rust flows: type: gcs uploads .page/dist/app |
| Atom deploy target (`type: atom`, `dryRun: true`) | `deploy-atom-dryrun` | **yes** *(run)* | no *(run)* | **Bun:** Packs archive and passes dry-run against Atom registry · **Rust:** Refused: cannot publish a rust node yet |
| `fnet create --runtime <rt>` | `fnet-flow-create` | **yes** *(run)* | **yes** *(run)* | **Bun:** Scaffolds fnet.yml + src/index.yml with Bun runtime · **Rust:** Scaffolds fnet.yml + src/index.yml with Rust runtime (s::runtime.type: rust) |
| Flow projects (`fnet build --mode file` with native runtime output) | `fnet-flow-build` | **yes** *(file)* | **yes** *(file)* | **Bun:** Generates native Bun flow (build.js, no rollup.config.mjs) · **Rust:** Generates native Rust flow crate (Cargo.toml, flow_engine.rs, flows/*.rs) |
| Flow execution (`fnet build` + `fnet cli --stdout-format json`) | `fnet-flow-run` | **yes** *(run)* | **yes** *(run)* | **Bun:** Builds and runs native Bun flow returning 2-space pretty JSON on stdout · **Rust:** Compiles native Rust flow crate and runs binary returning 2-space pretty JSON on stdout (byte-identical to Bun) |
| Flow MCP multi-tool server (`tool:` triggers + project resources) | `fnet-flow-mcp-tools` | **yes** *(run)* | **yes** *(run)* | **Bun:** Serves multiple flow tool: triggers + flownet://<name>/{readme,input,flows,bpmn} resources over MCP stdio & Streamable HTTP · **Rust:** Serves multiple flow tool: triggers + byte-identical flownet://<name>/{readme,input,flows,bpmn} resources over MCP stdio & Streamable HTTP |
| Flow runtime guard (`fnet build` refuses unsupported runtimes) | `fnet-unsupported-runtime-guard` | n/a | n/a | **Bun:** Native Bun flow runtime is supported · **Rust:** Native Rust flow runtime is supported |
| Cross-runtime process orchestration (`pipeline:` calling compiled binary) | `cross-runtime-pipeline` | **yes** *(run)* | **yes** *(run)* | **Bun:** Bun flow invokes compiled Bun/Rust binary via pipeline: (NDJSON + --stdout-format json) · **Rust:** Rust binary answers both --cli-mode pipeline and --stdout-format json from a Bun flow |

## CLI Modes

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| Call mode (`--cli-mode call`, `call/1` protocol) | `call-mode` | **yes** *(run)* | **yes** *(run)* | **Bun:** Always compiled in Bun node & flow CLIs; early fd-level stdout diversion on Unix (full JS fallback on Windows), strict input checks, FlowError envelopes · **Rust:** Always compiled with zero extra crates; POSIX dup/dup2 and Windows SetStdHandle/WriteFile diversion, main-thread async catch_unwind, canonical error envelopes |

## Environment & Config

| Feature | Probe | Bun | Rust | Notes |
| --- | --- | --- | --- | --- |
| `.env` file autoload (cwd, `.env.<mode>.local` > `.env.local` > `.env.<mode>` > `.env`) | `dotenv-autoload` | **yes** *(run)* | **yes** *(run)* | **Bun:** Built-in Bun 1.5.0 loader; skips named pipes, expands $VAR / ${VAR:-default}, process env wins · **Rust:** Zero-crate cli_support/dotenv.rs called first in fn main() before threads/secrets/flags; matches Bun 1.5.0 |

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
