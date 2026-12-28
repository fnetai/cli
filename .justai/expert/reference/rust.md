---
tags:
  - flownet
  - rust
  - runtime
  - fnode
  - cargo
  - fbin
  - reference

summary: |
  The reference for the Rust runtime of `fnode` and `fnet` (`features.runtime.type: rust`):
  how a Rust Core is written (typed `serde` `Input`/`Output` structs or dynamic
  `serde_json::Value`), structured errors (`FlowError`), async detection (`tokio`), Cargo
  crate dependencies in `fnode.yml` / `fnet.yml`, CLI flags, `input:` schema typing,
  `--cli-mode pipeline` / `http` / `webhook` / `websocket` / `mcp` / `call`, `fnode cargo`,
  `fnode install` / `fbin`, custom profiles, and native Rust flows (`fnet create --runtime rust`).

queries:
  # Questions
  - "How do I create a Flownet node in Rust?"
  - "What does a Rust Core look like in Flownet?"
  - "Can a Rust node use typed serde structs or serde_json::Value?"
  - "How do I add Cargo crate dependencies to a Rust node?"
  - "How do I write an async Rust node in Flownet?"
  - "How do I return a structured error from a Rust node?"
  - "How do I run cargo inside a Flownet Rust project?"
  - "How do I install a Rust node as a binary with fnode install?"
  - "Can I build a flow project with runtime rust?"
  - "How do I write a flow in Rust?"
  - "How does --cli-mode pipeline work on a Rust node?"

  # Noun/keyword phrases
  - "fnode create --runtime rust"
  - "Rust runtime reference"
  - "FlowError in Rust"
  - "fnode cargo"
  - "features.runtime.type: rust"
  - "features.runtime.profile"
  - "features.cli.http.enabled"
  - "--cli-mode http Rust"
  - "features.runtime.async"
  - "features.runtime.validate_input"
  - "validate_input"
  - "src/index.rs"

  # Imperative/task forms
  - "Write a typed Rust node in Flownet"
  - "Write a dynamic JSON Rust node in Flownet"
  - "Add a Cargo crate dependency in fnode.yml"
  - "Compile and install a Rust node with fbin"
---

# The Rust runtime (`fnode --runtime rust` & `fnet --runtime rust`)

The Rust runtime lets you write a node's **Core** in Rust (`src/index.rs`, or another file named with `entry:` / `--entry`), or compile a **flow project** (`fnet.yml` + `src/index.yml` / `fnet/flows.yaml`) directly to a native Rust binary, while Flownet generates the **Layers** around it under `.workspace/rust/` (or `.workspace/<name>/` with `--fworkspace` / `features.workspace`): `Cargo.toml`, `src/lib.rs`, `src/bin/cli.rs`, `package.json`, and an `fbin`-ready binary in `.workspace/<name>/.bin/`.

Flownet keeps each project's build/call chain strictly inside one runtime: Rust nodes and Rust flows compile purely with Cargo (`dependencies:` crates and local `src/*.rs` modules) and invoke other runtimes only across process boundaries (`call: bin:<name>` over `call/1` or `pipeline:`). See `write-a-flow-in-rust.md` for the full Rust flow guide.

## Create and run a Rust node

```bash
fnode create --name hello-rs --runtime rust
cd hello-rs
fnode cli --name Ada --stdout-format json
```

`fnode create` writes `fnode.yml` with `s::runtime.type: rust`, scaffolds `src/index.rs`, and builds a release binary.

## Writing the Core (`src/index.rs`)

The generated `src/lib.rs` includes your Core via `#[path = "..."] pub mod core;`, so Rust compiler diagnostics point directly at your source file and sibling modules placed next to it resolve naturally.

Your Core must expose one function:

```rust
pub fn default(input: I) -> Result<O, E>
// or
pub async fn default(input: I) -> Result<O, E>
```

where `I: serde::de::DeserializeOwned`, `O: serde::Serialize`, and `E: Into<Box<dyn std::error::Error>>`. The generated `lib.rs` wraps `core::default` in a uniform `call(serde_json::Value) -> Result<serde_json::Value, Box<dyn Error>>` adapter, so **both typed structs and dynamic `Value` work with the same Layers**:

### Typed Core (recommended)

```rust
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct Input {
    #[serde(default = "default_name")]
    pub name: String,
}

fn default_name() -> String {
    "world".to_string()
}

#[derive(Serialize)]
pub struct Output {
    pub message: String,
}

pub fn default(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    Ok(Output {
        message: format!("Hello, {}!", input.name),
    })
}
```

### Dynamic JSON Core (`serde_json::Value`)

```rust
use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    let name = input.get("name").and_then(Value::as_str).unwrap_or("world");
    Ok(json!({ "message": format!("Hello, {name}!") }))
}
```

## Structured errors (`FlowError`)

The generated crate root provides `crate::FlowError` with optional `name`, `code`, and `status` fields for Rust library callers:

```rust
use crate::FlowError;

pub fn default(input: Input) -> Result<Output, FlowError> {
    if input.item == "matcha" {
        return Err(FlowError::new("The counter has no matcha")
            .with_name("item.unknown")
            .with_code("NOT_ON_MENU")
            .with_status(404));
    }
    Ok(Output { item: input.item })
}
```

When the CLI receives an `Err`, it writes `Error: <message>` to stderr and exits with code `1` (`name`, `code`, and `status` are carried on the Rust `FlowError` value for library callers and are not printed by the CLI in default text mode). Pass `--cli-error-format json` (or set `features.cli.error_format: json`) to emit `{"error":{"message", "name"?, "code"?, "status"?}}` on stderr in `default` and `pipeline` modes.

## Async Cores (`tokio`)

