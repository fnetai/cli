---
tags:
  - flownet
  - flow
  - fnet
  - rust
  - runtime
  - cargo
  - mcp
  - fbin

summary: |
  Flow projects (`fnet.yml` + `src/index.yml` or `fnet/flows.yaml`) can target the native Rust
  runtime with `fnet create --name <name> --runtime rust` or `features.runtime.type: rust`.
  Flownet compiles the same YAML through `FlowProgramIR` v1 into byte-identical `flows.bpmn`
  and a standalone Tokio + `cli.rs` Cargo binary with verbatim Rust `e::` expressions, local
  `src:` / `crate:` / `bin:` / `pipeline:` / `shell:` calls, all 8 CLI modes (including
  multi-tool MCP servers and project resources), strict runtime isolation, and documented
  differences vs Bun.

queries:
  # Questions
  - "How do I write a flow in Rust?"
  - "Can I write a Flownet flow in Rust?"
  - "How do I create a Rust flow project?"
  - "Does fnet support runtime rust?"
  - "How do e:: expressions work in a Rust flow?"
  - "Which step kinds are supported in Rust flows?"
  - "What is refused in a Rust flow?"
  - "How does a Rust flow differ from a Bun flow?"
  - "Can a Rust flow call Cargo crates or local Rust modules?"
  - "Can a Rust flow serve MCP tools and resources?"

  # Noun/keyword phrases
  - "fnet create --runtime rust"
  - "Rust flow"
  - "native Rust flow"
  - "features.runtime.type: rust in fnet.yml"
  - "Rust flow differences vs Bun"
  - "call: src: in Rust flow"
  - "call: crate: in Rust flow"

  # Imperative/task forms
  - "Write a flow in Rust"
  - "Create a flow project with the Rust runtime"
  - "Compile a Flownet flow to a native Rust binary"
  - "Expose Rust flows as MCP tools"
  - "Call a Cargo crate or local .rs file from a Rust flow"

  # Symptoms
  - "Rust flows cannot call npm packages directly"
  - "Rust flows cannot call Node.js built-ins directly"
  - "which requires a browser UI and is not supported in the Rust runtime"
  - "In Flownet, 'from:' without 'import:' does not select a named function"
---

# Write a flow in Rust

Flow projects (`fnet`) can compile directly to native Rust binaries with zero Node.js or Bun runtime dependency at execution time.

## 1. Quick start

```bash
fnet create --name hello-rust-flow --runtime rust
cd hello-rust-flow
fnet cli --stdout-format json
```

`fnet create --runtime rust` writes `fnet.yml` with `s::runtime.type: rust`, scaffolds `src/index.yml`, and builds the compiled binary under `.workspace/rust/.bin/hello-rust-flow`.

To switch an existing flow project to Rust, set `runtime.type: rust` in `fnet.yml`:

```yaml
# fnet.yml
name: hello-rust-flow
features:
  s::runtime.type: rust
  # profile: debug   # optional during development; release is the default
flows: g::file://./src/index.yml
```

Build, run, and install as an `fbin` binary:

```bash
fnet build
fnet cli --name Ada --stdout-format json
fnet cli:install --yes
```

`fnet deploy` cannot publish a Rust flow yet (`fnetai/cli#532`); use `fnet cli:install` to install the compiled binary on this machine.

## 2. How a Rust flow compiles

Flownet compiles every flow through the shared `FlowProgramIR` v1 frontend (`fnet build --emit-ir` writes `.workspace/rust/flow.ir.json`), emits byte-identical `fnet/flows.bpmn` diagrams across Bun and Rust, and lowers each flow and step into native async Rust modules inside `.workspace/rust/src/flows/`.

User Rust helpers under `src/` referenced by `call: src:<module>` are mounted into `.workspace/rust/src/user_src/` with `#[path = "..."]` instead of being copied. Compiler errors name your own `src/<module>.rs` file directly, and `include_str!` / `include_bytes!` resolve relative to `src/`. Note that `fnet deploy` does not yet run deploy targets for Rust flows (planned separately in `fnetai/cli#532`).

The generated crate uses the same Tokio + `cli.rs` shell as Rust nodes, so every compiled flow binary supports all 8 CLI modes out of the box:

- **Default CLI:** typed/untyped flags, `--json '<object>'` (automatically disabled if `main.params` or `input:` declares `json`), `--help`, `--version`, and `--stdout-format json` (2-space pretty JSON, byte-identical to Bun).
- **`--cli-mode call` (`call/1`):** callable by other Bun or Rust flows via `call: bin:<name>`, draining detached background tasks before exiting.
- **`--cli-mode pipeline`:** `--pipeline-mode lines|full` and `--pipeline-format json|text`.
- **`--cli-mode http`:** `POST /<name>` JSON server with CORS and `--cli-port` / `--cli-host`.
- **`--cli-mode webhook`:** raw-bytes HMAC-SHA256 (`x-hub-signature-256`) webhook server.
- **`--cli-mode websocket`:** concurrent JSON and plain-text WebSocket server with `--ws-heartbeat`.
- **`--cli-mode mcp`:** stdio and Streamable HTTP MCP server (`rmcp`) supporting single-tool `main`, multi-tool `tool:` triggers on multiple flows, and `cli.mcp.resources: true` (`flownet://<name>/{readme,input,flows,bpmn}`, byte-identical to Bun).

## 3. Variables and verbatim Rust `e::` expressions

Plain YAML values and `m::` references work across Bun and Rust. After `v::` or `for::`, a Rust
flow reads a variable path only: a name (including hyphenated names like `first-name`), followed
by `.key`, `[0]`, or `['any key']` (single quotes, double quotes, or plain backticks), each
optionally preceded by `?.` for JavaScript-style optional chaining. Operators, calls, and dynamic
indexes (such as `v::k == 'a'`, `v::n + 1`, `v::s.toUpperCase()`, or `v::a[v.i]`) are Bun-only and
are refused when building a Rust flow — write an `e::` expression instead, which is Rust code on
the Rust runtime:

```yaml
main:
  params:
    - items: [1, 2, 3]
    - factor: 10
  steps:
    - compute:
        assign:
          - total: >-
              e::serde_json::json!(
                v::items.as_array().map(|a| a.iter().filter_map(|x| x.as_i64()).sum::<i64>()).unwrap_or(0)
                * v::factor.as_i64().unwrap_or(1)
              )
    - done:
        return:
          total: v::total
```

- **`e::` is verbatim native Rust:** Flownet rewrites `v::`, `for::`, and `m::` markers outside Rust strings, raw strings, byte/C strings, char literals, and comments without touching Rust paths (`std::`, `serde_json::`) or lifetimes (`'a`).
- **Closure-safe inside `e::`:** `v::` and `for::` markers inside `e::` evaluate infallibly to `serde_json::Value` (`Value::Null` when absent), so they work directly inside closures without `?`.
- **Variable paths after `v::` / `for::`:** Rust reads a name, then `.key`, `[0]`, or `['any key']` (and UTF-16 string indexing such as `v::s[0]`), each also with `?.` before it. Outside `e::`, traversing through a missing or `null` value without `?.` raises a `TypeError` (matching Bun), while `?.` short-circuits the rest of the chain to undefined. Rust also accepts `a.0`, `o.1x`, and hyphenated names like `v::first-name` or `v::o.my-key` (hyphenated names work after `v::` on Rust only — on Bun a dash is a subtraction; names with a dash followed by a digit like `v::n-1` build with a warning on Rust). Operators, method calls, dynamic indexes (`v::a[i]`, `v::a[v.i]`), and unclosed brackets/quotes are refused at build time — write an `e::` expression instead.

## 4. What is supported

