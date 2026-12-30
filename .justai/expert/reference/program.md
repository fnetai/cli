---
tags:
  - flownet
  - cli
  - program
  - cli-mode
  - http
  - webhook
  - websocket
  - pipeline
  - reference

summary: |
  The command line program of a project (`fnet cli`, `fnode cli`, the `bin` of its package)
  and the ways it can be reached: run with arguments (the default), in a Unix pipeline
  (`--cli-mode pipeline`), as an HTTP endpoint (`http`), as a webhook with a signed body
  (`webhook`), over a WebSocket (`websocket`), and as an MCP server or an A2A agent, which
  have references of their own. Each mode but the default is switched on in the project
  file. Each line, request or message is one run of the flow (or of the function of a node).

queries:
  # Questions
  - "Which modes does the command line program of a Flownet project have?"
  - "What is --cli-mode?"
  - "How do I serve a flow over HTTP?"
  - "How do I receive a webhook with a flow?"
  - "How do I use a flow in a Unix pipeline?"
  - "How do I serve a flow over WebSocket?"
  - "How do I make the server of a flow listen on localhost only?"
  - "Which exit code does the program of a flow end with?"
  - "Does the http mode check the input schema?"
  - "Which modes of a program run the flow named cli instead of main?"

  # Noun/keyword phrases
  - "--cli-mode http"
  - "--cli-mode webhook"
  - "--cli-mode websocket"
  - "--cli-mode pipeline"
  - "--cli-port --cli-host"
  - "How do I give the program of a project a default port and still set it from outside?"
  - "cli.port cli.host AGENT_BOARD_PORT"
  - "--stdout-format json"
  - "--json CLI input flag"
  - "How do I pass a JSON object as arguments to fnet cli or fnode cli?"
  - "--pipeline-mode full, --pipeline-format text"
  - "--webhook-secret, WEBHOOK_SECRET, x-hub-signature-256"
  - "features.cli.http.enabled, cli.webhook.enabled, cli.websocket.enabled, cli.pipeline.enabled"
  - "Modes of fnet cli"

  # Imperative/task forms
  - "Turn a flow into an API"
  - "Run a flow for every line of a file"
  - "Verify the signature of a webhook"
  - "Start the program of a project as a server"

  # Symptoms
  - "Unknown CLI mode: http"
  - "Unknown CLI mode: pipeline"
  - "The pipeline mode prints nothing"
  - "The pipeline prints nothing for a file"
  - "Invalid signature"
  - "Missing signature header: x-hub-signature-256"
---

# The command line program of a project

A build gives a project a command line program, `dist/cli/esm/index.js` in the workspace.
`fnet cli` (a flow project) and `fnode cli` (a node project) run it from the project folder,
and a published package has it as its `bin`. It runs the flow named `cli`, or `main` when
there is none (`reference/forms.md`, "The flows a project is entered through") — on both Bun
and Rust in the default run, `call`, `pipeline`, `http`, `webhook`, `websocket`, and the MCP
tool of the project; importing the project as a library still runs `main`. In a node project
it runs the function.

## The modes of the program: `--cli-mode`

The command line program of a project has these modes. A mode is how the program is reached,
and `--cli-mode <mode>` chooses it:

| Mode | Switched on by | The program |
| --- | --- | --- |
| none (the default) | nothing | runs once with its arguments as the params, prints the result, ends |
| `pipeline` | `features: cli: pipeline: enabled: true` | reads its standard input, writes results on its standard output |
| `http` | `cli: http: enabled: true` | answers `POST /<name>` with JSON |
| `webhook` | `cli: webhook: enabled: true` | answers `POST /webhook`, checking the signature of the body |
| `websocket` | `cli: websocket: enabled: true` | answers the messages of a WebSocket |
| `mcp` | a flow with `tool:`, or `cli: mcp: enabled: true` | is an MCP server: `reference/mcp.md` |
| `a2a` | a flow with `skill:` (flow projects) | is an A2A agent: `reference/a2a.md` |
| `app` | `cli: app: enabled: true` (flow projects, Bun & Rust) | serves its embedded page (`dist/app`) and `POST /api/<flow>`: `give-a-program-a-browser-page.md` |

A mode that is not switched on is not in the program, which says so and ends with 1:

```text
Unknown CLI mode: http
Available modes: default, pipeline
```

In every mode one **run** is one call of the flow (or of the function) with one object as its
params, by an engine of its own: runs share nothing.