If your Core declares a top-level `pub async fn default`, Flownet automatically detects it (ignoring comments, string/char literals, and nested `impl` blocks), adds `tokio = { version = "1", features = ["rt-multi-thread", "macros", "io-std", "io-util", "time"] }` to `Cargo.toml` (so `tokio::time::sleep` and `tokio::time::timeout` work out of the box without extra `dependencies:`, matching Bun's `setTimeout`), and generates an async `call` and `#[tokio::main]` CLI entry. Sync Cores pull no async runtime.

You can override detection explicitly with `features.runtime.async: true` or `false`.

## Cargo crate dependencies (`dependencies:`)

Declare external crates in `fnode.yml` as a map (or list of `{ package, version, features }` objects). `serde` (with `derive`) and `serde_json` are always included and merged cleanly if you customize them:

```yaml
name: hex-node
features:
  s::runtime.type: rust
dependencies:
  hex: "0.4"
  chrono:
    version: "0.4"
    features: ["serde"]
```

Always quote minor/patch version strings (e.g. `"0.4"`, `"0.10"`). Integer versions (e.g. `serde: 1`) are accepted as `"1"`, while unquoted float versions are refused because YAML drops trailing zeros (`0.10` becomes `0.1`).

## CLI flags, `input:` schema, and pipeline mode

The generated binary supports:

- `--<key> <value>` and `--<key>=<value>`
- `--flag` (`true`) and `--no-flag` (`false`)
- Dot-nested keys (`--user.name Ada` → `{"user":{"name":"Ada"}}`) and whole-object JSON flags (`--opts '{"a":5}'`) deep-merge into nested objects from `--json` (with arrays replaced rather than concatenated, matching Bun).
- Repeated keys (`--items latte --items tea` → `{"items":["latte","tea"]}`)
- `--json '<json-object>'` (deep-merged with any additional flags; a lone non-object JSON value is still passed through for compatibility, while combining a non-object `--json` with CLI flags logs a stderr warning and uses the flags)
- `--stdout-format json` (2-space indented JSON matching Bun byte-for-byte for both nodes and flows, including `null\n` for top-level `null`, since #322) or `pretty` (default: top-level `null` prints nothing, strings print raw, and other non-string values print as 2-space pretty JSON; without `--stdout-format json`, Bun's `util.inspect` formatting remains an intentional difference)
- `-V` / `--version` and `-h` / `--help` (when `input:` is defined, `--help` prints a curated `Input:` section listing `--<flag>`, types, `(required)`, descriptions, defaults, enums, nested dotted keys, and resolved local `$ref` metadata; `--help=schema` prints the raw `input:` schema as JSON even when `validate_input: false`; Bun prints the schema as YAML)

### How a Rust program reads a flag

- **Exact name first, then other spelling:** `two-words` and `twoWords` find each other at every segment, including behind `--no-`. Acronyms such as `--http-port` do **not** match `HTTPPort`.
- **Program-own options stay as written:** `--cli-port`, `--cli-host`, `--webhook-secret`, and other mode options are never respelled, so a declared `webhookSecret` cannot shadow the server's HMAC secret.
- **Short flags and negation:** A single-letter declared property accepts `-x`. `--no-x` checks `no-x` exact, then `x` exact, then `noX`, then `x` alternate spelling.
- **Reserved names and stop:** `-h`, `--help`, `--help=schema`, `-V`, and `--version` always win over schema properties. Empty names (`--=x`, `--no-`) and `__proto__`, `constructor`, or `prototype` are refused. `--` stops flag parsing.
- **Missing values and booleans:** A flag needing a value fails with `Missing value for --<flag>` (also for `--stdout-format` and `--cli-mode`; a token starting with `--` is not taken as a value). Strict booleans accept only `true` or `false` (`--b=1`, `--b=yes`, and `--no-b=false` are refused; a following `-` starts the next flag).
- **Numbers:** Typed number properties accept `1e3`, `3.0`, `0x10`, `007`, and `+5`. Untyped properties keep `007` as text.
- **Type lists:** When `string` is listed, numbers parse if a numeric type is also listed and everything else (`null`, `true`, `false`, `["a","b"]`, `{"a":1}`) stays text regardless of type order. Without `string`, types are tried in order: `null`, `boolean`, `integer`, `number`, JSON object, array.
- **Arrays:** A `[...]` word parses as a list; any other word is parsed as one item (never nested recursively). An invalid non-`[` item (such as `--li x`) is validated as an item so the error points at `/li/0`.
- **Repeated flags:** Decided by the two values, not schema type order. Existing list → append; both objects → deep merge; both booleans → last wins; first flag overriding a leaf from a JSON object flag (`--o '{"i":9}' --o.i 3`) → replace; otherwise → list of both so validation decides.
- **Local `$ref` and cycles:** Properties beside `$ref`, required fields, descriptions, and recursive schemas work at any depth. Defaults are taken only from the property itself, never from behind `$ref`.

#### Changed on purpose

- Missing flag value (`--s`, `--i`, `--stdout-format`): before `""` or type error; after `Missing value for --<flag>` (`--s=` and `--s ""` stay `""`).
- Booleans (`--b yes`, `--b=1`, `--no-b=false`): before accepted or set `no-b`; after refused (strict `true`/`false` only; `--no-b=` refused).
- Unions containing `string` (`[array, string]`, `[object, string]`, `[boolean, string]`): before depended on type order; after `["a","b"]`, `{"a":1}`, and `true` stay text regardless of order.
- Repeated flags (`--ba a --ba b`, `--bs a --bs b`, `--ba a --no-ba`, `--li 2 --li [1]`): before dropped first value or depended on type order; after decided by value (`["a","b"]`, refused, refused, `[2,1]`).
- Scalar boolean repeats (`--b --no-b --b`): before refused; after last wins (`true`).
- `--cli_mode` without server mode / `--cli-mode --name ab`: before leaked into input or consumed `--name`; after handled unconditionally and refuses `--`-prefixed mode values.
- Node declaring `input.properties.json`: before `--json` could be hijacked; after treated as the node's own `json` property.
- Bun `--fargs` / `--ftag` (and `=` forms): before stayed in validated args and broke `additionalProperties: false`; after stripped before validation and stop at `--`.

### Typing and JSON Schema validation from `input:` schema

When `fnode.yml` defines an `input:` JSON Schema, the CLI parses each flag according to its declared property type — for example, a `string` property always stays a string (`--name 007` → `"007"`, `--name true` → `"true"`), and an `integer` property parses directly as `i64`/`u64` without floating-point precision loss. Without an `input:` schema, the raw-string fallback retries all CLI flags as strings at once (so mixed typed structs like `{ name: String, count: i64 }` should declare `input:` to type each field individually). Unexpected positional arguments fail with an error rather than being ignored. Type-coercion failures on CLI flags (e.g. `--count abc`) flow into schema validation as `type` errors rather than aborting early. Violations are printed to stderr in Ajv's `Validation Errors:` shape (`instancePath`, `schemaPath`, `keyword`, `params`, `message`) with exit code `1`.

#### Which JSON Schema keywords does `input:` support?

For covered JSON Schema 2020-12 schemas, Flownet generates a standalone Rust validator (`mod __fnet_validate_own`) from the same shared schema model used by Bun (`src/builder/schema/`): `type` (single or list), `nullable`, `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern`, `format`, `items`, `prefixItems`, `contains`, `minContains`, `maxContains`, `minItems`, `maxItems`, `uniqueItems`, `properties`, `required`, `additionalProperties`, `patternProperties`, `propertyNames`, `minProperties`, `maxProperties`, `dependentRequired`, `dependentSchemas`, `dependencies`, `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, local JSON Pointer `$ref` and `$anchor` (including recursive schemas), boolean schemas, and `default`. It requires **no `jsonschema` crate**.

Measured cost on macOS arm64 cold `--release` (small node with `input:`, fresh `CARGO_TARGET_DIR`): **`3.87s` / `811,920` bytes (`0.77 MiB`)** with own validator and no regex, **`3.82s` / `2,517,680` bytes (`2.40 MiB`)** with own validator + `regex` (`format: email`), vs **`19.48s` / `8,407,728` bytes (`8.02 MiB`)** previously with the removed `jsonschema` crate (`contains`).

#### Which patterns and formats work on Rust?

All `ajv-formats` `"full"` formats are built in (unknown formats are ignored). `regex = "1"` is added only when a translated `pattern` or regex-backed `format` is used (all patterns pass through an allowlist JS-to-Rust translator so `\d`/`\w`/`\s`/`.`/`\b`/`\B` and class operators match JavaScript, and non-`url` format regexes use ASCII `a-zA-Z`/`[0-9]` instead of Unicode `(?i)`/`\d`). Patterns the allowlist translator declines (lookahead, lookbehind, backreferences, `\p{…}`, named groups, empty character classes, large repetitions) and `format: "regex"` use `regress = "0.12"` (added only when used, compiled once per pattern via `OnceLock`). Every valid JavaScript `/u` regex pattern works on Rust.

#### How it differs from Ajv and Bun

- Matches Bun/Ajv error messages, `params`, `schemaPath`, error order, `default` filling (including `then`/`else`/`prefixItems`/`patternProperties`/`additionalProperties` and filling `$ref` targets), and `multipleOf` union semantics (exact decimal digit-by-digit OR `f64` quotient `< 1e21`).
- When a `$ref` target lies on a cycle and can be reached from more than one branch or rule of the same value, Flownet memoizes `(place, value) -> errors` per run (guarded by a defaults-written counter that replaces the map on every `serde_json::Map` insert so cached addresses are invalidated and capacity shrinks back).
- **1,000-error cap:** `anyOf`/`oneOf` cap collected branch errors at `1,000` before appending the summary line (`1,001` total), and memoized places stop appending once the caller's error list reaches `1,000` (so in `then`/`else` on an already-full list, the extra `if` summary line may be omitted). This is an intentional difference from Ajv above `1,000`.
- **`regress` notes:** `format: "regex"` accepts `\b{2}` and `a\B{1}` on Rust (rejected in JS), and `regress` has no backtracking limit on pathological patterns (same as JS/Bun).
- Object key iteration order differs for numeric-looking keys (`"10"` before `"a"` in JS vs text order in `serde_json`).

#### What happens with a keyword Flownet does not support?

Flownet no longer uses the `jsonschema` crate on Rust (for either `input:` validation or MCP tool schema validation). If a reachable schema uses an uncovered keyword (e.g. `unevaluated*`, `$dynamicRef`, `$recursiveRef`, external `$ref`, subschema `$id`), a `multipleOf` divisor exceeding `u64::MAX`, or an unguarded same-value recursive `$ref` cycle, the build fails with an error naming the JSON Pointer path, the keyword, and `features.runtime.validate_input: false`. Invalid schemas fail the build naming every fault and its JSON Pointer path. Unused `$defs`/`definitions` entries skip uncovered-keyword, pattern, and `$ref` resolution checks while still enforcing meta-schema shape rules.

#### How to turn input validation off

`features.runtime.validate_input` defaults to **ON** on both Bun and Rust across `default`, `call/1`, `pipeline` (`--pipeline-format json`), `http`, `webhook`, and `websocket` modes. Server/pipeline validation errors name only the field path and keyword/message and never echo client-sent values. Set `features.runtime.validate_input: false` to disable input validation across all modes.

Known CLI differences vs Bun:
- Validation errors are printed to stderr in both Rust and Bun (since #265; no ANSI escapes when piped). Both runtimes also parse JSON object flags (`--opts '{"a":5}'` deep-merged over `--json`, since #272) and wrap single-value `array`-typed flags (`--tags x` → `["x"]`).
- Structured error facts (`call/1` and `--cli-error-format json`): with a text `code` and a whole `status` in `0`–`65535`, both runtimes emit the same JSON line. Outside that range: a numeric `code` stays a number on Bun and becomes text on Rust (`5` → `"5"`); a `status` that is not a whole number in `0`–`65535` is kept on Bun and omitted on Rust; an empty `code` (`""`) is kept on Bun and omitted on Rust.

### Pipeline mode (`--cli-mode pipeline`)

Unlike Bun (which requires `features.cli.pipeline.enabled: true`), Rust builds include `--cli-mode pipeline` **by default** with no extra config. To omit pipeline mode from a Rust binary, opt out explicitly with `features.cli.pipeline: false` or `features.cli.pipeline: { enabled: false }` (it is then removed from `--help` and `--cli-mode pipeline` exits `1` with `Unknown CLI mode: pipeline`, matching Bun).

In `default` mode the CLI never reads stdin, so it never blocks when invoked under a parent process with an open pipe. To process stdin in pipeline mode, pass `--cli-mode pipeline`:

- `--pipeline-mode lines` (default, also `--pipeline_mode`): processes stdin line by line, skipping blank lines (empty or ASCII space/tab only after stripping `\r\n`/`\n`) in JSON mode and parsing every other line as-is (so BOM-only or NBSP-prefixed lines error on both Bun and Rust), treating lone `\r` as part of the line (stripping `\r` only before `\n`). Any failed or panicking line (both sync and async Rust Cores) is reported on stderr (`Error processing line: ...`, with the default Rust panic banner suppressed) and the pipeline continues with subsequent lines (exiting `0` once stdin ends — note this changed from earlier Rust builds that aborted on errors with exit `1` or panics with exit `101`, aligning with Bun). Before reading stdin, pipeline mode diverts stdout to stderr (reusing `call/1`'s fd/handle diversion on Unix and Windows) so stdout carries only pipeline results while flow `print:` steps, Core `println!`, `print_steps`, and inherited child-process stdout go to stderr. Real stdin read errors (e.g. `EISDIR`/`EIO`) exit `1`; downstream `EPIPE` (e.g. `| head -1`) stops quietly with exit `0` (in `default` mode as well as `pipeline` mode).
- `--pipeline-order input|completion` (default `input`, also `--pipeline_order`) and `--pipeline-concurrency <n>` (default `256`, strict positive decimal integer `1..=65536`, also `--pipeline_concurrency`): async Rust nodes and native Rust flows drive up to `n` lines concurrently on the multi-threaded runtime's main task (so non-`Send` futures and `tokio::task::block_in_place` both work) with bounded stdin backpressure, emitting results in input order (`input`) or completion order (`completion`), matching Bun. Async Rust lines overlap only while Cores yield at `.await` points (a Core that blocks its thread runs lines one at a time, like `main`). Sync Rust nodes accept and validate both flags and run sequentially (`1`). Passing a bare `--pipeline-mode`, `--pipeline-format`, `--pipeline-order`, or `--pipeline-concurrency` with no value exits `1` with `Error: Missing value for --<flag>` on both Bun and Rust; when hyphen and underscore spellings are mixed, the last occurrence wins on both runtimes. With `n > 1`, side-effect order across concurrent lines is not deterministic; use `--pipeline-concurrency 1` for fully deterministic side effects.
- `--pipeline-mode full`: reads the entire stdin payload (e.g. multiline JSON or full text) as one input; prints pretty JSON when `--pipeline-format json` and exits `1` on error (`Error processing input: ...`).
- `--pipeline-format json` (default) or `text` (also `--pipeline_format`): in `text` format, passes each line or full payload as `{ "data": "..." }`; invalid UTF-8 bytes are decoded lossily to `U+FFFD` like Bun. Unless `features.runtime.validate_input: false` is set, JSON payloads are validated and have schema defaults applied (reporting `Error processing line: ...` and continuing in `lines` mode, or `Error processing input: ...` and exiting `1` in `full` mode), while `text` format skips both schema validation and defaults.
- In `default` mode, `--pipeline-mode`, `--pipeline-format`, `--pipeline-order`, and `--pipeline-concurrency` (and their underscore forms) are still passed through to Core input unchanged. On both Bun and Rust, `--` ends option parsing: arguments after `--` are never read as pipeline flags or CLI-reserved flags (`--cli-mode`, `--stdout-format`, `--json`, `--help`, `--version`).

Known differences vs Bun in pipeline mode:
- Both Bun and Rust validate and fill schema defaults on each JSON pipeline input (`lines` and `full`) unless `features.runtime.validate_input: false` is set (`fnetai/cli#269`).
- `--pipeline-format text` skips both schema validation and schema defaults.
- Non-string results in `text` format are printed as pretty JSON in Rust (Bun prints via `Bun.inspect(..., { depth: 2 })`).
- Sync Rust nodes run sequentially (`1`) while accepting and validating `--pipeline-order` and `--pipeline-concurrency`; async Rust nodes and Rust flows run concurrently up to `--pipeline-concurrency` like Bun.

```bash
printf '{"name":"Ada"}\n{"name":"Grace"}\n' | fnode cli --cli-mode pipeline
printf '{\n  "name": "Full"\n}\n' | fnode cli --cli-mode pipeline --pipeline-mode full
printf 'hello\n' | fnode cli --cli-mode pipeline --pipeline-format text
```

### HTTP server mode (`--cli-mode http`)

Enable HTTP mode in `fnode.yml` with `features.cli.http.enabled: true` (HTTP crates — `tokio`, `hyper`, `hyper-util`, `http-body-util`, `socket2` — are only added to `.workspace/rust/Cargo.toml` when enabled, keeping existing projects unchanged):

```yaml
name: quote-node
features:
  s::runtime.type: rust
  cli:
    port: 3000
    host: 127.0.0.1
    http:
      enabled: true
      # path: custom  # optional; defaults to /<project-name>
```

- Serves `POST /<name>` (or `/<cli.http.path>`, exact request-target match including query string and absolute-form URLs) with JSON request body and compact JSON `200` response; runs `input:` JSON Schema validation and fills defaults unless `features.runtime.validate_input: false` (matching Bun; returns `400` without echoing sent values).
- Sets CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type`) on every application response.
- Dispatch order matches Bun: protocol-level `400` for HTTP/1.1 without `Host` or requests with both `Content-Length` and `Transfer-Encoding`; `OPTIONS` (any path) → `200` empty body; non-`POST` → `405` `{"error":"Method not allowed"}`; wrong path (including query string or absolute-form target) → `404` `{"error":"Not found"}`; invalid JSON, empty body, or JSON nesting depth > 128 → `400` `{"error":"<message>"}`; Core error or Core panic (sync or async) → `500` `{"error":"<message>"}`.
- Port/host precedence matches Bun: `--cli-port`/`--cli_port` & `--cli-host`/`--cli_host` (including bracketed IPv6 literals like `[::1]`) > `<BIN>_PORT`/`<BIN>_HOST` (derived from `cli.bin` / `name` using Bun's exact naming rules when `cli.port` or `cli.host` is declared in `fnode.yml`) > `cli.port`/`cli.host` > `3000` / dual-stack `[::]` with `IPV6_V6ONLY` disabled (falling back to `0.0.0.0` when IPv6 is unavailable). Supports `--cli-port 0` (binds an ephemeral port and prints `HTTP server started on port <port> (native http)`).
- Supports concurrent requests (parallel for both sync and async Cores) and HTTP/1.1 keep-alive (idle keep-alive connections and incomplete request headers time out after 12 s via `hyper` `header_read_timeout`; Bun closes idle keep-alive connections at ~6 s, and a pooled client reusing a connection right as it closes can see `ECONNRESET`). Installs no custom `SIGINT`/`SIGTERM` handler (default OS signal disposition, matching Bun so supervisors such as systemd see clean signal termination rather than a non-zero exit code). Server log writes ignore both stdout and stderr write errors (`EPIPE` / broken stderr) so closing a downstream pipe reader (`| head -2`) or dropping stderr never panics or stops the server.

Known differences vs Bun in HTTP mode:
- JSON number output uses JS `JSON.stringify` formatting across all Rust modes (`1.0` → `1`, `-0.0` → `0`, non-finite floats → `null`, ECMA-262 scientific/fixed thresholds, round-to-even ties, and exact `serde_json` `float_roundtrip` input parsing, since #276/#358), and both Rust nodes and flows preserve JSON object key insertion order (`serde_json` `preserve_order`, matching Bun, since #430). Remaining `serde_json` differences: exact 64-bit integers beyond `2^53` stay exact instead of rounding to IEEE-754 float64, while input parsing of float overflow such as `1e400` and lone UTF-16 surrogates still follow `serde_json` rules.
- JSON parse error messages come from `serde_json` rather than JavaScriptCore.
- A leading slash on `cli.http.path` or `cli.mcp.path` (e.g. `path: /custom`) is normalized to `/custom` in both Bun and Rust (since #402).
- When `[::]` is already held by an IPv6-only socket, Bun falls back to IPv4 whereas Rust exits with `AddrInUse`.
- On a truncated request body followed by TCP half-close, both Bun (without CORS headers) and Rust (with CORS headers) return `400`.
- Both Bun and Rust validate `--cli-port` strictly as a `0`–`65535` integer (trimmed whitespace accepted; non-numeric values like `abc`, floats, hex, and out-of-range values exit `1`), and `--ws-heartbeat` as a non-negative integer.

### Webhook server mode (`--cli-mode webhook`)

Enable webhook mode in `fnode.yml` with `features.cli.webhook.enabled: true` (adds `hmac`, `sha2`, `hex`, and the shared HTTP crates — `tokio`, `hyper`, `hyper-util`, `http-body-util`, `socket2` — to `.workspace/rust/Cargo.toml` only when enabled):

```yaml
name: hook-node
features:
  s::runtime.type: rust
  cli:
    webhook:
      enabled: true
```

- Flags & env (in `default` mode these pass through to Core input unchanged):
  - `--webhook-path` / `--webhook_path`: endpoint path (default `/webhook`).
  - `--webhook-secret` / `--webhook_secret` > `WEBHOOK_SECRET`: HMAC-SHA256 secret. Prefer `WEBHOOK_SECRET` (or `secrets:`) over `--webhook-secret`, because command-line arguments are visible in process listings (`ps`). When omitted, signature verification is disabled and logged on startup. A `WEBHOOK_SECRET` value that is not valid UTF-8 is decoded lossily (U+FFFD) and used as the key, as Bun does; it never turns verification off.
  - `--webhook-signature-header` / `--webhook_signature_header`: signature header name (default `x-hub-signature-256`), matched case-insensitively on incoming requests while preserving original casing in CORS `Access-Control-Allow-Headers: Content-Type, <header>` and `401` errors.
  - `--cli-port` / `--cli-host`, `cli.port` / `cli.host`, `<BIN>_PORT` / `<BIN>_HOST`, dual-stack `[::]` default bind, `--cli-port 0`, default OS signal disposition, HTTP/1.1 `Host` check (`400`), `Content-Length`+`Transfer-Encoding` rejection (`400`), and 16 KiB header cap (`431`) are shared directly with HTTP mode.
- Startup stdout prints three lines matching Bun: `Webhook server started on port <bound>`, `Webhook endpoint: <path>`, and `Signature verification: enabled (header: <header>)` (or `disabled (no secret provided)`).
- Dispatch order matches Bun: `OPTIONS` (any path) → `200` empty body; non-`POST` → `405` `{"error":"Method not allowed. Use POST."}`; wrong request target (including query string or absolute-form URL) → `404` `{"error":"Not found. Use <path>"}`; HMAC-SHA256 verification over exact raw wire bytes **before** JSON parsing (strict lowercase `sha256=<64 hex>`, constant-time comparison via `hmac::Mac::verify_slice`) → missing `401` `{"error":"Missing signature header: <header>"}` or mismatch `401` `{"error":"Invalid signature"}`; JSON parse (no `input:` validation) → invalid/empty `400` `{"error":"Invalid JSON payload"}`; parallel Core execution (sync & async, panics caught) → `200` compact JSON or `500` `{"error":"<message>","type":"processing_error"}`.
- Known differences vs Bun in webhook mode (in addition to HTTP mode's exact >`2^53` integers / `serde_json` input parsing and `[::]` `AddrInUse` on Linux):
  - Rust refuses a non-ASCII `--webhook-signature-header` at startup (exits `1`).
  - JSON payloads with 128 or more nested containers (depth limit 128; 127 nested containers + leaf accepted, 128 refused) return `400` in both Rust (`serde_json`) and Bun (since #278).

### WebSocket server mode (`--cli-mode websocket`)

Enable WebSocket mode in `fnode.yml` with `features.cli.websocket.enabled: true` (adds `tokio-tungstenite`, `futures-util`, `socket2`, and `tokio` with `net`/`time`/`sync` to `.workspace/rust/Cargo.toml` only when enabled, with zero TLS/C dependencies):

```yaml
name: ws-node
features:
  s::runtime.type: rust
  cli:
    websocket:
      enabled: true
```

- Flags & env (in `default` mode these pass through to Core input unchanged):
  - `--ws-heartbeat` / `--ws_heartbeat`: ping interval in milliseconds (default `30000`; pass `0` to disable heartbeat pings).
  - `--cli-port` / `--cli-host`, `cli.port` / `cli.host`, `<BIN>_PORT` / `<BIN>_HOST`, `--cli-port 0`, and default OS signal disposition are shared with HTTP and webhook modes. New projects created with `fnode create --runtime rust` set `s::cli.host: 127.0.0.1` so servers bind localhost by default; existing projects without a host keep binding dual-stack `[::]` and print `listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict` on stderr at startup (Flownet 2.0 flips the built-in default to loopback).
- Startup & lifecycle stdout (matching Bun): prints `WebSocket server started on port <bound>`, followed by `Heartbeat interval: <N>ms` (omitted when `--ws-heartbeat 0`), and logs `WebSocket client connected`, `Terminating inactive client` (on missed pong), and `WebSocket client disconnected`.
- Accepts WebSocket upgrades on any path and from any origin with no authentication (place behind a reverse proxy or bind `--cli-host 127.0.0.1`). Echoes the first requested `Sec-WebSocket-Protocol` subprotocol when provided (matching Bun's `ws`). Caps handshake headers at 16 KiB (`431`) with a 12-second handshake timeout (shared with HTTP/webhook `header_read_timeout`), replies `426 Upgrade Required` to plain HTTP / non-upgrade requests, `405` to non-`GET` upgrade requests, and `400` to missing/invalid `Sec-WebSocket-Key` or `Sec-WebSocket-Version`.
- `Text` frames must be valid UTF-8 (invalid UTF-8 closes with code `1007`, matching Bun); `Binary` frames are decoded lossily as UTF-8. Valid JSON payloads are passed directly to Core (skipping `input:` schema validation, matching Bun), while non-JSON payloads (including empty `""`) are wrapped as `{"data":"<text>"}`.
- Accepts frames and messages up to 100 MiB (matching `ws`), closing with RFC 6455 close codes `1009` (message too big), `1007` (invalid UTF-8 in text), or `1002` (protocol error). Abrupt TCP disconnects without a close handshake are silent on stderr. Server modes ignore stdout write errors (`EPIPE`) so closing a downstream pipe reader (`| head -2`) does not stop the server.
- Runs messages concurrently across clients and across multiple in-flight messages on the same connection (sync and async Cores, with panics caught): replies on a single connection are sent as each run finishes and can arrive out of order (include a correlation `id` if pairing is needed). A Core error or panic sends `{"error":"<message>","type":"processing_error"}` and keeps the connection open.
- Known differences vs Bun in WebSocket mode:
  - JSON number formatting matches Bun (since #276/#358, keeping exact >`2^53` integers); both Rust (`serde_json`) and Bun (since #278) enforce the 128-level nesting depth limit.
  - Rust requires `HTTP/1.1` and `Sec-WebSocket-Version: 13` per RFC 6455 (`tungstenite`), returning `400` for `HTTP/1.0` or `Sec-WebSocket-Version: 8` upgrades (whereas `ws` accepts them).
  - Rust validates `--ws-heartbeat` strictly as a non-negative integer (`u64`) and exits `1` on invalid values (such as `abc` or `-5`), whereas Bun coerces non-numeric/negative values to disable heartbeat (both runtimes reject a bare `--ws-heartbeat` flag with exit `1`).

### MCP server mode (`--cli-mode mcp`)

Enable MCP mode in `fnode.yml` with `features.cli.mcp.enabled: true` (or by setting `features.cli.mcp.resources: true`, which also turns MCP mode on). When enabled, Flownet pins the official Rust MCP SDK (`rmcp = "=3.15.0"`, requiring Rust `1.89+` due to its `uuid 1.29` dependency) with both `transport-io` and `transport-streamable-http-server` along with `tokio`, `libc`, `socket2`, `hyper`, `hyper-util`, `http-body-util`, and — when needed — `regex` (when translated patterns or regex-backed formats are used), `regress` (when lookaround/backreference patterns or `format: "regex"` are used), and `tokio-tungstenite` + `futures-util` (only when `cli.mcp.ws: true`), strictly in MCP-enabled projects:

```yaml
name: quote-node
features:
  s::runtime.type: rust
  cli:
    host: 127.0.0.1
    port: 3000
    mcp:
      enabled: true
      resources: true   # serves flownet://<name>/readme & flownet://<name>/input
      # path: mcp       # optional; defaults to /mcp
      # hosts: [tools.example.com]
      # origins: [app.example.com]
      # session_idle: 1800
      # http: true      # optional POST /<path>/input
      # ws: true        # optional WS /<path>/ws
      tool:
        title: "Quote lookup"
        annotations:
          readOnlyHint: true
        output: true    # uses project output: schema and returns structuredContent
```

- **Transports:** supports `--mcp-transport stdio` (default) and `--mcp-transport http` (also `--mcp_transport`). In `default` mode `--mcp-transport`, `--cli-port`, `--cli-host`, and `--cli-verbose` pass through to Core input unchanged. Any unsupported transport prints `Unknown MCP transport type: <name>` / `Supported types: stdio, http` and exits `1`.
- **Streamable HTTP (`--mcp-transport http`):**
  - Serves both MCP protocol eras at `/<path>` (default `/mcp`, configured via `cli.mcp.path`): `2025` stateful sessions (`Mcp-Session-Id` issued on `POST initialize` or `[initialize]` batch, echoed on `200` responses, reused on `POST`/`GET`/`DELETE`, re-initialize on an existing session → `400` `-32600`, unknown/expired session → `404` `-32001`, missing session → `400` `-32000`, notifications → `202`, `GET` with `Accept: text/event-stream` opens a standalone SSE stream, `DELETE` closes the session, atomic JSON-RPC batches on an active 2025 session return `200 text/event-stream` or `202` for notification-only batches and reject empty/malformed/2026 batches with `400` `-32600` before executing any element, idle sessions evicted after `cli.mcp.session_idle` seconds, default `1800`) and `2026-07-28` stateless requests (`server/discover` and `tools/call` with `MCP-Protocol-Version` + `Mcp-Method`/`Mcp-Name` headers returning `200 application/json`).
  - `Accept`, `Content-Type` & methods: `POST` requires both `application/json` and `text/event-stream` (`406` `-32000` otherwise) and `Content-Type: application/json` (`415` `-32000` otherwise); `GET` requires `Accept: text/event-stream` (`406` `-32000` otherwise); `OPTIONS` and other methods return `405 Method Not Allowed` (`Allow: GET, POST, DELETE`, JSON-RPC `-32000`) with no CORS headers, matching Bun.
  - **DNS-rebinding protection (Host & Origin guards):** applied to **every** endpoint (`/<path>`, `/<path>/input`, `/<path>/ws`) before any request body is read; duplicate `Host` headers and disallowed Host/Origin values return `403` JSON-RPC `-32000`. On loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`), only loopback hosts/origins plus any entries in `cli.mcp.hosts` / `cli.mcp.origins` (matched case-sensitively, matching Bun; non-`http`/`https` `<scheme>://*` origin wildcards are supported) are allowed. New projects created with `fnode create --runtime rust` write `s::cli.host: 127.0.0.1`, so loopback binding and Host/Origin guards are active by default. **Security note:** existing projects with neither `--cli-host` nor `cli.host` keep binding all interfaces for backward compatibility and print `listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict` on stderr at startup (Flownet 2.0 flips the built-in default to loopback). When bound to all interfaces without `cli.mcp.hosts` or `cli.mcp.origins`, Host and Origin checks are disabled (matching Bun) — pass `--cli-host 127.0.0.1`, set `cli.host: 127.0.0.1`, or configure `cli.mcp.hosts` / `cli.mcp.origins`. Inside containers, pass `--cli-host 0.0.0.0` explicitly.
  - **Companion endpoints:** `cli.mcp.http: true` enables `POST /<path>/input` (raw JSON up to 128 MiB by default, overridable via `features.cli.max_body` / `--cli-max-body`, `413` above, matching `Bun.serve`; invalid JSON / depth > 128 → `400 {"error":"..."}`; Core → `200 application/json` or `500 {"error":"..."}`); `cli.mcp.ws: true` enables WebSocket upgrades at `/<path>/ws` (payloads up to 16 MiB by default, overridable via `features.cli.max_body` / `--cli-max-body`, closing with `1009` above; JSON message → Core → JSON reply or `{"error":"..."}`), both behind the same Host/Origin guards.
  - **Shared HTTP server hardening & flags:** shares port/host precedence (`--cli-port`/`--cli-host` > `<BIN>_PORT`/`<BIN>_HOST` > `cli.port`/`cli.host` > `3000` / dual-stack `[::]`), `--cli-port 0`, `--cli-max-body <size>` (overriding `features.cli.max_body`; see `limit-request-body-size.md`), `--cli-verbose` (logs `[MCP] <METHOD> <path>`, `[MCP] session <id>`, and `[MCP] session closed <id>`), `StrictHttp1Stream` `Content-Length`+`Transfer-Encoding` rejection (`400`) and pipelined-after-upgrade rejection (`400`), 16 KiB header cap (`431`), 128 MiB MCP request body cap by default (`413` JSON-RPC `-32000`, matching Bun; previously 4 MiB on `/<path>`), 12 s request-header timeout (does **not** cut open `GET` SSE streams), default OS signal disposition, and EPIPE-safe stdout startup logs (`MCP server started with Streamable HTTP transport`, `MCP endpoint: ...`, optional `HTTP endpoint:` / `WebSocket endpoint:`, `Listening on ...`).
- **Protocol & lifecycle:** `rmcp` handles `initialize` protocol version negotiation (`2024-11-05` through `2026-07-28`) as well as `2026-07-28` `server/discover`, draining in-flight calls on stdin EOF.
- **Stdout isolation:** on Unix (`#[cfg(unix)]`), before the MCP transport starts, the CLI flushes stdout, duplicates fd 1 with `FD_CLOEXEC` for the MCP writer, and redirects fd 1 to fd 2 (`dup2(2, 1)`), so any `println!` in a Rust Core or child process goes to stderr and never corrupts the JSON-RPC stream on stdout (note: if stderr is a broken `EPIPE` pipe, a Core `println!` panics with `failed printing to stdout: Broken pipe` and fails the tool call, whereas Bun returns a normal result). On Windows (`#[cfg(windows)]`), the CLI reuses `call/1`'s Win32 `GetStdHandle` + `SetStdHandle(STD_OUTPUT_HANDLE, stderr)` diversion so `println!` in Cores and inherited child processes likewise goes to stderr while MCP frames write directly to the saved protocol stdout handle.
- **Tool execution & validation:** exposes one tool (`cli.mcp.tool.name` > `name` > crate name) with optional `title`, `description`, `annotations`, `inputSchema` (from `input:`, or `{"type":"object","properties":{},"required":[]}` when absent), and `outputSchema` (from `cli.mcp.tool.output` or `output:` when `output: true`), advertising `listChanged: true` on `tools` (and `resources` when enabled). Unknown tool names return JSON-RPC `-32602` (`InvalidParams`). Tool arguments are validated by Flownet's own generated Rust validator (same format set as `validate_input`, without injecting schema defaults, matching Bun; legacy `draft-06`, `draft-07`, and `2019-09` dialects are normalized for validation while raw schemas stay verbatim in `tools/list`); validation failures return `isError: true` formatted as `Input validation error: Invalid arguments for tool <name>: data<path> <message>, ...`. (Replacing the removed `jsonschema` crate aligned 14 Rust MCP validation error texts byte-for-byte with Bun and shrank release binaries from `14.2 MB` → `9.4 MB` for a node and `14.5 MB` → `7.6 MB` for a flow on macOS arm64.) When `cli.mcp.tool.output` is set, non-object Core results or outputs violating the output schema return `isError: true`, while valid object results return both `content` text and `structuredContent`.
- **Structured error facts:** when a Core returns `FlowError`, non-empty facts (`name` if not `"Error"`, `code`, `status`) are attached to the tool error result under `_meta["ai.flownet/error"]` (matching Bun's `errorFactsOf`). Plain errors and `FlowError` with no structured facts omit `_meta`. Sync and async panics are caught and returned as `isError: true`.
- **Request cancellation (`notifications/cancelled`, since #595):** flows that carry a `CancelToken` (including MCP flows that contain an `unordered: true` `parallel:` group, so spawned branches stop cleanly instead of continuing in the background) cancel in-flight `http:`, `sleep:`, `wait:`, and `parallel:` groups with `RUN_STOPPED` (`The run was stopped.`). Ordered-only MCP flows without `CancelToken` stay byte-equal and drop branch futures on task abort. A branch executing user Rust `call:` code that ignores the token past the 250 ms grace period cannot be stopped (matching Bun).
- **Project & flow resources (`cli.mcp.resources`, flow-level `resource:`):** project-level `cli.mcp.resources` supports `true` or a list of `readme` / `input`, advertising the `resources` capability (`listChanged: true`) and serving `flownet://<name>/readme` (`text/markdown`) and `flownet://<name>/input` (`application/schema+json`) over `resources/list` and `resources/read`. In Rust flows (`fnet.yml`), flow-level `resource:` adds static resources, WHATWG URL normalization (`url = "2"`), RFC 6570 URI templates (`regex = "1"`, matching the MCP SDK's greedy regex capture semantics), dynamic `list:` flows (static resources listed first, then listed items inheriting template `title`/`description`/`mimeType`/`annotations`, skipping boolean scalars), Unicode case-folded static & flow-backed `complete:` (`completion/complete`), `changes:` on `tool:` flows (broadcasting `notifications/resources/list_changed` to all initialized 2025 sessions and active 2026 listeners, emitted before tool results), background `updates: { every }` polling and event-driven `updates: { watch }` via `notify = "8"` (strictly gated on flows that declare `updates.watch`, never following symlinks, 100 ms trailing debounce; measured cost on macOS arm64 cold `--release`: `+0.22 MiB` binary, `+0.97 s` build, `+0` tree depth / `+8` crates, MSRV unchanged at `1.89+`), and both 2025 `resources/subscribe`/`unsubscribe` and `2026-07-28` `subscriptions/listen` — with 0-byte diff on MCP projects without flow-level resources. Unknown URIs return JSON-RPC `-32602` (`Resource not found: <uri>`) with `data: { "uri": "<uri>" }`, and invalid URIs return `-32602` (`Resource URI <uri> is invalid`) with `data: { "uri": "<uri>", "reason": "invalid_uri" }`, matching Bun.
- **Flow prompt templates (`prompt-template:`):** in Rust flows (`fnet.yml`), flow-level `prompt-template:` advertises the `prompts` capability (`listChanged: true`) and serves `prompts/list`, `prompts/get`, and Unicode case-folded static or flow-backed `completion/complete` (`ref/prompt`) with **0 additional Cargo crates** (and 0-byte diff on MCP projects without flow-level prompts). Non-string `prompts/get` arguments return JSON-RPC `-32602` (`Invalid params for prompts/get: [...]`, listing all invalid entries identically to the Bun SDK's Zod check before prompt lookup); unknown prompt names return `-32602` (`Prompt <name> not found`); and missing required arguments return `-32602` listing every missing param (`Invalid arguments for prompt <name>: data must have required property '...', ...`). Prompt arguments for params whose default is a number (JS `Number()` semantics: finite decimals/exponents plus `0x`/`0b`/`0o` prefixes coerced as `f64`), boolean, array, or object are coerced accordingly (leaving non-matching strings unchanged). Returned flow values map to `{ [description,] messages }` with raw JSON pass-through for MCP content block objects (`text`, `image`, `audio`, `resource`, `resource_link`, preserving unknown keys and malformed blocks exactly as Bun forwards them) and JS-parity JSON stringification for any other value. Works both in single-tool projects (prompts-only) and alongside multi-tool (`tool:`) and resource (`resource:`) flows over stdio and Streamable HTTP (`2025` & `2026-07-28`).
- **Cancellation, progress tokens & malformed JSON:** `notifications/cancelled` aborts in-flight async Cores immediately (`tokio::task::JoinHandle::abort`); sync Cores run on `spawn_blocking` and finish in the background while the cancelled MCP call returns. `_meta.progressToken` is accepted cleanly on tool calls (single-node projects emit no step progress). Invalid UTF-8 bytes in incoming lines are decoded lossily (`U+FFFD`, matching Bun). Malformed JSON lines, JSON-RPC batches, non-`2.0` versions, and invalid JSON-RPC envelopes (missing `jsonrpc`/`method`, non-object `params`, invalid or out-of-`i64`-range `id`) are dropped before reaching `rmcp` without closing the stream, matching Bun. Lines exceeding 16 MiB are discarded with a single stderr notice (and answered with JSON-RPC `-32600` `"Request too large"` whenever a valid top-level `"id"` appears anywhere in the line) so clients fail fast instead of timing out.
- Known differences vs Bun in MCP mode:
  - Requires Rust `1.89+` for MCP-enabled projects (`rmcp 3.15.0` pulls `uuid 1.29.3`, whose MSRV is `1.89`).
  - Incoming stdio line cap: both Bun (SDK v2) and Rust cap incoming stdio lines at 16 MiB, discard oversized lines with a single stderr notice, reply JSON-RPC `-32600` `"Request too large"` whenever a valid top-level `"id"` appears anywhere in the line, and stay open. (Legacy SDK v1 on Bun keeps its 10 MiB cap.)
  - Streamable HTTP (`--mcp-transport http`):
    - `DELETE` with a valid session returns `202` empty body in Rust (`rmcp`) vs `200` in Bun.
    - Session eviction: both Rust (`rmcp`'s `LocalSessionManager`) and Bun SDK v2 keep sessions alive while a standalone `GET` SSE stream or active tool call is open (on Bun, `session_idle` starts once the last active call/stream ends).
    - `2026-07-28` details: `rmcp` accepts `initialize` with `2026-07-28`, lists `2024-11-05`..`2026-07-28` in `server/discover` `supportedVersions` (vs Bun `["2026-07-28"]`), and omits `data.mismatch` on `-32020` (both include `_meta.io.modelcontextprotocol/serverInfo` on `server/discover`).
    - `--cli-host ::1` startup URLs print bracketed IPv6 (`http://[::1]:<port>/mcp`) in both Rust and Bun SDK v2.
    - Host/Origin URL normalization: Bun's `new URL()` normalizes non-canonical IP literals (`127.1` → `127.0.0.1`, `[0:0:0:0:0:0:0:1]` → `[::1]`), whereas Rust's `hyper::Uri` does not.
    - Idle HTTP/1.1 keep-alive connections close at 12 s (`header_read_timeout`; open `GET` SSE streams are unaffected); `rmcp` prepends an SSE priming frame (`id: 0`, `retry: 3000`) and sends 15 s keep-alive comments.
    - Companion `/<path>/ws` upgrade edge cases: a `Sec-WebSocket-Version: 8` upgrade returns `404` in Rust vs `426` in Bun; an HTTP/1.0 upgrade returns `400` in Rust (matching `--cli-mode websocket`); and an upgrade with WebSocket frame data sent in the same TCP segment returns `400` in Rust vs `101` in Bun.
  - `2024-10-07` is not echoed during `initialize` (`rmcp` negotiates against `2024-11-05`..`2026-07-28`).
  - A request arriving before `initialize` (without `2026-07-28` inline lifecycle metadata) receives an `rmcp` error.
  - Unknown method (`-32601`) error message wording (including `resources/subscribe` in the `2026-07-28` era) comes from `rmcp` rather than `@modelcontextprotocol/server`; unknown `completion/complete` `ref` types return `-32602` on both runtimes with Rust's message instead of Zod's union trace.
  - Cancelling an in-flight sync Core (`notifications/cancelled`) and then closing stdin waits for the blocking Core thread to finish before exiting.
  - Closing stdin (`EOF`) while a tool call is still in-flight: both Rust (`rmcp`) and Bun SDK v2 drain and answer in-flight calls (up to 5 s) before exiting `0` (failing pending `elicitation/create` requests immediately, stopping `schedule:` tasks, and ending leftover child processes).
  - Lone UTF-16 surrogate escapes are dropped by Rust (`serde_json`), whereas Bun answers them. JSON nesting deeper than 128 levels is dropped in both Rust and Bun MCP stdio (and rejected with `400` `-32700` over MCP HTTP) since #278.
  - With a duplicate `"id"` key in a JSON-RPC object, Bun uses the last one.
  - A request with an unknown top-level field gets an answer from Rust, while Bun drops it.
  - Passing `"arguments": null` on `tools/call` produces different error wording.
  - Uncovered JSON Schema keywords fail the build naming the JSON Pointer path, keyword, and `features.runtime.validate_input: false` (no `jsonschema` fallback).
  - MCP `structuredContent` and raw prompt blocks over HTTP (serialized directly by `rmcp` via `serde_json::Value` without `arbitrary_precision`) normalize `-0.0` and integral floats in `(-2^63, 2^64)` (including `2^53`..`2^64` via JS shortest digits), while `content[0].text` uses full ECMA-262 formatting; two float sub-ranges still follow plain `serde_json` (as stdio prompt blocks already did): integral floats with `|x| >= 2^64` or `x <= -2^63` below `1e21` (e.g. `1e20` → `1e+20`, `-2^63` → `-9.223372036854776e+18` instead of `-9223372036854776000`) and floats in `[1e-6, 1e-5)` (e.g. `1e-6` → `1e-6` instead of `0.000001`).
- **MCP `prompt:` elicitation (`tools/call`, `resources/read`, `prompts/get`):** When a Rust flow enables `cli.mcp` and uses `prompt:` steps (whether via `tool:` flows, the single project tool, `resource:` flows, or `prompt-template:` flows), Flownet enables `rmcp`'s `elicitation` and `request-state` features (plus `sha2 = "0.10"`, aliasing `call: bin:`'s `sha2` to `sha2_callbin` when needed); MCP flows without `prompt:` steps gain zero extra crates.
  - **Outbound redaction:** `message`/`shown`, `requestedSchema` (`title`, `enum`), `validate` error text, and `requestState` (`asking`, `answers[].message`) sent in `elicitation/create` and `input_required` (and A2A `status.message`, `history`, `metadata.asking`, `metadata.answers[].question`) are redacted to `[secret <name>]` before leaving the server. When `initial` holds a secret, `default` is omitted and the field gets `description: "Leave empty to keep the default."` (an omitted or empty reply falls back to raw `initial`). Redacted choices are validated against the redacted schema sent and mapped back to raw values by position; two distinct choices that redact identically fail before asking with `PROMPT_NOT_ASKED` (naming the step and field only). Client-written `answers[].content` / A2A `metadata.answers[].answer` are not redacted. Local terminal `prompt:` remains unredacted.
  - **`2026-07-28` `requestState`:** Stateless and HMAC-SHA256-signed via `rmcp`'s `RequestStateCodec` using either `FNET_MCP_STATE_KEY` (when set; at least 32 UTF-8 bytes, failing fast at startup naming `FNET_MCP_STATE_KEY` and `32 bytes` without echoing the value) or a random 32-byte OS key generated once per process, with MCP method (`tools/call`, `resources/read`, or `prompts/get`), target name/URI, and SHA-256 of canonical arguments as associated data and only redacted question texts inside the payload (no expiry). `FNET_MCP_STATE_KEY` is registered in the process redaction list unconditionally (even when the project declares no `secrets:`) and is removed from the MCP server's process environment before worker threads start (MCP mode only, so `frun` and non-MCP modes still pass it through to an MCP server they launch). Corrupt, unsigned, wrong-key, cross-runtime (Bun `fn1.` vs Rust `rs1.`), foreign-method, foreign-target, or argument-mismatched state returns `-32602` without echoing the state. Because `requestState` has no fixed TTL, rotating `FNET_MCP_STATE_KEY` immediately invalidates in-flight tokens signed with the previous key (clients receive `-32602` and retry without `requestState`). When HTTP caller authentication / identity is added later, the caller identity MUST be bound into the associated data alongside `method`, `target`, and `sha256(canonical(args))`. `PROMPT_CHANGED` compares redacted texts, so a change of only a secret's value is not detected.
  - **`2025-06-18` / `2025-11-25`:** Direct `elicitation/create` loop (no auto-bridge in `rmcp`). Cancellation forwards the client's `reason` verbatim when given and omits it otherwise (never Bun's `"AbortError: The operation was aborted."`). An asking call inside a 2025 JSON-RPC batch is cancelled and answered with `isError: true` (`tools/call`) or JSON-RPC `-32603` (`resources/read`, `prompts/get`) instead of hanging. Dropping a 2025 SSE stream does not cancel the run (clients cancel via `notifications/cancelled`, and may resume with `GET` + `Last-Event-ID`); `DELETE /mcp` gives running calls up to 5 s before cancelling them (whereas Bun ends the run at once, ~0.1 s). Disconnected sessions with no active stream expire after `cli.mcp.session_idle` (default `1800` s). On 2025, an answer with `null` in a field is refused by Bun's SDK before the flow sees it (so `except:` cannot catch it); in Rust it is treated as an answer that does not fit, and `except:` catches it.
  - **HTTP `prompts/get`:** Served through `rmcp`'s `on_custom_request` (so raw/non-standard content blocks stay intact, `Mcp-Method`/`Mcp-Name` headers are checked by `rmcp`, `Last-Event-ID` resume works, and `notifications/cancelled` cancels the running flow). On a 2025 HTTP session, `prompts/get` answers with `text/event-stream`. `requestedSchema` key order (`type` before `title`) may differ from Bun.
  - **`resources/list`, `complete:`, and subscriptions** never ask interactively.
  - **`stdio`:** Closing stdin ends open runs and their child processes across all protocol versions after up to 5 s.

## Secrets (`secrets:`)

Declare secrets in `fnode.yml` identically to Bun (names matching `^[a-z][a-z0-9_]{0,63}$`, each with a non-empty `description:` and no other keys — never a value):

```yaml
name: billing-node
features:
  s::runtime.type: rust
secrets:
  payment_key:
    description: API key for the payment provider
```

- When `secrets:` is omitted, nothing secret-related is generated (`lib.rs`, `cli.rs`, and `Cargo.toml` stay unchanged).
- When `secrets:` is declared, Flownet pins `saphyr-parser = "=0.4.1"` (`default-features = false`, MSRV `1.85+`; pulls `arraydeque` and `thiserror`, omitting `encoding_rs`) in `.workspace/rust/Cargo.toml` and generates `pub struct Context` (with private fields, no `Default` derive), `pub const SECRETS: &[&str]`, `pub const SECRETS_SAID: &[(&str, &str)]` (single-line plain text, 200 chars max), `pub fn redact(&str) -> String`, and `call_with_context` / `call_checked_with_context` in `lib.rs`:
  - **Opt-in second Core parameter:** a Core may accept `ctx: &crate::Context` as a second argument — `pub fn default(input: Input, ctx: &crate::Context) -> Result<Output, E>` (sync or async, returning `FlowError` or `Box<dyn Error>`) — while existing one-argument Cores continue compiling unchanged (including in async server modes).
  - **Lookup order (matches Bun word for word):**
    1. Undeclared name → refused (`The secret <name> is not declared in secrets: of the project file (declared: ...).`).
    2. Host provider (`Context::with_secret_provider`, Atom stub): asks **only** the provider and never reads env or files; `None` or `Some("")` is refused (`... the host gave none when it was asked (context.secret).`).
    3. Environment variable `<NAME>` in upper case (`PAYMENT_KEY`); invalid UTF-8 bytes are decoded lossily to `U+FFFD` (matching Bun), and empty strings fall through.
    4. `.fnet/secrets.fnet` in the working directory and every parent folder up to the root, then `~/.fnet/secrets.fnet` (`HOME`, fallback `USERPROFILE`), as Bun and `@fnet/config` 0.3.2 look (since #494; before, up to 3 parent folders). A `.fnet/` in a shared folder (others may write into it and it has the sticky bit, as `/tmp`) is not read, and a skipped file that exists is named in the found-nowhere error (`; not read, in a folder others may write into: …`); not checked on Windows. Each file is read lossily as UTF-8 and parsed with an iterative, bounded `saphyr-parser` event reader matching `Bun.YAML.parse` (`TRUE`/`True`/`FALSE`/`False` booleans, `Null`/`NULL`/`~`/empty null fallthrough, string-compared keys including `null`/`true`/`false`, `<<` merge keys, anchors/aliases, block scalars, `!!str`/`!!binary`/`!!null x`, quoted keys, other non-secret keys in a shared file; refusing non-text scalars on the requested secret with `Quote it: <name>: "..."` and non-map documents with `is not a map of name: value lines`).
    5. Found nowhere → refused, listing the environment variable and every file path checked.
  - **Redaction (matches Bun):** every read secret value of 4 or more UTF-16 code units (matching Bun's `.length`) is tracked process-wide and replaced longest-first (both raw and JSON-escaped forms) with `[secret <name>]` in returned errors (`FlowError` `message`, `name`, and `code` — including MCP `_meta["ai.flownet/error"]` — and plain errors) and in caught/hooked panics across all CLI modes (preserving `RUST_BACKTRACE`). Return values (`Ok(...)`) and direct `println!` output from the Core are not redacted.
  - **Known differences vs Bun in `secrets:`:**
    - `secrets.fnet` enforces hard bounds against YAML bombs and deep nesting, refusing offending files with `cannot be read as YAML of name: value lines`: max 16 MiB file size, max 1,024 block nesting depth (root mapping plus 1,023 nested collections; Bun reads until its stack runs out, see below), max 255 flow nesting depth (refusing flow collections such as `[[[...]]]` / `{a: {b: ...}}` from depth 256 on because `saphyr-parser` tracks `flow_level` as a `u8`; Bun reads until its stack runs out, about 3,400 nested block maps, 4,200 block sequences and 4,500–4,700 flow levels in the CLI), max 1,000,000 nodes, max 1,024 aliases, max 10,000 alias-expanded elements (plain collections without aliases are bounded only by file size and node cap), and max 4,096 merge steps.
    - Minimum Rust toolchain per feature: plain sync nodes (including own `input:` schema validation) require Rust `1.71+`; async Cores, `http`, `webhook`, `websocket`, and `secrets:` require Rust `1.85+`; Rust flow `http:` steps require Rust `1.88+` (`icu_*` crates); `mcp` requires Rust `1.89+` (`uuid 1.29.3`).

## Output schema (`output:`)

Declare an `output:` JSON Schema inline in `fnode.yml` or in `fnet/output.yaml` (resolved in that order — inline `output:` first, then `fnet/output.yaml`, matching Bun's `schemaOf`):

- When present, `lib.rs` exports `pub const OUTPUT_SCHEMA_JSON: &str` and `pub fn output_schema() -> serde_json::Value` (with zero extra Cargo crates; omitted when no output schema is declared).
- `cli.mcp.tool.output: true` reads inline `output:` from `fnode.yml` (matching Bun) to advertise MCP `outputSchema`, return `structuredContent`, and validate tool output.
- Default, pipeline, HTTP, webhook, and WebSocket CLI modes do not validate outputs against `output:`, matching Bun.

## Publishing (`type: crates` and `type: binary`)

Rust nodes support two native deploy targets in `fnet/targets.yaml` or `targets:` of `fnode.yml` (run with `fnode deploy`):

### Publishing a crate to crates.io (`type: crates`)

```yaml
crates_pub:
  type: crates
  enabled: true
  dryRun: true
  version: "0.1.0"
  params:
    name: my-rust-node       # optional; defaults to cargo::name / fnode.yml name
    license: MIT             # optional if fnode.yml has license: or project root has LICENSE*
    keywords: [flownet, cli] # optional; max 5
    categories: [command-line-utilities] # optional; max 5
    # registry: my-registry  # optional alternate Cargo registry
```

- **Self-contained crate staging:** `.workspace/rust/src/lib.rs` points outside the workspace (`#[path = "../../../src/index.rs"]`), which `cargo package` rejects. `type: crates` stages a self-contained crate under `.workspace/<name>/.out/<crateName>/` (any custom `params.outDir` must also stay inside `.workspace/<name>/.out/`) with the Core staged at `src/core/mod.rs` and its sibling `.rs` files and subdirectories copied beside it in `src/core/`, rewritten `pub mod core;` in `src/lib.rs`, `src/bin/cli.rs` (rewriting `VERSION` and crate identifiers when `params.name` differs), `README.md`, `LICENSE*`, and an explicit `include` allowlist in `Cargo.toml`. `licenseFile`, `readme`, and `params.include` must stay inside the project root, symlinks are refused, and directory walks drop dotfiles (`.env*`, `.fnet`, `.npmrc`, etc.), `*.fnet`, `node_modules`, and `target` so secrets can never enter the `.crate` archive.
- **Required metadata:** crates.io requires a non-empty `description` and either an SPDX `license` (`fnode.yml` / `params.license`) or a `LICENSE*` file (`params.licenseFile` or auto-detected in the project root). Flownet refuses upfront if no license is found and never assumes `MIT`. Wildcard (`*`) and unversioned `path`/`git` dependencies are also refused upfront.
- **`dryRun: true`:** runs `cargo package --list --allow-dirty` (printing the full file list in the summary) and `cargo publish --dry-run --allow-dirty`, writing the verified `<crateName>-<version>.crate` into `.workspace/<name>/.out/<crateName>/`. Requires no crates.io token and never bumps `version:`.
- **Where the token goes (live publish):** resolved in order without prompting or printing values:
  1. `params.credentials: cargo` — opt-in mode that skips the local credential check and delegates directly to Cargo's configured credential provider (e.g. macOS Keychain, 1Password, `cargo-credential-*`).
  2. `.fnet/<config>.fnet` (default `.fnet/crates.fnet`) with `env: { CARGO_REGISTRY_TOKEN: "..." }` (or `CARGO_REGISTRIES_<UPPER>_TOKEN` when `params.registry` is set).
  3. Environment variable `CARGO_REGISTRY_TOKEN` (or `CARGO_REGISTRIES_<UPPER>_TOKEN`).
  4. Standard Cargo credentials (`$CARGO_HOME/credentials.toml`, written by `cargo login`; Flownet checks only whether the file exists and never reads it).
- **Versioning:** matches `npm`/`atom` — if `target.version` is set, live publish patch-bumps and persists it in `targets.yaml`; if omitted, `cargo::version` / `version` in `fnode.yml` is used verbatim and root `fnode.yml` `version:` is never modified.

### Staging native release binaries (`type: binary`)

```yaml
bin_release:
  type: binary
  enabled: true
  dryRun: true
  version: "0.1.0"
  params:
    targets: [auto]                # or darwin-arm64, linux-x64, linux-x64-musl, windows-x64, or Rust triples
    # versionInFilename: true      # opt-in: <bin>-v<version>-<os>-<arch>.tar.gz
    # outDir: .out/my-release      # optional; must stay inside .workspace/<name>/.out/
    # homebrew:
    #   baseUrl: "https://github.com/OWNER/REPO/releases/download/v0.1.1"
```

- Compiles `--release` (or `params.profile`) from a temporary staged crate whose `Cargo.toml` and `src/bin/cli.rs` carry the bumped target version (so `<bin> --version`, archive name, `manifest.json`, and `Formula/<bin>.rb` all agree), verifies/ad-hoc signs macOS binaries on Apple Silicon hosts, and commits archives atomically into `.workspace/<name>/.out/<bin>-binary/` (local/CI staging only; no network upload and no partial `outDir` left on cross-target failure).
- Archive names default to Flownet's `release-binaries.yml` / Homebrew convention: `<bin>-<os>-<arch>[-musl].tar.gz` on Unix and `<bin>-<os>-<arch>.zip` on Windows (packaged via `zip`, or `tar -a` / bsdtar on macOS and Windows 10+; set `params.versionInFilename: true` to include `-v<version>`).
- Writes deterministic `checksums.txt` (`<sha256>  <archive>`), machine-readable `manifest.json`, and an optional `Formula/<bin>.rb` when `params.homebrew` is enabled.
- Requires `features.cli.enabled !== false`. Note that legacy `type: rust` (now `type: rust-warp`) wraps a JS web-app bundle in a `warp` server and is refused upfront on Rust nodes.

## Profiles, `fnode cargo`, and `fnode install`

- `fnode build` compiles the `release` profile by default (`fnode build --dev` or `fnode build:dev` compiles `debug`). A custom Cargo profile set in `features.runtime.profile` is passed via `--profile <name>` and must be defined in a project-root `.cargo/config.toml`. Not in `Cargo.toml`: `.workspace/<name>/Cargo.toml` is generated again on every build, so a `[profile]` written there is lost.
- Cargo's `--message-format=json-render-diagnostics` output is used to locate the compiled executable, so `CARGO_TARGET_DIR` and `.cargo/config.toml` `target-dir` work without staging stale binaries. When `CARGO_TARGET_DIR` is set, the default `rust` workspace uses it verbatim and named workspaces isolate under `<resolved>/<name>-<hash8>` (relative paths resolve from `.workspace/<name>/`; see `share-one-cargo-target-dir-across-workspaces.md`).
- `.workspace/<name>/target/` and `.workspace/<name>/Cargo.lock` are preserved across builds (and Bun and Rust live in separate `.workspace/bun/` and `.workspace/rust/` folders).
- Run Cargo directly inside `.workspace/<name>/` with `fnode cargo check --workspace --release --ftag rust` (Flownet's flag is `--fworkspace`, so Cargo's `--workspace` passes straight through without `--`). Single-dash `-ftag`, `-fargs`, and `-fworkspace` before `--` are refused on Flownet's own commands (and warn once while passing through on pass-through commands like `cli`, `with`, `bun`, `cargo`, and `frun`).
- `features.cli.fargs` (boolean `true` or object form) is Bun-only and refused on Rust builds; in dual-runtime projects, disable it for Rust with `t::rust::s::features.cli.fargs: false`.
- `fnode cli:compile` (shipped `dist` profile by default, or `release` when `features.cli.trim: false`) and `fnode cli:compile:dev` (`debug`) compile the binary with Cargo, stage it atomically into `.workspace/<name>/.bin/<name>` (with its `.fbin.json` sidecar), and forward any extra Cargo flags (`--locked`, `--features ...`, `--target ...`). Running `bun run cli:compile` or `bun run cli:compile:dev` directly inside `.workspace/<name>/` also stages into `.bin/<name>` and removes any stale `.fbin.json` sidecar.
- `[profile.dist]` inherits `release` (`opt-level = 3` preserved) with `strip = true` and `codegen-units = 1` (no LTO, which measured smaller and faster to rebuild than `thin` LTO). For a small Rust node with `input:` on macOS arm64, `1.72.0` was `0.66 MB` (`fnode build` and `cli:compile`); with Flownet's own validator (no `jsonschema` crate), it measures **`811,792` bytes (`0.77 MiB`)** with `fnode build` and **`644,944` bytes (`0.61 MiB`)** with `cli:compile` (previously `8.40 MB` / `5.75 MB` with `jsonschema`, so `features.runtime.validate_input: false` is no longer needed for binary size); an `http:` flow compiles to `3.05 MiB` (`3.07 MiB` with `thin` LTO). `[profile.release]` and `[profile.dev]` are untouched, so plain `fnode build` and `fnode build --dev` keep identical output and speed. `features.cli.trim: false` omits `[profile.dist]` and compiles shipped binaries with `release`.
- `fnode install` builds the `dist` profile (or `release` when `features.cli.trim: false`), writes its `<binary>.fbin.json` record (with `rustc`, `target`, `version`, and `sha256`), and installs it atomically into `~/.fnet/bin` via `fbin`. The `binary` deploy target uses the same default.

## Native Rust flows (`fnet.yml` with `features.runtime.type: rust`)

Flow projects (`fnet.yml` + `src/index.yml` or `fnet/flows.yaml`) compile directly to native Rust binaries with `fnet create --name <name> --runtime rust` or `features.runtime.type: rust`. The shared Flownet IR compiler (`FlowProgramIR` v1) parses the same YAML and emits byte-identical `fnet/flows.bpmn` diagrams across Bun and Rust, then lowers each step into native async Rust functions over the same Tokio + `cli.rs` shell (default with 2-space pretty `--stdout-format json`, `call`, `pipeline`, `http`, `webhook`, `websocket`, and `mcp` modes — including multi-tool `tool:` triggers, flow-level `resource:` / `list:` / `complete:` / `changes:` / `updates:` with subscriptions, and byte-identical `cli.mcp.resources: true` project resources). See `write-a-flow-in-rust.md` for the complete guide and full Bun-vs-Rust difference table.

- **`e::` expressions are native Rust:** Flownet substitutes `v::`, `for::`, and `m::` markers outside Rust comments, strings, raw strings, byte/C strings, and char literals without touching standard Rust paths (`std::`, `serde_json::`) or lifetimes (`'a`). Inside `e::`, `v::` and `for::` markers evaluate infallibly to `serde_json::Value` (`Value::Null` when absent), so they work directly inside Rust closures (e.g. `.map(|x| x + v::cfg.offset.as_i64().unwrap_or(0))`). Outside `e::`, `v::` / `for::` read a variable path only: a name (including hyphenated names like `first-name`, which are Rust-only — on Bun a dash is a subtraction; `n-1` builds with a warning), then `.key`, `[0]`, or `['any key']` (and UTF-16 string indexing such as `v::s[0]`), each optionally preceded by `?.` (which short-circuits missing/`null` chains to undefined; without `?.`, traversing missing/`null` raises a `TypeError`, matching Bun). Operators, calls, dynamic indexes, and unclosed brackets/quotes after `v::` / `for::` are refused at build time — write an `e::` expression instead.
- **External calls & process orchestration (Phase 8b.2):**
  - `call: src:<module>` (and `import: src:<module>` + `call: <fn>`): calls local `src/<module>.rs` or `src/<module>/mod.rs` Rust functions (sync or async, typed serde parameters or `serde_json::Value`, list `args` spread across parameters, optional `&crate::Context` when `secrets:` is declared, structured `FlowError` propagation, and panic catching). Only referenced `src/` modules are mounted via `#[path = "..."]` (no copying into `user_src/`, so diagnostics name your own file and `include_str!` / `include_bytes!` resolve relative to `src/`).
  - `call: crate:<name>::<fn>` (and `import: crate:<name>` + `call: <fn>`): calls Cargo crate functions declared under `dependencies:` in `fnet.yml`.
  - `call: bin:<name>`: invokes `fbin`-installed binaries over the `call/1` protocol (`--cli-mode call`) with exact `#317` registry/SHA-256/capability checks, `timeout`, `maxBytes`, `env`/`cwd`, and `[<step>]` stderr prefixing.
  - `pipeline:`: runs external executables directly with zero extra flags injected (`#335`/`#339` contract: `format: json|text`, `args`, `input`, `env`, `cwd` with `~` expansion, `stderr: forward`, `timeout`, `isolate: true`).
  - `shell:` (and `call: npm:@fnet/shell-flow` alias): native Rust `@fnet/shell-flow` core orchestration and built-in processors (strictly gated per family and per crate so unused families/crates add zero code or dependencies) — plain commands, `commands:`, `steps:` (with `useScript: true`), `parallel:`, `fork:`, `when:` (`equal`, `not`, `contains`, `gt`, `gte`, `lt`, `lte`, `exists` against process cwd; empty `when: []` skips), `each::item::path`, `pipe::name`, `retry:` (`true`, `false`, bare number defaulting to 3 attempts, or `{ attempts, delay, factor, maxDelay, codes }`; explicit `codes: []` disables retries), `retry::<attempts>::<cmd>`, `sleep:`, `echo:` (executed through the shell so `$VAR`/backticks expand, matching Bun), `exit:` (0–127), `wdir:`/`cwd:`, `onError: stop|continue|throw` (exiting with the failing command's code on `stop`, numeric `error.code` on `throw`, forwarding non-captured stdout/stderr), `pause:`, `prompt::` (`prompt::<name>`, `prompt::confirm::<name>`, `prompt::text::<name>`), and the 10 built-in families (`json::`, `txt::`, `encode::`, `decode::`, `hash::`, `time::`, `assert::`, `env::`, `file::`, `http::`). Only `filemap:` remains refused at build time. See the dedicated `shell:` sections below.
  - **Process control (`#515`):** `call: bin:`, `pipeline:` and `shell:` end their programs by the same rules as a Bun flow (`what-happens-to-the-programs-of-a-flow-when-it-is-told-to-end.md`). The code is `template/fnet/rust/src/call_bin/process/` (a port of `@fnet/end-tree`): `/proc` on Linux, the kernel through `libproc` and `sysctl` on macOS, no `ps` and no crate. `call_bin.rs` and `tokio/{process,io-util,signal}` are left out when no step needs them.
  - **`wait:` / `signal:` steps and modifiers (`#460`):** cooperative in-process signal synchronization across `parallel:` branches and caller/callee lines (`wait: next`, `signal: next`, and named signals like `wait: ready` / `signal: ready`), with broadcast release, self-signal exclusion, early-signal preservation while a step's body or container (`steps:`, `if:`, `switch:`, `try:`/`except:`) runs, sibling-line isolation, per-root `SignalHub` isolation across concurrent HTTP/pipeline requests, and deterministic written-order cooperative branch startup/turn polling in `parallel:` (0 additional Cargo crates; strictly gated on flows that use `wait:` or `signal:` for 0-byte diff on all other flows).
  - **`prompt:` steps (`#460`):** native Rust interactive prompts (and `call: npm:@fnet/prompt`) supporting the 11 Enquirer-compatible types `input`, `text`, `password`, `invisible`, `number`, `numeral`, `confirm`, `toggle`, `select`, `multiselect`, and `list` (single object, string shorthand, nested list `prompt: [[q1, q2]]`, or dynamic expression; a top-level list of multiple questions `prompt: [q1, q2]` is refused at build time because a list under `prompt:` is the call argument list). Other Enquirer types (`survey`, `scale`, `snippet`, `sort`, `form`, `quiz`, `autocomplete`) and `format:`/`result:` hooks are refused at build time by name; `validate:` (returning `bool`, `String`/`&str`, or `Result<(), String>`) and `skip:` (boolean or 0/1/2-arg Rust closure) run natively in `e::`. `password` and `invisible` answers (and dynamic `prompt:` steps) pull in redaction (`crate::redact` / `crate::register_secret` / `ChildRedactor`) **without** `saphyr-parser` or `.fnet` secret loading. On pipes, each question reads one line via the shared single-byte reader (`select`/`multiselect` match exact then case-insensitive `name`/`value`/`message`, refusing unknown names and re-asking, all-digits fallback to 0-based index, empty line submits `initial`, unfinished final line submits with synthetic Enter, refused `validate:` clears text input before the next line, EOF yields `PROMPT_INPUT_ENDED`). On terminals, `crossterm` + `unicode-width` + Unix `cfmakeraw` (preserving `OPOST`) render multiline/CJK/emoji-safe widgets; `number` replaces `initial` on the first typed digit/sign; `Esc`/`Ctrl+C` yields `PROMPT_CANCELLED` (exit `130` when uncaught); `Ctrl+Z` is ignored in raw mode; raw mode is restored on normal exit, error, `timeout:`, `parallel:` drop, panic, `SIGINT`/`SIGTERM`, and `std::process::exit`. In `mcp` mode, tools (both `tool:` flows and the single project tool) ask via MCP elicitation; in `a2a` mode, skills ask via `input-required`. The remaining non-interactive modes (`http`, `webhook`, `websocket`, `pipeline`, `call`) refuse immediately with `PROMPT_NOT_ASKED` without touching stdin.
  - **`http:` steps (`#460`):** shorthand string URL or full `{ url, method, headers, body, params, timeout }` with `m::` hooks, automatic JSON serialization (case-insensitive `Content-Type` preservation), query encoding, UTF-8 BOM stripping, headers-only timeout parity, `.referer(false)`, 126-redirect limit (`TooManyRedirects`), wire status reason phrases (`HTTP <status>: <reason>`, including empty reason phrases like `HTTP 599: `), full cause chains, and `call/1` error facts matching Bun (`name: "TypeError"` + `code` values `ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`, `ECONNRESET`, `ECONNABORTED`, `TooManyRedirects`, `ERR_INVALID_URL`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`, `ERR_TLS_CERT_ALTNAME_INVALID`). Strictly gated on flows that contain an `http:` step — non-HTTP flows omit `reqwest` and `http_client.rs` completely (0-byte diff). Enabling `http:` adds `reqwest 0.12` (`default-features = false`, `rustls-tls-webpki-roots` + `json`; measured cost on macOS arm64 cold `--release`: `+3.18 MiB` binary, `+4.07 s` build, `+9` tree depth / `+77` crates) and raises the minimum Rust toolchain to **`1.88+`** (via `icu_*` IDNA dependencies; `x86_64-pc-windows-gnu` cross-builds require a mingw C toolchain for `ring`).
    - **Known `http:` differences vs Bun:** Rust validates TLS strictly against bundled `webpki-roots` only (private CAs configured via `SSL_CERT_FILE` or `NODE_EXTRA_CA_CERTS` are not trusted; because `rustls` surfaces `UnknownIssuer` for both self-signed leaves and leaves signed by an untrusted/private CA, Rust reports both as `DEPTH_ZERO_SELF_SIGNED_CERT` whereas Bun reports private-CA-signed leaves as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`); Rust sends `User-Agent: flownet/<cli version> (rust)` by default unless the step sets `User-Agent` (Bun sends `Bun/<version>`); transport/URL/JSON parse inner error wording comes from `reqwest`/`serde_json` rather than Bun/JSC (while `call/1` error `name: "TypeError"` and `code` facts above match Bun); and float-overflow JSON responses like `1e400` raise in `serde_json` whereas Bun yields `null` (documented big-number outcome difference).

### `shell:` in a Rust flow

This is the single reference for `shell:` in Rust flows (linked from `write-a-flow-in-rust.md`).

Top-level keys of a `shell:` object (both Bun and Rust):
- Action key (at least one required to run anything): `commands`, `parallel`, or `fork` (`steps` belongs inside a command group under `commands:`, not directly under `shell:` — Bun warns and runs nothing; Rust refuses and tells you to write `commands:`).
- Options: `context`, `retry`, `env`, `wdir`, `cwd`, `onError`, `timeout`, `captureName`, `gracefulTimeout`.

#### Time limits and their units

- Across `steps:`, `parallel:`, `command:`, and top-level `shell:`, `timeout:` treats bare positive numbers (and bare numeric strings) as **seconds**, and also accepts explicit duration strings (`"500ms"`, `"30s"`, `"2m"`, `"1h"`). When the limit expires, the whole child process tree is stopped in one grace period and the step fails with code `124` and `"Command timed out after <label>"` (for example `"5s"` or `"500ms"`).
- On nested `fork:`, `timeout:` has no effect and prints a warning (because `fork:` does not wait).
- On `command:` or top-level `shell:`, passing a bare positive number (for example `timeout: 5`), a non-positive number (`<= 0`, no effect), or an invalid/unitless duration string (such as `"307"`, `"0s"`, or `"5sec"`) emits a build-time warning reminding that bare numbers mean seconds (`#512`) and suggesting explicit positive duration strings like `"500ms"` or `"5s"`. Dynamic `v::`/`e::`/`{{...}}` values stay silent.

#### What is cleaned up when a step ends

- Top-level `fork:` awaits completion before the `shell:` step returns.
- Nested `fork:` runs in the background, aborts and tree-kills its forked children when the `shell:` step returns, and waits only on that step's own forked children — never blocking on unrelated lingering children in concurrent branches or flows (matching Bun).
- Timed-out child process trees and interrupted parent runs (`SIGINT`/`SIGTERM`) are cleaned up through the same `GroupScope` process-tree killer as `@fnet/end-tree` (one tree, one grace period).

#### Environment merge

- `env:` is additive across scopes (`process env < run env < outer group env < inner group env`), matching `@fnet/shell-flow` 0.9+. Setting a variable to `null` unsets it for that run or group (leaving outer/host values intact after exiting the group); an inner group can re-set it, and `""` stays an empty string.
- `env::set` and `env::delete` mutate a per-run overlay (never `std::env`): `env::set` wins over the current group's `env:` and lasts for the rest of the run; `env::get`, `env::exists`, and `env::list` read the merged overlay.

#### Built-in processors

All 10 non-interactive families are supported natively and gated per family/per crate (dynamic `shell:` enables all):

- `json::` (`parse`, `stringify`, `get`) — zero extra crates.
- `txt::` (`upper`/`uppercase`, `lower`/`lowercase`, `trim`, `split`, `join`, `replace`) — `regress` crate gated on `txt::replace`.
- `encode::` / `decode::` (`base64`, `url`) — zero extra crates.
- `hash::` (`sha256`, `md5`) — `sha2` reused for `sha256`, `md-5` gated on `hash::md5`.
- `time::` (`now`, `format`, `parse`, `add`, `diff`) — `jiff` gated on `time::`. `format: "locale"` is refused at build and runtime; use `"iso"`, `"date"`, `"time"`, or an explicit pattern such as `"YYYY-MM-DD HH:mm:ss"`.
- `assert::` (`equal`, `not_equal`, `contains`, `exists`, `truthy`, `gt`, `gte`, `lt`, `lte`) — zero extra crates.
- `env::` (`get`, `set`, `exists`, `list`, `delete`) — `regress` gated on `env::list`.
- `file::` (`read`, `write`, `exists`, `delete`, `copy`, `list`) — `tokio/fs` gated on `file::`; relative paths resolve against the process cwd (not `wdir:`), matching Bun.
- `http::` (`get`, `post`, `put`, `delete`) — reuses `http_client.rs` (`reqwest`). 404/500 responses are returned as results; URLs are stripped from transport errors via `without_url()`.

- `prompt::` (`prompt::<name>`, `prompt::confirm::<name>`, `prompt::text::<name>`) — uses a shared single-byte line reader on pipes (preserving remaining stdin for later questions and commands, collapsing `\r\n`, submitting an unfinished final line on EOF) and `crossterm` raw mode on terminals (arrow editing works, `Ctrl+C` raises `SIGINT` → exit `130`, `Ctrl+D` → code `1`, `Ctrl+Z` is ignored in raw mode; raw mode is restored on normal exit, error, `timeout:`, `parallel:` drop, panic, `SIGINT`/`SIGTERM`, and `std::process::exit`).
- `pause:` — waits for Enter in normal (cooked) terminal mode or reads one line from a pipe (preserving remaining stdin, code `1` on EOF).
- In all 7 non-interactive modes (`http`, `webhook`, `websocket`, `mcp`, `a2a`, `pipeline`, `call`), `prompt::` and `pause:` refuse immediately with `code: "PROMPT_NOT_ASKED"` without touching stdin. Inside a nested `fork:`, the refusal is recorded in `error`/`errors` with run exit code `1` (matching `@fnet/shell-flow` 0.12.0).

`filemap:` stays refused at build time (and dynamically at runtime).

#### Templates

- Supports `{{...}}` interpolation with `$`, dot and numeric-bracket paths, UTF-16 numeric string indexing (such as `{{who.0}}`), `.length` on arrays/strings, strict `!`, conditional `? value`, and default `|| fallback`.
- Whitespace-only `{{ }}` resolves to `""` while empty `{{}}` stays literal, and unquoted/quoted `m['k']` and bare `{{name?}}` resolve empty (matching Bun).

#### Captures

- `capture::<name>::<cmd>` captures command output into `<name>` and mirrors it under `"$"`; `capture::<name>` with an object value runs the object without capturing (matching Bun).
- A captured command gets an empty input (stdin), matching `@fnet/shell-flow` 0.9.1.
- `captureName:` scopes and retried captures include failed command items to match `@fnet/shell-flow` (breaking change vs pre-Step-5a Rust stub). Standalone failing `capture::<name>::` keys remain omitted.

#### Differences from Bun

- `txt::replace` without `u`/`v` treats a character outside the Basic Multilingual Plane (e.g. an emoji) as a single match for `.` or `[^a]` rather than two UTF-16 code units.
- `json::parse` follows `serde_json` limits: lone UTF-16 surrogates, overflowing numbers such as `1e400`, and nesting deeper than 128 are rejected.
- JS prototype properties (`constructor`, `__proto__`, methods such as `String.prototype.trim`) are not reachable via `json::get` or `json::stringify`.
- `json::stringify` preserves written object key order (including integer keys) via `serde_json` `preserve_order`, matching the repo-wide rule for Rust nodes and flows.
- `time::parse` accepts ISO-8601 (date-only as UTC, date+time without zone as local, `T24:00:00`) and RFC 2822 strings (including mismatched weekday prefixes) as well as numeric timestamps, but rejects free-form/locale strings (e.g. `"Dec 25, 2026"`, `"12/25/2026"`, `"2026-2-3"`), bare integers (e.g. `"2"`), and invalid calendar dates such as `"2026-02-30"` (which Bun rolls over to March 2). Years outside `-9999..=9999` (e.g. `275760-09-13`) are rejected by `jiff`.
- `time::format` rejects `format: "locale"` and non-numeric timestamps or non-string `format` values (instead of returning `"Invalid Date"`), and `format: "time"` always prints the IANA zone name (e.g. `(America/New_York)`, `(Europe/London)`) rather than OS/ICU localized zone names.
- `http::` returns unrequested `Content-Encoding: gzip` response bodies raw (`reqwest` is built without the `gzip` feature) whereas Bun transparently decompresses them.
- `http::` refuses `file:` and `data:` URLs cleanly whereas Bun's `fetch` supports them.
- `http::` joins duplicate `Set-Cookie` response headers with `", "` (whereas Bun's `Object.fromEntries(headers.entries())` keeps the last one) and checks `Content-Type` case-insensitively before adding `application/json` (whereas Bun's `shell-flow` may send both).
- `filemap:` remains refused at build time on Rust.
- `prompt::` and `pause:` refuse immediately with `PROMPT_NOT_ASKED` in all 7 non-interactive modes (`http`, `webhook`, `websocket`, `mcp`, `a2a`, `pipeline`, `call`) even when started in a terminal; on Bun, `http`, `webhook`, `websocket`, `mcp` over HTTP, and `a2a` keep asking when `stdin.isTTY` and refuse with `PROMPT_NOT_ASKED` without a terminal, while `pipeline`, `call`, and `mcp` over stdio refuse always.
- `pause:` on an unfinished final line (no trailing newline): Rust accepts the line consistently with `prompt::`, whereas Bun's POSIX `pause:` (`read REPLY`) exits `1` (`fnetai/shell-flow#39`).
- A leading space in a piped `multiselect` line (e.g. `" cyan "`) is trimmed in Rust, whereas Bun treats the leading space as a raw key press.
- In raw mode on a terminal, `Ctrl+Z` is ignored (matching Enquirer).
- In raw mode on a terminal, `Ctrl+U` clears the current line on Rust (Enquirer ignores it).

### A2A agent flows (`skill:`, `agent:`, `--cli-mode a2a`)

- **Switching it on:** attach `skill:` and/or `agent:` triggers to flows (or set `features.cli.a2a: true` on a flow project; `cli.a2a: false` disables it; `cli.a2a: true` on a node project is refused at build time). Serve with `fnet cli --cli-mode a2a --cli-port 8791 [--cli-host 127.0.0.1]`. Supports AgentCard (`/.well-known/agent-card.json`), JSON-RPC v1.0 task lifecycle (`SendMessage`, `SendStreamingMessage`, `SubscribeToTask`, `GetTask`, `ListTasks`, `CancelTask`), `input-required` `prompt:` replay, step status updates, and loopback `Host`/`Origin` `403` guards.
- **Crates added (strictly gated on `a2aEnabled`):** `tokio` (`rt-multi-thread`, `macros`, `net`, `io-util`, `time`, `sync`, `signal`), `socket2 0.6`, `hyper 1` (`http1`, `server`), `hyper-util 0.1` (`tokio`), and `http-body-util 0.1` — no external A2A SDK crate.
- **Known differences from Bun:**
  - A declared secret in an answer is shown as `[secret <name>]` in the task's metadata on Rust (Bun shows the raw value).
  - If two answers arrive for the same waiting task at the same moment, Rust refuses the second with `-32004` (on Bun, the second is taken as the answer to the next question).
  - Numeric and JSON edge cases: `0x10` is accepted as a number only on Bun; a `null` part returns `-32602`; `1E400`, lone surrogates, and a UTF-8 BOM return `-32700`.
  - `contextId` is written into the reply in the task history.

## Updating Rust dependencies

Run `fnode build --update` (or `fnet build --update`) to run `cargo update` in `.workspace/<name>/` before building. Cargo's own update lines are printed directly; if the registry cannot be reached, the build fails and `Cargo.lock` is left untouched.
- **Strict runtime isolation & capability checks:** `npm:` and `node:` imports are refused at build time, as are browser/JS-only constructs (`form:`, `new:`, `f::`, `call:` with `new:`/`context:`/`libExp`, `cli:` entry flow) and unsupported enabled features (`features.host`, `features.app`, `features.copy`, `features.cli.extend`, `features.cli.fargs`, `features.back`, explicit `features.play: true`). Each refusal inspects what the project file explicitly turned on (matching Bun's activation rules) and names the dual-runtime opt-out (e.g. `t::rust::s::features.copy: false`). Non-missing features warn instead of refusing (`removed-node-features`, `features.symlinks`, `features.app.extend`, `features.cli.node_options`, `features.cli.node.options`, `features.cli.mcp.sdk`, `features.print_runners`). `fnet deploy` on Rust flows is refused (`fnetai/cli#532`; use `fnet cli:install`). `checkToolSchemas` runs on Rust MCP flows, and `checkRustSecretReads` checks `<ctx>.secret("literal")` on parameters typed with `Context`.
- **Panics inside steps:** every step and module dispatch is wrapped in a catch-unwind future, so a Rust panic becomes a `FlowStepError` (`name: "Panic"`) catchable by `try:` / `except:` at any recursion depth.
- **Known differences vs Bun in native Rust flows:**
  1. **`print:` non-string formatting:** both runtimes write `print:` to `stdout` in default and server modes and divert it to `stderr` in protocol modes (`call`, `pipeline`, and MCP stdio). For non-strings, Rust formats compact JS-parity JSON whereas Bun prints via `console.log` (`util.inspect`).
  2. **Plain-object `raise:` fields:** raising any plain object reads `name`, `code`, and `status` in addition to `message` (Bun reads `name`/`code`/`status` only on map-form `raise:` and keeps only `message` on plain objects).
  3. **Recursion depth cap:** recursive subworkflow and module (`m::`) calls are capped at 50,000 frames and fail with a clean `RangeError` (`Maximum call stack size exceeded`) rather than crashing the process with a stack overflow (frames hop onto a fresh Tokio task every 64 levels on a 64 MiB stack thread).
  4. **`Value::Null` for missing values inside `e::`:** inside verbatim Rust `e::` expressions, absent `v::missing` / `for::missing` and absent error fields (`error["code"]`) evaluate to `serde_json::Value::Null` (so `serde_json::json!({"k": v::missing})` keeps `"k": null`, whereas YAML `{ k: v::missing }` omits `"k"`, and `error.get("code").cloned()` yields `Option::None` → undefined/omitted).
  5. **Panics in `src:` code:** a Rust panic inside a `call: src:` module is caught as `FlowStepError` with `name: "Panic"` (whereas a runtime type/null error in a Bun JS `src/` module throws `TypeError`).
  6. **`from:` without `import:` is refused:** writing `from: src:<mod>` (or `from: crate:<name>`) with `call: <fn>` without `import:` is refused at build time and points to `import: src:<mod>` + `call: <fn>` (in Bun, `from:` without `import:` ignores `call: <fn>` and calls `default` or returns `null`).
  7. **`parallel:` ordering and `cancel: true` (`#468`, `#439`):** on both Bun and Rust, default `parallel:` uses one deterministic FIFO queue per run (one leaf step per turn, written order at start, global signal wait order), and results keep the order you wrote. `unordered: true` takes branches out of the queue (letting Tokio run them across cores on Rust). With opt-in `cancel: true`, both runtimes cancel and await losing branches (including nested plain `parallel:`, `shell:`, `call: bin:`, `pipeline:`, in-flight `http:`, `prompt:`, `sleep:`, `wait:`, `retry:` backoff, and subflows). One difference remains for functions running in a losing branch: on Rust an async function's future is dropped (so it stops at its next `.await` and its `Drop` runs), whereas on Bun the function keeps running in the background and its result is discarded unless it listens to the abort signal; sync Rust functions cannot be preempted mid-call (they finish inline and stop at the next step).
  8. **Cancellation in token-free flows:** a Rust flow without a process step (`call: bin:`, `pipeline:`, `shell:`), `schedule:`, `prompt:`, `receive: { ask }`, `a2a`, or `parallel: cancel: true` carries no `CancelToken`, so MCP `notifications/cancelled` does nothing between two `src:` steps while Bun stops. Flows that include a process step or `parallel: cancel: true` check `CancelToken` at the start of every step and interrupt `retry:` backoff immediately (the other features carry `CancelToken` for their own waits and shutdown).
  9. **Indexing half of a surrogate pair (`v::s[i]`):** indexing into a character outside the Basic Multilingual Plane (e.g. an emoji) at a single UTF-16 code unit returns `U+FFFD` on Rust (since Rust strings are valid UTF-8 and cannot hold an unpaired surrogate), whereas Bun returns the unpaired half.

## `receive: { ask }` without a host

Hostless `receive: { ask }` runs natively in Rust across:

- **Terminal (`default` mode):** prompts interactively on a TTY (using the shared `prompt:` widgets, zero env/fd backdoors), sets `by` to the OS username (`libc::getpwuid_r` on Unix with `USER` / `LOGNAME` / `USERNAME` / `"local"` fallback; `USERNAME` / `USER` / `"local"` on Windows) and `asked: true`, honors `until:` with a stepped timer (>24.8 days safe) that restores raw mode and cursor visibility before continuing with `as: null`, and keeps background `shell:` `fork:` children alive until the run ends. Piped stdin reads answers line-by-line via the shared prompt pipe reader (matching Bun); empty/EOF stdin exits 1 with `"The input ended before the question ... was answered. A prompt needs a terminal."` (`PROMPT_INPUT_ENDED`).
- **MCP (`2025-06-18`, `2025-11-25`, `2026-07-28`):** uses 1-step (single answer + form, or multi-answer without form) and 2-step (multi-answer + form so `form: false` skips the form) elicitation for both `tool:` flows and the single project tool (including alongside `resource:` flows) with `by: "mcp"` and `asked: true`. On `2026-07-28`, `asking_until` and per-answer `until` are included inside the HMAC-signed `requestState` (returning `-32602` on tampering or corruption). On `2025-*`, a live `until:` timer sends `notifications/cancelled` (reason omitted) and returns `null`.
- **A2A (`1.0`):** pauses in `input-required` with `metadata.askingUntil`, re-asks on AS8/misfit errors, clears the live `until:` timer on `CancelTask` or resume, completes with `null` on `until:` expiry (late `SendMessage` gets `-32004`), and returns `by: "a2a"` with `asked: true`.
- **Secrets guard:** a secret read in this run found inside `ask` (`of`, `say`, `about`, `answers`, or `form` names/titles/descriptions/defaults/choices) is refused before anything is shown or sent (not redacted).
- **Host-only forms stay refused at build time:** `receive:` with `message:` and no `ask:`, and `receive:` with `until:` alone, are refused at build time on Rust (they need a host that keeps runs, such as an Atom; use a Bun project).
- **Hostless invocation modes:** invoking a `receive: { ask }` flow via `--cli-mode http`, `call`, or `pipeline` fails at runtime with Bun's refusal message (`run it in an Atom, in a terminal, as an MCP tool, or as an A2A skill`).
- **Computing `until:` in a Rust flow:** `e::` expressions are Rust (not JS `new Date(...)`). With `dependencies: { chrono: "0.4" }`, a deadline 7 days from now is:
  ```yaml
  until: "e::(chrono::Utc::now() + chrono::Duration::days(7)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)"
  ```
- **Accepted differences vs Bun:**
  - `additionalProperties: false` is omitted from the MCP `requestedSchema` (it is not part of MCP's form schema; the server still refuses unknown fields).
  - Error wording for elicitation answers reuses Flownet's own Ajv-parity `email`/`uri`/`date`/`date-time` format functions (`regex` crate) and enforces the closed elicitation field list (`type`, `title`, `description`, `default`, `enumNames`, `minLength`, `maxLength`, `format`, `enum`, `oneOf`, `minimum`, `maximum`, `items`), matching Bun/Ajv error wording and failing loudly on any unsupported keyword.
  - No `reason` field is sent in `notifications/cancelled` when a live `until:` deadline expires over MCP `2025-*`.
  - `0x10` is not accepted as a number.
  - Exiting via terminal cancel returns exit code `130` (Bun exits `1`), matching `prompt:`.

## Related

- `write-a-flow-in-rust.md`
- `which-runtimes-does-flownet-support.md`
- `choose-the-entry-file-of-a-node.md`
- `what-is-fnode-reference.md`
- `reference/fbin.md`