- **All core flow steps:** `assign:`, `return:`, `output:` / `input`, `if::` / `elseif::` / `else:`, `switch:`, `for:` (arrays), `steps:`, `next:`, `enabled:`, `parallel:` (`all`, `race`, `any`, `allsettled`, `unordered: true`, and opt-in `cancel: true` — deterministic FIFO order by default, fire-and-forget on early settle unless `cancel: true` is set; see `reference/flows.md` and `reference/rust.md`), `wait:` / `signal:` (standalone steps and modifiers, named signals and `next`, line-of-flows propagation across caller/callee chains, broadcast release, early-signal preservation, and container `steps:`/`if:`/`switch:`/`try:` end-waits — 0 additional Cargo crates), `retry:` (`fixed`, `linear`, `exponential`, `maxDelay`), `sleep:`, `try:` / `except:` / `onerror:` / `raise:`, `modules:` (`use:m::`), `print:`, `http:` (native `reqwest 0.12` with `rustls` + webpki roots, gated on flows that use `http:`), and subflow `call:`. (Both Bun and Rust refuse iterating objects with `for:`, and Flownet has no `for:` range or `break`/`continue`.)
- **Scheduled steps (`schedule:`):** standard 5-field and 6-field (seconds) cron expressions with optional IANA `timezone:` and `enabled:` (validated at build time for literal values and dynamically at runtime via `jiff`), running detached from `main:` with clean cancellation on `SIGINT`/`SIGTERM` and MCP `notifications/cancelled`. See `run-a-step-on-a-schedule.md` and `reference/rust.md`.
- **Interactive prompt steps (`prompt:`):** native terminal and pipe support for 11 Enquirer-compatible types (`input`, `text`, `password`, `invisible`, `number`, `numeral`, `confirm`, `toggle`, `select`, `multiselect`, `list`) with `validate:` / `skip:` Rust closures and automatic secret redaction for `password` / `invisible` answers; in `mcp` mode tools (both `tool:` flows and the single project tool) ask via MCP elicitation and in `a2a` mode skills ask via `input-required`, while the remaining non-interactive modes (`http`, `webhook`, `websocket`, `pipeline`, `call`) refuse immediately with `PROMPT_NOT_ASKED`. See `reference/rust.md`.
- **Hostless `receive: { ask }`:** runs natively in Rust across terminal (TTY with `by` set to OS username), MCP tools (both `tool:` flows and the single project tool, `2025-*` and `2026-07-28`), and A2A v1.0 `input-required` (with `by: "mcp"` / `"a2a"` and `asked: true`), including `until:` timers (including >24.8 days), AS1/AS2/AS8 validation, and pre-prompt secret guards; host-only `receive:` (`message:` / `until:` without `ask:`) stays refused at build time. See `reference/rust.md` and `ask-a-person-at-a-step-of-a-run.md`.
- **Local Rust modules (`call: src:<module>`):** call top-level `pub [async] fn` functions in `src/<name>.rs` or `src/<dir>/mod.rs` (default function `default`, or named functions via `import: src:<module>` + `call: <fn>`). Supports typed `serde` parameters or `serde_json::Value`, list `args` spread across parameters, optional `&crate::Context` when `secrets:` is declared, structured `FlowError`, and panic catching. Only referenced `src/` modules are compiled.
- **Cargo crates (`call: crate:<name>::<fn>`):** declare crates under `dependencies:` in `fnet.yml` and call them with `call: crate:<name>::<fn>` or `import: crate:<name>` + `call: <fn>`.
- **Installed Flownet binaries (`call: bin:<name>`):** invoke any `fbin`-installed Rust or Bun binary over `call/1` with SHA-256 verification, `timeout:`, `maxBytes:`, `env:`, `cwd:`, and `[<step>]` stderr forwarding.
- **External processes (`pipeline:`, `shell:`, and `call: npm:@fnet/shell-flow`):** `pipeline:` runs executables directly without injecting extra flags; `shell:` (and direct `call: npm:@fnet/shell-flow`) implements native `@fnet/shell-flow` core orchestration. For time limits, `fork:` cleanup, `env:` merge, templates, captures, and differences from Bun, see `reference/rust.md` (*`shell:` in a Rust flow*). Both preserve `/dev/tty` by default (`isolate: true` opts into a new process group) and clean up descendant trees on timeout or parent `SIGINT`/`SIGTERM`.
- **Secrets (`secrets:`):** declare secret names in `fnet.yml`, read them via `ctx.secret("my_secret")?` in `e::` or `&crate::Context` in `src:` modules, with automatic error and panic redaction across all 8 CLI modes.
- **Multi-tool, resource & prompt-template MCP flows (`tool:`, `resource:`, `prompt-template:`, `changes:`):** attach `tool:`, `resource:`, or `prompt-template:` metadata to any flow to expose MCP tools, static & RFC 6570 URI-template resources (`list:`, `complete:`, `updates: { every, watch }`), MCP prompt templates (argument validation & coercion, all 5 content block types, and static/flow-backed `complete:`), `changes:` resource-update / `list_changed` notifications, and 2025 `resources/subscribe` + `2026-07-28` `subscriptions/listen` from one binary alongside `cli.mcp.resources: true` (0 additional Cargo crates on `rmcp =3.15.0`).
- **A2A v1.0 agent flows (`skill:`, `agent:`, `--cli-mode a2a`):** attach `skill:` and/or `agent:` triggers to flows and enable `features.cli.a2a: true` to serve A2A v1.0 AgentCard, JSON-RPC task lifecycle, pagination/filtering, cancellation, and `input-required` prompt replay natively on Rust. See `reference/rust.md`.

## 5. What is refused at build time