## With arguments (the default)

```bash
fnet cli --name Ada                       # a param is --<name> <value>
fnet cli --json '{"name":"Ada"}'          # a raw JSON object as input (bun runtime)
fnet cli --name Ada --stdout-format json  # the result as JSON, for a program that reads it
```

- The result is printed on the standard output; a flow that returns nothing prints nothing.
  In a pipe, text, numbers, booleans, and `null` print the same on Bun and Rust flows; an object is
  shown for people (`Bun.inspect` on Bun, pretty JSON on Rust); any script reading output should pass
  `--stdout-format json` (or `--pipeline-format json` in pipeline mode):

| Value | Default pipe (Bun) | Default pipe (Rust) | `--stdout-format json` | `--pipeline-format text` (Bun / Rust) | `--pipeline-format json` |
| --- | --- | --- | --- | --- | --- |
| `"hello"` | `hello` | `hello` | `"hello"` | `hello` / `hello` | `"hello"` |
| `42` | `42` | `42` | `42` | `42` / `42` | `42` |
| `true` | `true` | `true` | `true` | `true` / `true` | `true` |
| `null` | `null` | `null` | `null` | `null` / `null` | `null` |
| no `return:` | *(empty)* | *(empty)* | *(empty)* | `null` / `null` | `null` |
| `{ a: 1, b: "two" }` | `Bun.inspect` (`a: 1, b: "two",`) | pretty JSON | pretty JSON | `Bun.inspect` / pretty JSON | `{"a":1,"b":"two"}` |

- Note: in a terminal (TTY), Bun's default output may include ANSI colors; in a pipe it does not.
  For a Rust node, a Core that returns nothing or `null` prints nothing in default mode and `null`
  under `--stdout-format json`.
- A run that fails writes the message of its error on the standard error and ends with `1`;
  a run that succeeds ends with `0`.
- The arguments are checked against the input schema of the project (`input:`) before the
  run.
- On the `bun` runtime, `--json '<object>'` (or `--json='<object>'`) supplies a JSON object as
  input. Non-object JSON (arrays, primitives) and invalid JSON fail with `Error: ...` and exit
  `1`, unless `--help` or `--version` is also passed (which always win and exit `0`). Inputs
  are deep-merged at every nesting depth in precedence order `fargs` config < `--json` <
  individual CLI flags, with nested objects merged and arrays replaced rather than concatenated
  (for example, `--json '{"opts":{"a":1,"b":2}}' --opts.a 5` produces
  `{ opts: { a: 5, b: 2 } }`). The flag is skipped at build time — leaving `--json` untouched —
  when the project declares an `input:` property or an
  entry-flow `param` named `json`, or when the project declares neither an `input:` schema nor
  entry-flow `params:` (so a Core or flow reading undeclared `json` keeps working). Note that a
  project that declares `input:` without a `json` property, whose Core reads an undeclared
  `args.json`, now gets `--json` treated as JSON input; declaring `json` in `input:` keeps the
  old behavior.
- **Flags and `--help`:** Both Bun and Rust read declared flags from `input:` with the same rules, share one `--help` layout across all modes (`--help=schema` prints the JSON schema), and never echo values in reader error lines. See `reference/flags.md` for every rule, table, example, and change.
- **Config-file arguments (`features.cli.fargs`):** on the `bun` runtime, `features.cli.fargs: true`
  (shorthand for `{ enabled: true }`) or `{ enabled: true, default: <name>, tags: [...] }` loads
  initial input from `@fnet/config` when `--fargs <name>` or `--fargs=<name>` is passed (with
  optional `--ftag <tag>` or `--ftag=<tag>`). `--fargs` and `--ftag` are stripped before schema
  validation and never appear in the node/flow input (so closed schemas work cleanly).
  `features.cli.fargs` is not supported on the Rust runtime (it relies on `@fnet/config` and
  `@fnet/yaml`); pass input with `--json` and override individual flags (for example:
  `--json '{"name":"Ada","count":1}' --name Bob`). For a dual-runtime project, turn it off for
  Rust with `t::rust::s::features.cli.fargs: false`.
- **Two dashes on CLI flags:** Flownet's own flags are `--ftag`, `--fargs`, and `--fworkspace`.
  Single-dash `-ftag`, `-fargs`, or `-fworkspace` before `--` exits `1` on Flownet's own commands
  (`build`, `deploy`, `yml`, `file`, etc.). On pass-through commands that hand arguments to a
  program (`cli`, `with`, `bun`, `cargo`, `frun`, etc.), it prints one warning line and passes
  the argument through unchanged.

