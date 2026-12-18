---
tags:
  - flownet
  - runtime
  - node
  - bun
  - python
  - rust

summary: |
  A node project runs on `bun` (the default), `node` (deprecated), `python` or `rust`. A flow
  project runs on `bun` (the default), `rust`, or `node` (deprecated). The runtime is chosen
  when the project is created and is written in the project file. The node runtime is deprecated
  and goes away in 2.0; `fnode migrate` / `fnet migrate` move a project to bun
  (move-a-project-from-the-node-runtime-to-bun.md).

queries:
  # Questions
  - "Which runtimes does Flownet support?"
  - "Can I write a Flownet node in Python?"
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
  - "--runtime python"
  - "s::runtime.type"

  # Imperative/task forms
  - "Create a node with the Bun runtime"
  - "Choose the runtime of a project"
  - "Learn which runtimes a node can use"
---

# Which runtimes does Flownet support?

| Project | Runtimes |
| --- | --- |
| node (`fnode`) | `bun` (default), `node`, `python`, `rust` |
| flow (`fnet`) | `bun` (default), `rust`, `node` |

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

## Python nodes (`fnode --runtime python`)

The generated Python CLI runs `def default` and awaits `async def default` Cores via `asyncio.run`, handling `--version`, `-h`/`--help` (curated from `input:` schema when declared), and `--stdout-format json|pretty` (2-space indented UTF-8 JSON, matching Bun). Uncaught exceptions print `Error: <message>` to stderr with exit code `1` (set `FLOWNET_TRACEBACK=1` for full tracebacks; any Core exception carrying optional `name`, `code`, and `status` attributes works identically in workspace and PyPI packages via duck typing), `BrokenPipeError` on stdout writes exits `0` quietly, and `SIGINT` uses the OS default signal disposition. Typed flag coercion, `--json '<object>'` deep-merge (non-object `--json` values are refused with `Error: Invalid JSON for --json: expected a JSON object`, matching Bun), `--no-<key>`, `--` option termination, and positional-argument rejection are opt-in via `features.runtime.typed_flags: true` (written automatically by `fnode create --runtime python`) so existing Python nodes keep main's exact raw-string argument parsing unchanged. Known difference from Rust: arguments after `--` (e.g. `-- --name x`) are treated as positional arguments and refused in Python, whereas Rust keeps parsing flags after `--`.

Input schema validation is opt-in via `features.runtime.validate_input: true` (also written automatically by `fnode create --runtime python`), and implies typed flag parsing (`typed_flags`) automatically so integer, number, and boolean flags validate properly. Only when `validate_input: true` is set alongside an `input:` schema does the build pin `jsonschema==4.26.0` (in both `.conda` and `setup.py` `install_requires`, respecting any user-declared `jsonschema` version), inject property/`allOf` schema `default` values, check all 26 `ajv-formats` `"full"` formats using stdlib checkers (unknown formats pass; known difference: `format: regex` compiles with Python `re` rather than JS `RegExp`, rejecting Python-only inline flags like `(?i)` and `(?P<name>...)`), and print Ajv-shaped `Validation Errors:` on stderr with exit code `1` (resolving `$ref` target paths such as `#/$defs/Email/format`). Pipeline mode (`features.cli.pipeline.enabled: true`) adds `--cli-mode pipeline` (also accepting `--cli_mode`, `--pipeline-mode`/`--pipeline_mode lines|full`, and `--pipeline-format`/`--pipeline_format json|text`, falling through to text for any non-`json` format to match Bun and Rust) with zero extra dependencies: compact NDJSON lines continuing on per-line errors (`Error processing line: ...`, including `Error processing line: expected a JSON object` for non-object JSON lines), pretty JSON in `full` mode (exit `1` on error), lossy UTF-8 text lines passed as `{"data": ...}` without schema validation (printing strings as-is and non-string values as 2-space indented JSON, matching Rust), and quiet `BrokenPipeError` exit `0` on stdout.