Flownet enforces strict runtime isolation and fails fast at `fnet build` with actionable errors for unsupported constructs:

- **JavaScript / Node imports:** `npm:` packages and `node:` built-ins are refused. Use Cargo `dependencies:`, local `src/<name>.rs` modules, or `call: bin:<name>`.
- **Browser / JS-only steps:** `form:`, `new:`, and `f::` are refused on the program side.
  For a browser UI on a Rust flow, put the forms in the `app` flow with `features.cli.app.enabled: true` and call backend Rust flows with `call: api:<flow>` — see `give-a-program-a-browser-page.md`.
- **Not yet supported in Rust flows:** `receive:` (host-only durable wait without ask; hostless receive with ask works natively — see section 4).
- **Built-in `shell:` operations not supported on Rust:** `filemap:`.
- **Ambiguous or invalid Rust call signatures:** `from:` without `import:` (use `import:` + `call:` instead), borrowed `&str` parameters (use `String` or `serde_json::Value`), generic functions, `#[cfg(test)]`-only functions, and name collisions between flows and `src/*.rs` modules. (A callee returning a type that does not implement `serde::Serialize` fails during Cargo compilation with a `rustc` `E0277` error rather than a pre-Cargo refusal.)

## 6. Known differences vs Bun

When migrating or maintaining twin flows across Bun and Rust, keep these intentional or runtime-level differences in mind:

| Area | Rust flow | Bun flow |
| --- | --- | --- |
| **HTTP 400 JSON parse errors** | `serde_json` parse error message in 400 JSON body | JS `SyntaxError` message in 400 JSON body |
| **MCP `resources/list` when `resources: false`** | `rmcp` `-32601` method-not-found message | MCP SDK `-32601` method-not-found message |
| **Panics vs runtime type errors** | Caught as `FlowStepError` (`name: "Panic"`) at any recursion depth | JS runtime faults throw `TypeError` |
| **Integers above `2^53` (`#276`)** | Exact 64-bit integer (`i64`/`u64`, e.g. `12345678901234567`) | IEEE-754 float64 rounds above `Number.MAX_SAFE_INTEGER` |
| **Lone surrogates in `--json`** | Refused with exit 1 | Accepted |
| **`print:` non-string formatting** | Compact JS-parity JSON (stream matches Bun: `stdout` in default/server modes, `stderr` in `call`/`pipeline`/MCP stdio) | `console.log` (`util.inspect`) on the same streams |
| **Plain-object `raise:`** | Reads `name`, `code`, and `status` on any raised plain object | Reads `name`/`code`/`status` only on map-form `raise:` |
| **Recursion depth cap** | Capped at 50,000 frames → clean `RangeError` (`Maximum call stack size exceeded`) | Bounded by JS call stack |
| **Missing values inside `e::`** | Absent `v::` / `for::` and missing error fields (`error["code"]`) evaluate to `Value::Null` (YAML `{ k: v::missing }` still omits `"k"`) | `undefined` (omitted by `JSON.stringify`) |
| **`from:` without `import:`** | Refused at build time with a hint to use `import:` | Ignores `call: <fn>` and calls `default` / returns `null` |
| **Default stdout (without `--stdout-format json`)** | Top-level `null` prints nothing; other non-strings print as 2-space pretty JSON | Top-level `null` prints `null`; other non-strings print via `console.log` (`util.inspect`, unquoted keys). Use `--stdout-format json` for byte-identical output. |
| **`http:` TLS trust store & `User-Agent`** | Uses bundled `webpki-roots` only (private CAs via `SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS` are not trusted); default `User-Agent: flownet/<cli version> (rust)` unless overridden; requires Rust `1.88+` | Uses system / Bun trust store (honors `NODE_EXTRA_CA_CERTS`); default `User-Agent: Bun/<version>` |
| **Built-in `shell:` operations** | All 10 non-interactive families (`json::`, `txt::`, `encode::`, `decode::`, `hash::`, `time::`, `assert::`, `env::`, `file::`, `http::`) plus `prompt::` and `pause:` work natively; only `filemap:` remains refused at build time (see `reference/rust.md` for family-level differences such as `time::format` `locale`). | Supports all built-in operations in `@fnet/shell-flow`. |

## Related

- `what-does-flownet-guarantee-about-the-programs-it-starts.md`

- `reference/rust.md`
- `which-runtimes-does-flownet-support.md`
- `create-your-first-flow.md`
- `call-a-node-binary-from-a-flow.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
- `reference/runtime-feature-matrix.md`