Reference: `program/01.yml`.

## In a pipeline: `--cli-mode pipeline`

```bash
cat orders.jsonl | fnet cli --cli-mode pipeline | jq .price
```

| Flag | Does |
| --- | --- |
| `--pipeline-mode lines` (when nothing is said) | every line is one run; its result is printed as one line of JSON |
| `--pipeline-mode full` | the whole input is one JSON value and one run; the result is printed as JSON over several lines; a failure ends with `1` |
| `--pipeline-format json` (when nothing is said) | a line (or the input) is JSON: the params; blank lines (empty or space/tab only) are skipped |
| `--pipeline-format text` | a line is taken as it is, as the param `data`; the result is printed as the default mode prints it (see the output table under "With arguments" above; scripts should use the default `--pipeline-format json`) |
| `--pipeline-order input` (default) / `completion` | `input` runs lines concurrently and prints results in input order (default on both Bun and Rust); `completion` prints each result as soon as it finishes (the previous Bun default, kept and not deprecated) |
| `--pipeline-concurrency <n>` (default `256`) | bounds concurrent in-flight lines (and the reorder window) with stdin backpressure (strict positive decimal integer `1..=65536`). With `n > 1`, side-effect order across lines is not deterministic; use `--pipeline-concurrency 1` for deterministic side effects. Sync Rust nodes accept and validate the flag and run sequentially (`1`) |