HTTP (`features.cli.http.enabled: true`) and webhook (`features.cli.webhook.enabled: true`) server modes pin `h11==0.16.0` (only when enabled, in `.conda`, `.workspace/setup.py`, and `to-pyip` `setup.py`; user-declared `h11` pins below `0.16.0` or without a `>=0.16.0` floor are refused at build time to prevent CVE-2025-43859) and run on `asyncio` with full HTTP/1.1 hardening: 16 KiB header/chunk-line/trailer cap (`431` + close), `Content-Length` + `Transfer-Encoding` smuggling rejection (`400` + close), HTTP/1.1 mandatory `Host` check (`400`), `Expect: 100-continue` support, 12 s per-request header timeout, dual-stack `[::]` bind when no host is configured or `--cli-host ::` is passed, single-socket first-address bind for hostnames such as `localhost`, strict JSON parsing (rejecting `NaN`/`Infinity` literals and serializing non-finite floats from Core returns as `null`), surrogate-safe JSON error responses, default OS signal disposition (`SIGINT`/`SIGTERM`), and EPIPE/closed-stdio-safe stdout/stderr startup logging. New projects created with `fnode create --runtime python` write `s::cli.host: 127.0.0.1` so servers bind localhost by default; existing projects without a host keep binding all interfaces and print `listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict` on stderr (silent whenever `--cli-host`, `<BIN>_HOST`, or `cli.host` is set). Precedence is `--cli-port`/`--cli-host` > `<BIN>_PORT`/`<BIN>_HOST` (when `cli.port` or `cli.host` is declared) > `cli.port`/`cli.host` > `3000` / all interfaces, with `--cli-port 0` supported for ephemeral ports and `--cli-port`/`--cli-host`/`--webhook-*` passing through unchanged in `default` mode. Webhook mode verifies `sha256=<hex>` HMAC-SHA256 over the exact raw request body bytes using `hmac.compare_digest` (strict lowercase 64-char hex, `--webhook-secret` > `WEBHOOK_SECRET`, `401`/`400`/`404`/`405`/`500`/`200` + CORS preserving custom signature header casing). Known differences vs Bun/Rust: non-object JSON request bodies (such as `[1,2]`) return `500` with `{"error":"Request body must be a JSON object"}` (and `"type":"processing_error"` in webhook mode) because Python Cores accept `**kwargs`; `async def default` runs directly on the `asyncio` event loop while sync `def default` runs via `asyncio.to_thread` (bounded by Python's default thread-pool limit, `min(32, cpu_count + 4)`); and because the HTTP/1.1 framing layer is `h11==0.16.0`, minor wire-level differences exist vs Bun/Rust for empty HTTP status reason phrases, a stray leading CRLF before a pipelined request, `HTTP/9.9` version lines, a short body followed by TCP half-close, oversized chunk-size digits, obsolete multi-line header folding (`obs-fold`), and duplicate `Host` headers.

WebSocket server mode (`features.cli.websocket.enabled: true`) pins `websockets==15.0.1` (only when enabled, in `.conda`, `.workspace/setup.py`, and `to-pyip` `setup.py`; user pins below `14.0` or without a `>=14.0` floor are refused at build time, and WebSocket-only projects do not pull `h11`). It shares the same bind precedence, loopback notice, dual-stack `::` / single-socket `localhost` binding, `SIG_DFL` signal handling, and EPIPE/closed-stdio safety as HTTP/webhook, with `compression=None` (no `permessage-deflate`), `max_size=100 MiB` (Close `1009` on oversized single or fragmented messages), `open_timeout=12 s` handshake timeout (silent, drip, and partial handshakes closed at 12 s), exact 16 KiB handshake header cap (`431`), `426 Upgrade Required` on plain non-upgrade requests (`GET`/`POST`/`HEAD`, with no body on `HEAD`), `405` on non-`GET` upgrade requests (no body on `HEAD`), `400` on invalid `Sec-WebSocket-Key`, first-requested subprotocol echo, single Pong on Ping, Close `1007` on invalid UTF-8 text frames, Close `1002` on unmasked client frames, one `WebSocket error: …` stderr line per `1002`/`1007`/`1009` protocol error while keeping abrupt disconnects silent, lone-surrogate escaping (`\udXXX`) in JSON success replies while keeping normal Unicode raw UTF-8 (shared with HTTP and webhook), concurrent same-client and cross-client message dispatch, and `--ws-heartbeat` (default `30000` ms, empty string falls back to `30000`, `0` disables heartbeat and omits `Heartbeat interval:`, library `ping_interval=None`/`ping_timeout=None` so only the Flownet heartbeat fires). Known differences vs Bun/Rust: non-object JSON WebSocket messages (such as `[1]`, `"hi"`, `42`, `null`) return `{"error":"Message must be a JSON object","type":"processing_error"}` while keeping the socket open because Python Cores accept `**kwargs`; invalid JSON / plain text / binary non-JSON frames pass `{"data": text}` to Core identically to Bun and Rust; `async def default` runs directly on the `asyncio` event loop while sync `def default` runs via `asyncio.to_thread` (bounded by Python's default thread-pool limit, `min(32, cpu_count + 4)`); and Python enforces strict RFC 6455 upgrade validation (`HTTP/1.0` upgrade -> `400`, missing `Host` -> `400`, `Sec-WebSocket-Version: 8` -> `400`), matching Rust whereas Bun upgrades those three with `101`.

MCP server mode (`features.cli.mcp.enabled: true`, or auto-enabled by `features.cli.mcp.resources: true` / `[readme, input]`) pins `mcp==2.3.0` (only when enabled, in `.conda`, `.workspace/setup.py`, and `to-pyip` `setup.py`; user pins below `2.0.0` or without a `>=2.0.0` floor are refused at build time, `h11` pins below `0.16.0` are refused, and when `input:` or `cli.mcp.tool.output` is declared `jsonschema==4.26.0` is also pinned explicitly; note that stdio-only still pulls `uvicorn` and `h11` transitively through `mcp`). It serves the node's single tool (`cli.mcp.tool.{name, title, description, annotations, output}`) with Ajv-formatted input/output validation (`data<path> <msg>` across all 26 `ajv-formats` `"full"` formats, without injecting schema defaults into MCP tool arguments), `structuredContent` when `cli.mcp.tool.output` is set, `FlowError` duck-typed facts (`name`, `code`, `status`) mapped to `_meta['ai.flownet/error']` (ignoring built-in `AttributeError`/`ImportError`/`NameError` `.name` and `SystemExit.code`), `BaseException` containment (including `SystemExit`) as tool errors while re-raising `KeyboardInterrupt` / cancellation, project resources (`flownet://<project>/readme` and `flownet://<project>/input`, `resources/templates/list` returning `{"resourceTemplates":[]}`, `-32602` with `data: { uri }` on unknown URI), `notifications/cancelled` cancellation of in-flight `async def default` runs (and `abandon_on_cancel=True` thread offload for sync Cores), fd 0/1/2 `/dev/null` pre-open plus fd 0 -> `/dev/null` and fd 1 -> stderr diversion so Core `print()` never corrupts JSON-RPC stdout even with `2>&-`, lossy UTF-8 decoding (`U+FFFD`), lone-surrogate escaping (`\udXXX`) in JSON-RPC responses while preserving normal Unicode raw UTF-8, silent dropping of malformed/batch/non-2.0/`id:null`/out-of-`i64`/`method`+`result` lines (accepting integer-valued float ids such as `5.0` and `1e3` normalized to `5` and `1000`), and a 16 MiB stdio line cap with O(1)-memory top-level `"id"` extraction returning `-32600 "Request too large"` plus a stderr `16 MiB` notice while keeping the session alive. `--mcp-transport` supports `stdio` (default) and `http` (in `default` mode `--mcp-transport` passes through untouched to Core). Streamable HTTP (`--mcp-transport http`) mounts `mcp==2.3.0`'s `StreamableHTTPSessionManager` directly on the hardened `h11` server (16 KiB header/chunk-line/trailer cap `431`, 12 s per-request header timeout exempting open `GET` SSE streams, `CL+TE` rejection `400`, mandatory `Host` `400`, raised listen backlog `max(SOMAXCONN, 1024)`), enforcing pre-body Host & Origin DNS-rebinding guards (`403` JSON-RPC `-32000` before reading request bodies, rejecting duplicate `Host`, `Origin: null`, and bare `::1` vs `[::1]`; the incoming `Host` header is lowercased while `cli.mcp.hosts` entries are compared as written, so write them in lowercase, as with Bun and Rust), no CORS (`OPTIONS`/other non-`GET`/`POST`/`DELETE` -> `405 Allow: GET, POST, DELETE`), 4 MiB MCP body cap (`413` JSON-RPC `-32000`), `2025-*` stateful sessions with `Mcp-Session-Id` on `200`/`202`, idle eviction (`cli.mcp.session_idle`), atomic `2025` JSON-RPC batches (rejecting invalid elements before executing anything), `2026-07-28` stateless `server/discover` and `tools/call`, `--cli-verbose` request and session lifecycle logs, optional companion `/<path>/input` (`cli.mcp.http: true`, 128 MiB body cap), and optional companion `/<path>/ws` (`cli.mcp.ws: true`, gating `websockets==15.0.1` only when enabled, 16 MiB `max_size` Close `1009`, `HTTP/1.0` upgrade `400`, pipelined-bytes-after-upgrade `400`). Known differences vs Bun: `resources` capability advertises `subscribe: false`, `arguments: null` is treated as `{}`, extra top-level JSON-RPC fields are tolerated, integer ids above `2^53` (up to `i64::MAX`) are accepted as exact integers, `additionalProperties`/`anyOf` schemas may report a different number of validation error items than Ajv, `h11` emits empty HTTP status reason phrases, `/<path>/ws` upgrade edge cases (upgrade request carrying a body, duplicate `Upgrade` headers, or absolute-form request target) are rejected differently than Bun, idle session eviction never closes a session while a `GET` SSE stream or tool call is open (same as Rust; Bun evicts it, closing the stream and failing the call with `REQUEST_TIMEOUT`), a non-object JSON message on `/<path>/ws` is refused with `{"error":"Message must be a JSON object"}` and a non-object `/<path>/input` body with `500` `{"error":"Request body must be a JSON object"}` because Python Cores take keyword arguments (Bun and Rust pass the value to Core), `/<path>/ws` parse errors keep Bun's shape `{"error":"JSON Parse error: <message>"}` but the message text comes from Python's `json` module, while `/<path>/input` parse errors carry no `JSON Parse error: ` prefix, `404` responses send `Content-Type: text/plain` without `;charset=utf-8`, and the Origin guard is stricter than Bun: an Origin with userinfo (`http://user@localhost`) or an IP literal that Bun normalizes (`127.1`, `[0:0:0:0:0:0:0:1]`) gets `403`, as in Rust.

Declared `secrets:` (same build-time validation as Bun and Rust) pins `PyYAML==6.0.3` (strictly when `secrets:` is declared, `>=6.0` floor, in `.conda`, `.workspace/setup.py`, and `to-pyip` `setup.py`) and emits `SECRETS`, `SECRETS_SAID` (<= 200 chars, control/bidi stripped), `Context`, `secret()`, and `redact()` into `_flownet.py` (re-exported from `<package_name>` in PyPI packages), sharing a single process-global read registry and lock via `sys.__dict__` (with a per-project `ContextVar` keyed by project/package name so duplicate module copies of the same project share context while nested Flownet packages keep their own `Context` isolated). Declaring a `context` parameter on `default` and calling `context.secret(name)` is the portable API across workspace runs and published PyPI packages; the CLI injects `context` **only** when `default` explicitly declares `context` (never via `**kwargs`), and when `context` is declared the runtime `Context` always wins so an input field named `context` is unreachable in that case. `.fnet/secrets.fnet` is parsed via `yaml.parse(..., Loader=CSafeLoader/SafeLoader)` using YAML 1.2 core scalar resolution (keeping YAML 1.1-only forms like `yes`/`no`/`on`/`off` and sexagesimal as text, accepting anchors/aliases, `<<` merges, `!!str`/`!!binary`/`!!null x`, multi-doc rejection, and lossy non-UTF-8; invalid-UTF-8 environment variables are decoded lossily to `U+FFFD` like Bun) with Rust's exact 6 caps (16 MiB file, 1,024 depth, 1,000,000 nodes, 1,024 aliases, 10,000 alias-expanded elements, 4,096 merge steps) and refusal of `U+0085` (NEL), `U+2028` (LS), and `U+2029` (PS) **anywhere** in the file, including inside quoted values (failing closed as unreadable where Bun and Rust read them). Known YAML 1.1 parser differences vs Bun: PyYAML's pure-Python `SafeLoader` refuses certain tabs that `CSafeLoader`/Bun/Rust accept, `CSafeLoader` refuses `%YAML 1.3`/`%FOO` directives and a BOM at the start of a later line (which the pure-Python `SafeLoader` and Bun read), PyYAML rejects C0 controls (`\x01`, etc.), DEL, C1 controls, `U+FFFE`, `: emptykey`, `&a:b-c`, and a bare document after `...` (all failing closed as unreadable), and explicit `!<tag:yaml.org,2002:int> 12` fails with `"not text: ... a number"` whereas Bun and Rust read the text `"12"`. Lookup order is host provider (empty refuses without falling back) -> env (`UPPER`) -> `.fnet/secrets.fnet` in cwd, up 3 parents, then `$HOME/.fnet/secrets.fnet`. Every read secret (`>= 4` UTF-16 code units, longest-first across raw, JSON-escaped, `repr`, and `ascii` forms) is redacted across all CLI/server/pipeline error paths, `SystemExit` messages (which servers also contain without crashing), MCP `_meta['ai.flownet/error']`, and `FLOWNET_TRACEBACK=1` tracebacks. When `output:` (or `fnet/output.yaml`) is present, `OUTPUT_SCHEMA_JSON` and `output_schema()` are emitted into `_flownet.py` (importable without the CLI, and reused by `to-pyip`). `type: pypi` packages share the exact same generated CLI and package-local `_flownet` module inside `<package_name>/` and ship PEP 561 `py.typed` + `<package_name>/__init__.pyi` stubs whose `default(...)` parameters are parsed from the Core's real signature via isolated `python3 -I` `ast` (falling back to `(*args: Any, **kwargs: Any)` when decorated, reassigned, or unparseable) with types refined from `input:` / `output:`.

## Related

- `how-does-a-node-give-its-types-to-typescript.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `bring-a-style-sheet-with-a-node.md`
- `say-whether-a-build-writes-source-maps.md`
- `keep-a-javascript-and-a-python-core-in-one-node.md`
- `what-is-a-reference-core.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `create-your-first-node.md`
- `write-a-flow-in-rust.md`
- `reference/rust.md`