- In `lines`, `\n` is the only line delimiter (a lone `\r` stays part of the line; `\r\n` strips `\r` before `\n`). In JSON format, lines containing only ASCII space/tab (after stripping `\r\n`/`\n`) are skipped; every other line is parsed as-is (so BOM-only or NBSP-prefixed lines error on both Bun and Rust). A line that is not JSON, or whose run fails or panics, is said on the standard error (`Error processing line: <message>`); the other lines go on, and the program ends with `0`.
- Passing a bare `--pipeline-mode`, `--pipeline-format`, `--pipeline-order`, or `--pipeline-concurrency` with no value exits `1` with `--<flag>: needs a value` on both Bun and Rust (see `reference/flags.md`).
- Standard output carries only pipeline results; flow `print:` steps, `print_steps`, Core logs, and inherited child stdout are diverted to standard error on Bun and Rust. Downstream `EPIPE` (`| head -1`) exits `0`.
- The program ends when the input has ended and the last run is done. Up to 1.37.0 it ended
  as soon as the input ended, and a run that was still going then printed nothing: always
  for a flow that takes time, and now and then for one that does not, when the input was a
  file or a short pipe (fnetai/cli#153).

Reference: `program/02.yml`.

## Over HTTP: `--cli-mode http`

```bash
fnet cli --cli-mode http --cli-port 3000 --cli-host 127.0.0.1
curl -s -X POST localhost:3000/my-flow -H 'content-type: application/json' -d '{"drink":"tea"}'
```

| | |
| --- | --- |
| The address | `POST /<name of the project>`; `cli: http: path: <path>` in the project file names another |
| The body | JSON: the params |
| The answer | `200` and what the run returned, as JSON |
| A body that is not valid JSON or fails `input:` validation | `400` and `{ "error": "<message>" }` (validation errors never echo sent values; opt out with `features.runtime.validate_input: false`) |
| A run that fails | `500` and `{ "error": "<message>" }` |
| Another method | `405`; `OPTIONS` is answered for a page (CORS) |
| Another path | `404` |
| `--cli-port` | the port (3000); pass `0` to bind an OS-assigned ephemeral port (printed in the startup line) |
| `--cli-host` | the address to listen on; `127.0.0.1` for this machine alone. New projects created with `fnode create` / `fnet create` write `s::cli.host: 127.0.0.1` so servers bind localhost by default (and MCP over HTTP / A2A get DNS-rebinding Host/Origin protection automatically). Existing projects without `cli.host` or `--cli-host` keep binding all interfaces for backward compatibility and print `listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict` on stderr at startup. Inside containers (such as Docker), bind all interfaces explicitly (`--cli-host 0.0.0.0` or `<BIN>_HOST=0.0.0.0`) because loopback inside a container is unreachable from outside (the `docker` deploy target emits `ENV <BIN>_HOST=0.0.0.0` automatically when `cli.host` is declared). Flownet 2.0 flips the built-in default to loopback (`127.0.0.1`), making all-interface binding opt-in only. **MCP over HTTP security:** when listening on all interfaces without `cli.mcp.hosts` or `cli.mcp.origins`, Host/Origin checks are disabled — keep `cli.host: 127.0.0.1` (or pass `--cli-host 127.0.0.1`) or configure `cli.mcp.hosts` / `cli.mcp.origins` |
| `cli.port`, `cli.host` in the project file | the program's own defaults, for every mode that serves (`http`, `webhook`, `websocket`, MCP over HTTP, A2A). The program then also reads `<BIN>_PORT` and `<BIN>_HOST` (the name of its bin without its npm scope, in capitals, other characters as `_`, and a `_` in front when it begins with a digit: `@fnet/agent-board` reads `AGENT_BOARD_PORT`, `3d-tool` reads `_3D_TOOL_PORT`; a bin with no letter or digit reads `PROGRAM_PORT`), so a service or a shell sets them without a flag. The order: `--cli-port` / `--cli-host`, then the variables, then the project file, then 3000 and every address. A project that says neither is built as before (since 1.47.0) |

Reference: `program/03.yml`; for a node, `serve-a-node-over-http.md`.

## As a webhook: `--cli-mode webhook`

```bash
WEBHOOK_SECRET=... fnet cli --cli-mode webhook --cli-port 3000
```

| | |
| --- | --- |
| The address | `POST /webhook`; `--webhook-path` names another |
| The secret | `--webhook-secret`, or `WEBHOOK_SECRET` in the environment (prefer `WEBHOOK_SECRET` or `secrets:` over `--webhook-secret`, because command-line arguments are visible in process listings such as `ps`). With one, every body must be signed; without one nothing is checked, and the program says so when it starts |
| The signature | the header `x-hub-signature-256` (`--webhook-signature-header` names another): `sha256=` and the HMAC-SHA256 of the raw request body bytes with the secret, in hex, as GitHub signs its webhooks. It is compared in constant time |
| No header | `401` and `{ "error": "Missing signature header: x-hub-signature-256" }`; the flow does not run |
| Another signature | `401` and `{ "error": "Invalid signature" }`; the flow does not run |
| The answer | `200` and what the run returned; `400` for a body that is not JSON; `500` and `{ error, type: "processing_error" }` for a run that fails |
| `--cli-port`, `--cli-host` | as for `http` |

Reference: `program/04.yml`.

## Over a WebSocket: `--cli-mode websocket`

```bash
fnet cli --cli-mode websocket --cli-port 3000
```

- Every message a client sends is one run. A message that is JSON is the params; any other
  text is the param `data`.
- The answer is one message: the JSON of what the run returned. A run that fails answers
  `{ "error": "<message>", "type": "processing_error" }` and keeps the connection open.
- Messages run concurrently, including multiple in-flight messages on the same connection:
  replies are sent as each run finishes and can arrive out of order (include a correlation `id`
  in the payload if your client needs to pair replies with requests).
- Accepts WebSocket upgrades on any path and from any origin with no authentication.
- The server pings its clients every `--ws-heartbeat` milliseconds (30000) and drops one that
  does not answer; pass `--ws-heartbeat 0` to disable heartbeat pings.
- `--cli-port`, `--cli-host` as for `http`. The build adds the package `ws` to the project.
- **Request and message size limits:** HTTP and webhook bodies default to **128 MiB** (`413` above); WebSocket messages default to **100 MiB** (close code `1009` above). Override in the project file with `features.cli.max_body` (e.g. `512kb`, `16mb`, `1gb`) or at runtime with `--cli-max-body <size>`. See `limit-request-body-size.md`.

Reference: `program/05.yml`.

## With an embedded page: `--cli-mode app`

Switch on `features.cli.app.enabled: true` in a flow project (Bun or Rust) to embed the built
page (`dist/app`, source maps excluded) inside the program and serve both the page and its
allowlisted `call: api:<flow>` endpoints from one handler:

- **Port precedence:** `--cli-port` > `<BIN>_PORT` > `PORT` > `cli.port` > `3000` (`0` picks a
  free port). Default bind host: `127.0.0.1` (loopback only).
- **Readiness line:** prints `App ready at http://127.0.0.1:<port>/` once on stdout, with no
  per-request logs.
- **Security:** checks `Host` on loopback binds (`421 host.unknown`; ignores `X-Forwarded-*`),
  and checks `Origin` / `Sec-Fetch-Site` on `/api/` only (`403 request.forged`). When bound to
  `0.0.0.0` behind a proxy that keeps `Host`, no extra flag is needed; when a proxy rewrites
  `Host` (or on a loopback bind), pass `--cli-app-origin https://app.example` (or
  `features.cli.app.origin`). Static assets send `Cache-Control: no-cache`, `ETag`, and `304`;
  API responses send `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and no CORS
  headers.
- **Payloads:** JSON object (`1 MiB` default, `cli.app.max_json`) or `multipart/form-data`
  (`32 MiB` default, `cli.app.max_body`, up to 64 files addressed by RFC 6901 JSON pointers,
  cleaned up from a per-run temp directory as soon as the flow finishes).
- **Shutdown:** on `SIGTERM` / `SIGINT`, stops accepting new connections, cancels active runs,
  lets in-flight responses finish (up to 10 s), cleans up temp dirs, and exits `0`.
- **Transport without a port (`--app-transport stdio`):** default is `http`. With
  `--app-transport stdio` no port is bound, stdout carries binary frames
  (`id u32 BE`, `kind u8` — `1` head <= 64 KiB, `2` data <= 256 KiB, `3` end len 0, `len u32 BE`,
  `payload`), `App ready` and all flow prints go to stderr, and child processes never inherit
  protocol stdin. `--cli-app-origin` accepts custom schemes such as `fnet://localhost` (or
  `http://fnet.localhost`) on `stdio` only. Closing stdin triggers the same graceful shutdown as
  `SIGTERM` within one 10 s deadline even if stdout is not read. See
  `give-a-program-a-browser-page.md` for the frame format and a runnable example.
- **Rust:** builds only the page subgraph via Bun inside `.workspace/<ws>/.page/` and embeds the
  output with `include_bytes!` (SHA-256 ETags computed on the exact bytes).

See `give-a-program-a-browser-page.md`. Reference: `program/07.yml`, `rust/14.yml`.

## What these servers are not

`http`, `webhook` and `websocket` are plain endpoints from the first period of the CLI. They
are kept and now checked, and they are small on purpose:

- **No sign-in.** `http` and `websocket` answer whoever reaches them, and `http` and `webhook`
  answer pages of every origin. Put them behind something that guards them, or on
  `--cli-host 127.0.0.1`. (The MCP server and the A2A agent listen on every address too when
  `--cli-host` is not said; on a loopback address they refuse other hosts and pages, which
  these three do not.)
- **Existing projects without `cli.host` listen on every address when `--cli-host` is not said**, printing a single-line notice on stderr (`listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict`). New projects created with `fnode create` / `fnet create` set `s::cli.host: 127.0.0.1` by default, and Flownet 2.0 flips the built-in default to loopback.
- **The body is not checked against `input:`**: the run gets what was sent.
- **One flow.** They run the flow of the program (`cli`, else `main`); the other flows of the
  file are reached as tools (`tool:`), as skills (`skill:`) or from the library
  (`engine.flow(name)`).
- **A `prompt:` step** in a run asks the terminal of the server, where nobody answers: a flow
  that asks belongs to the MCP server or the A2A agent, which ask their client.
- **Nobody stops a run**: a client that leaves does not stop the flow it started.

## Play it

A play list of `entry: program` plays the program as a shell or a client uses it: `run:` with
arguments and input, then what it printed and the code it ended with; or, with
`mode: http`, `webhook` or `websocket`, the program started as that server and asked
(`reference/play.md`, "The command line program").

## What it was checked with

The Flownet CLI 1.38.0 under the bun runtime: `frun program` in `fnet-reference` plays
`program/01` to `05` (the default mode with arguments, exit codes, the three forms of the
pipeline, `http` with a failing run and wrong methods and paths, `webhook` with a right, a
wrong and a missing signature, `websocket` with a run that fails). A node project was tried by
hand in `pipeline` (also `--pipeline-format text`) and `http` with `--cli-host 127.0.0.1`
(it listened on that address alone). Not checked: the node runtime (the older build), these
modes with `cli.extend: true`, and Windows.

## Related

- `reference/mcp.md`, `reference/a2a.md`
- `reference/play.md`
- `serve-a-node-over-http.md`
- `build-a-node-and-run-the-built-program.md`
- `program/01.yml` to `program/05.yml`
