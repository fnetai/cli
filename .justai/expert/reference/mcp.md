---
tags:
  - flownet
  - mcp
  - tool
  - agents
  - flow
  - node
  - cli-mode
  - reference

summary: |
  The reference for the MCP server of a Flownet project. The command line program of a node
  or a flow project is an MCP server when its MCP mode is on (`fnet cli --cli-mode mcp`). A
  project is one tool; in a flow project every flow that says `tool:` is a tool of its own,
  with a name, a title, a description, an input schema (written, or built from the params of
  the flow), an output schema (then the result is also structured content) and annotations.
  This document covers switching the mode on, the SDK and the protocol revisions (v2 under
  bun: 2025 and 2026-07-28 from one server, arguments checked), the one tool of a project, the
  tools of a flow project, what a call gives, a tool that asks (prompt: through elicitation),
  progress and cancel, the resources of a flow project (resource: on a flow, URI templates),
  the prompts of a flow project (prompt-template: on a flow), the transports and their guards, playing the server with `fnet play`, the BPMN
  of a tool, and the limits.

queries:
  # Questions
  - "How do I publish a Flownet flow as an MCP server?"
  - "Can an MCP server of a Flownet project have more than one tool?"
  - "How do I make each flow a tool of the MCP server?"
  - "What is tool: on a flow?"
  - "Can a flow be an MCP resource?"
  - "What is resource: on a flow?"
  - "How do I make an MCP resource template?"
  - "Can a flow be an MCP prompt?"
  - "What is prompt-template: on a flow?"
  - "What is cli.mcp.resources?"
  - "How do I complete the arguments of an MCP prompt?"
  - "Can a client subscribe to a resource of a Flownet flow?"
  - "What is changes: on a tool flow?"
  - "What is updates: on a resource?"
  - "What is complete on a prompt-template or a resource?"
  - "Can an agent read the flows or the BPMN of a project through MCP?"
  - "Where does the input schema of an MCP tool come from?"
  - "How do I write the input schema of a tool by hand?"
  - "How do I give an MCP tool an output schema and structured content?"
  - "How do I mark an MCP tool as read only?"
  - "How do I test the MCP server of a flow?"
  - "What does an MCP client get when it calls a flow?"
  - "How is a tool drawn in BPMN?"
  - "Which MCP SDK does a Flownet project use?"
  - "Does the MCP server of a flow speak the 2026-07-28 protocol?"
  - "Does the MCP server check the arguments of a call?"
  - "How do I protect the HTTP MCP server of a flow?"
  - "What happens to a running MCP tool call when the client closes standard input?"
  - "When does the MCP server close an idle session?"
  - "How long may one message to the MCP server be?"
  - "How do I run several instances of an MCP server behind a load balancer?"
  - "Do open questions survive a restart of my MCP server?"
  - "Can a JSON Schema ask an MCP client or an A2A agent?"
  - "Why does my tool fail with 'A prompt needs a terminal'?"
  - "What is globalThis[Symbol.for('fnet.asker')]?"

  # Noun/keyword phrases
  - "tool: on a flow"
  - "features.cli.mcp"
  - "cli.mcp.tool.name"
  - "fnet cli --cli-mode mcp"
  - "--mcp-transport http"
  - "inputSchema from params"
  - "outputSchema structuredContent"
  - "readOnlyHint idempotentHint destructiveHint openWorldHint"
  - "entry: mcp"
  - "message start event tool:"

  # Imperative/task forms
  - "Give an MCP server several tools"
  - "Turn the flows of a project into MCP tools"
  - "Name an MCP tool differently from its flow"
  - "Play an MCP server without a client"
  - "Give an assistant tools written as flows"

  # Symptoms
  - "Tool not found"
  - "are both the tool"
  - "must be a JSON schema of an object"
  - "and its output is an object"
  - "which is not read; a tool has name, title, description, input, output, annotations"
  - "Unknown CLI mode: mcp"
  - "Can a tool ask the user a question?"
  - "prompt step in an MCP tool"
  - "elicitation input_required"
  - "Cannot request input (elicitation/create): the client did not declare the required capability"
  - "PROMPT_CANCELLED in a tool"
  - "PROMPT_CHANGED"
  - "is a tool and asks inside parallel"
  - "cli.mcp.session_idle"
  - "Does session_idle remove a session while its call is still running?"
  - "Does an MCP tool of a flow report progress?"
  - "Can the client cancel a long tool call?"
  - "RUN_STOPPED"
  - "notifications/progress from a flow"
  - "Input validation error: Invalid arguments for tool"
  - "Output validation error: Invalid structured content for tool"
  - "Invalid Origin"
  - "@modelcontextprotocol/server"
  - "cli.mcp.sdk"
  - "2026-07-28"
  - "is a tool and has a form step"
  - "the project file names the one tool of the project"
  - "an MCP client fails on lines printed by print_steps"
  - "Request too large"
  - "MCP stdio message exceeded 16 MiB limit"
---

# The MCP server of a project

The command line program of a project can be an MCP server: an assistant, or any MCP client,
starts it and calls its tools. In a flow project each flow can be a tool, and the flows file
then reads as the list of what the server can do.

## Switching it on

```yaml
# fnet.yml (or fnode.yml)
features:
  cli:
    mcp:
      enabled: true
```

In a flow project a flow that says `tool:` switches it on by itself (below); `cli.mcp:
false` (or `enabled: false`) keeps it off.

A client starts the server with:

```bash
fnet cli --cli-mode mcp            # fnode cli --cli-mode mcp for a node
```

## The SDK and the protocol revisions

| Runtime | SDK | Answers | In the workspace |
| --- | --- | --- | --- |
| `bun` (the default) | v2 (`@modelcontextprotocol/server`) | 2025 clients (`initialize`) and 2026-07-28 clients (`server/discover`), from one server | `@modelcontextprotocol/server` |
| `bun` with `cli.mcp.sdk: 1` | v1 (`@modelcontextprotocol/sdk`) | 2025 clients | `@modelcontextprotocol/sdk`, `express` |
| `node` | v1, always (Node.js gets no new features; `sdk: 2` there warns) | 2025 clients | `@modelcontextprotocol/sdk`, `express` |

With the SDK v2 the server checks the arguments of every call against the input schema of
the tool before the flow (or the function of a node) runs, and the structured content
against the output schema before it leaves; a call that does not fit gets a result marked as
an error that says what is wrong (below), so the model can call again. The 2026-07-28 revision
has no `initialize` and no session: each request carries what it needs. Reference:
`mcp/05.yml`.

## One tool: the project

When no flow says `tool:` (and always in a node project), the server has one tool, the
project:

| | From |
| --- | --- |
| name | `features.cli.mcp.tool.name`, else the name of the project |
| title | `features.cli.mcp.tool.title`: a name for people (since 1.45.0) |
| description | `features.cli.mcp.tool.description`, else the description of the project |
| input schema | `input:` of the project file, the schema the command line program checks its flags against |
| output schema | `features.cli.mcp.tool.output`: the JSON schema of what it returns, an object; `true` takes the project's `output:` (since 1.45.0) |
| annotations | `features.cli.mcp.tool.annotations`: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` (since 1.45.0) |
| runs | `main` of a flow project (`cli` when there is one), the function of a node, or `cli/index.js` when the project has its own |

With an output schema a call gives the value twice, as structured content and as the JSON text,
and a run that returns something other than an object fails the call and says what it returned:
the same as a flow that says `tool:` with `output:` (mcp/04). Under both SDKs (v2 with bun, v1
with node). Up to 1.44.0 `cli.mcp.tool` took only `name` and `description` (fnetai/cli#186), so a
node's one tool could not say it only reads, or that it changes the system.

```yaml
# fnode.yml
features:
  cli:
    mcp:
      enabled: true
      tool:
        name: service
        title: Services of this machine
        annotations: { destructiveHint: true, openWorldHint: false }
```

A build stops when `annotations` is not a map, when `output` is not a schema of an object, or when
`output: true` finds no `output:` in the project file.

Reference: `mcp/01.yml` (the tool, its schema in `input:` and a call that fails), `mcp/17.yml`
(a title, hints and an output schema, played under the protocols of 2025 and 2026).

## A tool for each flow

```yaml
menu:
  tool: Lists what the counter sells, with the price of each.
  steps: [...]

quote:
  tool: Prices an order; a takeaway cup costs 0.25 more.
  params:
    - items
    - takeaway: false
    - tip: 0
  steps: [...]
```

A flow that says `tool:` is a tool of the server, named after the flow; what follows `tool:`
is what it does (`tool: true` says nothing more). A call runs the flow with the arguments of
the call as its params, from an entry of its own. When any flow says `tool:`, the server
lists those flows, in the order of the flows file, and not the project; `main` is a tool only
when it says so. A tool is a flow like any other: it calls the other flows of the file
(`quote` calls `menu`), and `main` stays what `fnet cli` runs. Reference: `mcp/02.yml`.

The flow the command line program runs (`cli`, else `main`) goes through `cli/index.js` when
the project has one, in a call of its tool as in a run of the program. A project file that
names the one tool of the project (`cli.mcp.tool`) while flows say `tool:` builds with a
warning: the server lists the flows, not that tool.

### The input schema from the params

| Param | Becomes |
| --- | --- |
| `- items` (no default) | `items: {}`, and `items` is in `required` |
| `- takeaway: false` | `takeaway: { type: boolean, default: false }` |
| `- tip: 0` | `tip: { type: number, default: 0 }` |
| `- note: hi` | `{ type: string, default: hi }` |
| `- tags: []`, `- point: { x: 0 }` | `{ type: array, ... }`, `{ type: object, ... }`, with the default |

A flow without params takes `{ type: object, properties: {} }`.

### All that a tool can say

```yaml
order:
  tool:
    name: place_order                 # the name of the flow when not given
    title: Place an order             # a name for people
    description: Takes an order for one drink and gives it a ticket.
    input:                            # the JSON schema of the arguments, as written
      type: object
      properties:
        drink: { type: string, enum: [latte, cappuccino, tea], description: The drink }
        size: { type: string, enum: [small, medium, large], default: medium }
      required: [drink]
    output:                           # the JSON schema of what the flow returns
      type: object
      properties:
        ticket: { type: string }
    annotations:                      # hints for the client, under the names MCP gives them
      readOnlyHint: false
      idempotentHint: false
  params:
    - drink
    - size: medium
  steps: [...]
```

- **`name`**: letters, digits, `_`, `-` and `.`, at most 128; another name builds with a
  warning, as some clients do not take it. Two tools of one name stop the build.
- **`input`** is listed as it is written: the place for what params cannot say, such as a
  description for each argument and the values it can take. The params of the flow still
  give the defaults when it runs. Reference: `mcp/03.yml`.
- **`output`** makes the result structured content too (below). Reference: `mcp/04.yml`.
- **`annotations`**: `readOnlyHint` (it changes nothing), `destructiveHint`,
  `idempotentHint` (twice does no more than once), `openWorldHint` (it reaches outside).
  They are hints; nothing checks them.
- `input` and `output` are schemas of an object (`type: object`), as MCP takes them; another
  shape stops the build. A key that is not one of these six is not read, and the build warns
  and names the one it meant (`descripton`: did you mean `description`?).

## What a call gives

| The flow | The client gets |
| --- | --- |
| returns a value | one text, the JSON of the value (`null` when the flow returns nothing) |
| returns a value, and its tool has `output` | the same text, and the value as structured content |
| returns something else than an object, and its tool has `output` | an error: ``Error: the flow of split returned "nobody to split for", and its output is an object`` |
| fails (`raise`, an error of a step) | an error: `Error: <message>`. What the error says of itself besides the message is in the `_meta` of the result (below) |
| is called with arguments that do not fit the input schema (SDK v2) | an error, and the flow does not run: `Input validation error: Invalid arguments for tool brew: data/shots must be <= 3` |
| returns structured content that does not fit `output` (SDK v2) | an error: `Output validation error: Invalid structured content for tool receipt: ...` |
| a tool the server does not have | the call is refused (a protocol error): `Tool <name> not found` with the SDK v2; `Tool not found: <name>` (`Tool not found` for the one tool of a project) with the SDK v1 |

A client that reads only text reads the same value either way.

**Which failure it was.** A client that has to act on a failure (try again, ask the person,
raise a version) should not read the wording of a message. So a failed call carries what its
error says of itself, when it says anything, in the `_meta` of the result:

```json
{
  "content": [{ "type": "text", "text": "Error: The counter has no matcha" }],
  "isError": true,
  "_meta": { "ai.flownet/error": { "name": "drink.unknown", "code": "NOT_ON_MENU", "status": 404 } }
}
```

| Key | Is |
| --- | --- |
| `name` | the name of the error, when it has one of its own (not the plain `Error`): the one a `raise` gave it (`raise: { name: ... }`), or the one a function threw it with (`SyntaxError`, `input.invalid`) |
| `code` | its `code`, a text or a number (`PROMPT_CANCELLED` when a question was declined and nothing caught it, `ENOENT`, or the one a `raise` gave it) |
| `status` | its `status`, a number |

A `retry` that gives up keeps what the last try's error said of itself. A plain `Error` says
nothing of itself: its result has no `_meta`. The text is the message
with `Error: ` before it, as before, for every error. The tool of a node (`fnode`) does the
same with what its function throws. Both SDKs. Since 1.38.0 (fnetai/cli#147). Reference:
`mcp/16.yml`, played with `frun mcp-16`.

## How are the arguments of a tool checked?

By Flownet's own check, written into the program at build time from the input schema, on Bun (SDK v2) and on Rust. It adds no Ajv and no `jsonschema` crate; Rust adds `regex` or `regress` only when a pattern or a format needs it. `output` and the answers of a person to a question are checked in the same way.

- The arguments are checked, not completed: a `default` in the JSON Schema is advertised to the client and is not filled in by the validator (so a `required` field with a schema `default` is still refused when omitted; for a flow tool, the flow's own `params:` defaults still apply when the flow runs).
- `features.runtime.validate_input: false` does not switch this off. An MCP server always checks its arguments.
- A tool's schema may name draft-06, draft-07, 2019-09 or 2020-12 in `$schema`. `tools/list` gives it to the client as it was written.
- A keyword that Flownet does not support stops the build and is named with its place (the list: `reference/bun.md`, "Which JSON Schema keywords does `input:` support?").
- When compiling a Bun MCP SDK v2 program with `fbin compile` (`fnode install` / `fnet install`), Flownet checks `<workspace>/src/cli/index.js` (`packages: 'external'`) and the compiled entry (packages bundled) in one child `bun` process (with an empty `--config` so project `bunfig.toml` preloads never run) and, if nothing outside Flownet's generated `src/cli/` imports `@modelcontextprotocol/server`, replaces `@modelcontextprotocol/server/_shims` with a stub whose `DefaultJsonSchemaValidator` throws, leaving the SDK's unused Ajv validator out of the binary. If Core, `cli.extend`, a re-export, or any package it uses also imports `@modelcontextprotocol/server`, Flownet prints a short `Note:` and compiles normally with `bun build --compile`. `@modelcontextprotocol/client` keeps its own `_shims` unchanged.

## Questions: a tool that asks

A `prompt:` step asks the terminal when the flow runs in one, and the client when the flow
runs as a tool (both the bun runtime with SDK v2 and the rust runtime with `rmcp`): the same flow asks a person at a terminal, or an assistant and the
person behind it.

```yaml
order:
  tool: Takes an order for a drink; asks for what it was not told.
  params:
    - drink: ""
  steps:
    - which:
        if::e::!v.drink:
          prompt:
            type: select
            name: drink
            message: Which drink?
            choices: [latte, cappuccino, tea]
          result: picked
    - sure:
        prompt: { type: confirm, name: ok, message: Shall I order it? }
        result: sure
    - place:
        return: { ordered: e::v.sure.ok, drink: e::v.drink || v.picked.drink }
```

- **How.** When the flow comes to a question, the tool answers that it needs input
  (`input_required`, with an elicitation form). The client asks (or answers itself) and calls
  again with the answer, and the flow runs again from the start with the answers it has, until
  it asks no more. A 2025 client gets the same questions as `elicitation/create` requests; it
  has to say it can answer them (the `elicitation` capability), else the call fails. The
  answers of the earlier rounds travel back and forth with the call (`requestState`), and each
  is checked against its question again when the flow comes to it.
- **The answer** is what `@fnet/prompt` gives in a terminal: `{ drink: "tea" }`, `{ ok: true }`.
- **Ask first.** The steps before a question run again for each answer: ask, then do what
  changes something.
- **Declined or closed**, a question fails its step as in a terminal: `PROMPT_CANCELLED`,
  `The question was cancelled.`; `try` / `except` catches it.

| `prompt` type | Asked as |
| --- | --- |
| `input`, `text` | a text |
| `numeral`, `number` | a number (`float: false`: a whole number; `min`, `max`) |
| `confirm`, `toggle` | yes or no |
| `select`, `autocomplete` | one of the choices |
| `multiselect` | some of the choices; the answer is a list |
| `list` | a text, split at commas into a list |
| `form` | a field for each of its fields; the answer is one object |
| a list of questions | one form, a field for each; the answer is one object |
| `password`, `invisible`, `basicauth` | not asked: the step fails, as MCP keeps secrets out of its forms |
| `sort`, `scale`, `survey`, `snippet`, `quiz` | not asked: the step fails (`PROMPT_NOT_ASKED`) |

In MCP mode on Bun, `prompt::` and `pause:` inside `shell:` refuse immediately with
`PROMPT_NOT_ASKED` without touching stdin when running over `stdio` (always, so they never
swallow client JSON-RPC frames) or over HTTP without a terminal (`!process.stdin.isTTY`). With
`cli.mcp.sdk: 1`, `prompt:` also refuses immediately with `PROMPT_NOT_ASKED` instead of reading
stdin frames. Over SDK v2 (`mcp`) and A2A (`a2a`), `prompt:` keeps asking the client via
`engine.ask` first. An `except:` block catches `error.code === "PROMPT_NOT_ASKED"`.

Over `stdio` transport on both Bun and Rust, the standard input seen by `shell:` steps and
child processes spawned by your own code is diverted to empty input (`/dev/null` on Unix, `null`
on Windows) so they cannot swallow subsequent client JSON-RPC frames. On Windows under Bun,
diversion wraps `Bun.spawn` and `Bun.spawnSync` (covering `node:child_process`); `Bun.$` and
references captured via `import { spawn } from "bun"` or `const { spawn } = Bun` before CLI mode
starts still see the parent stdin.

A question is asked as `@fnet/prompt` asks it in a terminal:
- **Names.** An unnamed question is `input`; in a list, `input_0`, `input_1` ...
- **`initial`** is the default of a field, and a field with one is not required. A number as the
  `initial` of a `select` is the index of its choice, as in a terminal.
- **`skip: true`** is not asked; its key holds its `initial`, or an empty text.
- **Functions.** `skip`, `initial` and `choices` written as functions (`e::function() { ... }`)
  see the answers given before them in the step (`this.enquirer.answers`). A list with such a
  question is asked one question at a time instead of as one form.
- **`validate`.** As in a terminal (`enquirer`), `validate` runs on the raw answer first, and
  only if it passes does `result` transform the value. (In older CLI builds `result` ran before
  `validate`; a `validate` that relied on `result` having already normalized the answer now sees
  the raw input, matching the terminal.) On both Bun and Rust, when a form has more than one
  question and `validate` returns `false`, the error names the field's title
  (`<title>: That answer is not valid.`); a single-question form says `That answer is not valid.`,
  and error text returned by `validate` stays as written. A Rust `prompt:` step refuses `result`
  (and `format`) hooks.
- **`required: false` without `initial`.** A `prompt:` step with `required: false` and no
  `initial` leaves the field optional on the wire for `input`, `text`, `list`, and `multiselect`
  on both Bun and Rust, and for `form` parts on Bun (yielding `""`, `[]`, and `""` when
  omitted). Rust refuses `form` and `autocomplete` at build time by name. Types whose empty
  Enter picks a real value (`numeral`, `number`, `confirm`, `toggle`, `select`, and on Bun
  `autocomplete`) stay required on the wire so a client never selects a value by leaving a field
  out.
- **`title` and `description`.** When a question provides `title`, it is used as the field's
  `title` (otherwise `message`, else `name`); `description` is forwarded when present (and
  joined with the hidden-default hint when `initial` holds a secret).
- **The same each time.** A tool runs its flow again with each answer, so its questions have
  to be the same each time: one that is not (its text changed) fails with `PROMPT_CHANGED`,
  and an answer that no longer fits (choices made from the time) with `PROMPT_INVALID`.
- **Secrets in questions (Bun and Rust).** Any declared secret read in the process is replaced
  by `[secret <name>]` in outbound `message`/`shown`, `requestedSchema` (`title`, `enum`, and
  `form` field titles/keys on Bun), `validate` error text, and `requestState` (`asking`,
  `answers[].message`); `PROMPT_CHANGED` compares redacted texts. When `initial` (or a `form`
  part's `initial`, or a `multiselect` `initial` item) holds a secret, `default` is omitted
  from `requestedSchema`, the field gets `description: "Leave empty to keep the default."`,
  and an omitted or empty reply falls back to the raw `initial`. Redacted choices are
  validated against the redacted schema sent and mapped back to raw values by position; two
  distinct choices that redact identically fail before asking with `PROMPT_NOT_ASKED` (naming
  the step and field only). Client-written `answers[].content` is not redacted. Local terminal
  `prompt:` remains unredacted.

Reference: `mcp/07.yml` (a question only for what was not given, multiselect, confirm,
decline), `mcp/08.yml` (several questions in one form, `validate`, unnamed questions).

### Several instances behind a load balancer, and restarts (`FNET_MCP_STATE_KEY`)

To run several instances of an MCP server behind a load balancer, or to let open questions
(`2026-07-28` `requestState`) survive a restart of your MCP server, set `FNET_MCP_STATE_KEY`
to the same secret (at least 32 UTF-8 bytes) across all instances and restarts of the **same**
runtime.

Both Bun SDK v2 and Rust HMAC-SHA256-sign `requestState` with no fixed TTL (so long
`receive: { ask }` `until:` deadlines stay valid), binding
`method\0target\0sha256(canonical(args))` as associated data (`tools/call`, `prompts/get`, or
`resources/read`, target tool/prompt name or normalized URI, and canonicalized arguments).
Corrupt, empty, unsigned, tampered (including `askingUntil` / `until`), wrong-key,
wrong-method, wrong-target, or argument-mismatched tokens return JSON-RPC `-32602` without
echoing the token. By default each process generates a 32-byte OS CSPRNG key once at MCP
startup. Setting `FNET_MCP_STATE_KEY` (at least 32 UTF-8 bytes) shares the signing key across
restarts or multiple instances of the **same** runtime; if set and shorter than 32 UTF-8
bytes, MCP startup fails fast with exit code 1 naming `FNET_MCP_STATE_KEY` and `32 bytes`
without echoing the value. `FNET_MCP_STATE_KEY` is registered in the process redaction list
unconditionally (even when the project declares no `secrets:`) and is removed from the MCP
server's process environment when read at startup (MCP mode only — `frun` and non-MCP modes
pass it through so `FNET_MCP_STATE_KEY=... frun serve` works). All Flownet steps (`shell:`,
`call: bin:`, `pipeline:`), `node:child_process`, `$`, and Rust `std::process::Command`
therefore do not inherit it; on Bun, `Bun.spawn` called without an explicit `env` and
`new Worker(...)` still see the original environment snapshot. Bun (`fn1.`) and Rust (`rs1.`)
use distinct wire formats and reject each other's tokens cleanly with `-32602`. Answers sent
without any `requestState` are accepted by Bun (preserving existing behavior), whereas Rust
re-asks.

- **Key rotation consequence (no TTL):** Because `requestState` carries no fixed expiry,
  rotating `FNET_MCP_STATE_KEY` immediately invalidates any in-flight `requestState` signed
  with the previous key (clients receive `-32602` and re-send the request without
  `requestState`).
- **Future HTTP authentication rule:** When HTTP caller authentication / identity is added
  later, the caller identity MUST be bound into `requestState` associated data alongside
  `method`, `target`, and `sha256(canonical(args))` so one caller cannot replay another
  caller's `requestState`.

A skill of the A2A agent of the project asks the same questions of the agent that sent the
task (`input-required`), with the same forms and answers: `reference/a2a.md`.

## A node that asks the client (object-from-schema, prompt)

**Bun only.** On Bun (MCP SDK v2), tools, resources, and prompt-templates run inside an
`AsyncLocalStorage` at `globalThis[Symbol.for('fnet.asker')]` whose store is
`{ version: 1, ask(questions, options) }`. Any node that calls `@fnet/prompt` — including
`@fnet/object-from-schema` — routes its questions to the MCP client through that door without
importing `node:async_hooks`. Rust tools do not expose `globalThis[Symbol.for('fnet.asker')]`, and
a Rust `prompt:` step refuses `result`.

**What it needs:** `@fnet/object-from-schema` `0.2.2` or newer, `@fnet/prompt` `0.2.21` or newer,
and a project built by a Flownet CLI newer than `1.77.1`. An older package still kept inside an
existing `.workspace` does not read the door: it looks for a terminal and fails with
`PROMPT_INPUT_ENDED` (`The input ended before the question ... was answered. A prompt needs a
terminal.`).

`options` supports:

- `signal`: aborts with `RUN_STOPPED` when already aborted.
- `omit: true`: allows every question with `required: false` and no `initial` to be omitted
  regardless of type; an omitted key is absent from the returned object (neither `validate` nor
  `result` runs). `@fnet/prompt` never sets `omit`; `@fnet/object-from-schema` sets it so
  omitted optional fields stay absent from the built object (not `false`, `0`, the first choice,
  or `[]`).
- `about`: text prepended above the first form's `message` (and included in `PROMPT_CHANGED`
  comparison) to carry waiting notes and object context such as `db: Database`.

When a form has more than one question and a `validate` function returns `false`, the error names
the field's title (`<title>: That answer is not valid.`); a text returned by `validate` and a
single-question form stay as written.

Reference: `fnet-reference/fnet/mcp/19.yml` (a tool calling `npm:@fnet/object-from-schema` with
nested objects, a list, a choice, and `if`/`then`).

## Progress and cancel

With the SDK v2 (the bun runtime); a server built with the SDK v1 sends no progress and runs
a cancelled call to its end.

- **Progress.** A client that asks for progress (a progress token on the call) hears each step
  the flow starts, as `notifications/progress`: the path of the step is its message
  (`/brew/grind`, `/brew/brew`, `/brew/serve`), and the count goes up by one. A tool that asks
  runs its flow again with each answer: the steps before the question are heard again, and the
  count goes on from where it was. The notifications go out in order, and all of them before
  the result (up to 1.31.0 the last one could come after it, and a client drops the progress
  of a call that has ended). A step inside a branch of `if::` or `switch` has the branch in
  its path: `/grade/band/elseif-1`, `/grade/kind/case-2` (`reference/flows.md`, "Seeing the
  path"). Nothing is written in the flow for it.
- **Cancel.** A client that cancels the call stops the flow: no step starts after it, not even
  the steps of an `except` or of a `retry` (a stopped run is not tried again). An `http:`
  request in flight, a `sleep:`, a `wait:` and a `parallel:` that still runs end at once, on Bun
  and on Rust, and the branches of an `unordered: true` group start no further step. A function
  step of the project that runs ends as it would (on Rust an `async` one stops at its next
  `.await`), whereas steps that start external programs (`pipeline:`,
  `call: bin:`, `shell:`) stop their process trees (`SIGTERM`, the step's grace period, then
  `SIGKILL`), and the one after it does not start. The same abort runs when a tool pauses at a
  question. A background program left behind by an earlier finished step belongs to the program
  root (each step hands surviving background programs to the program root on normal exit), so
  cancelling a later step leaves it alive until the program ends. Limit: inside `shell:`, a
  `filemap:` operation cannot be aborted mid-way — the step stops waiting and rejects with
  `CANCELLED` while `filemap:` may continue afterwards. The client gets no answer to a cancelled
  call, as MCP says. An engine used as a library takes a `signal` too (`new Engine({ signal })`):
  its `run()` then ends with an error whose code is `RUN_STOPPED`.

Reference: `mcp/09.yml` (each step as progress, and a cancel in the middle of a long step;
that no step starts after the cancel is seen by the 2025 stdio client of `fnet play`, which
hears the progress of a call also after it is cancelled), and `if/08.yml` (the paths of the
branches as progress). `fnet play` reads the progress from the messages the server sends:
the SDK's own client runs `onprogress` after the result can arrive and then forgets the call,
so it can miss the last steps of a short tool.

A skill of the A2A agent of the project shows the same steps as the status of its task
(`working`, the step as its message): `reference/a2a.md`.

## Resources: a flow to read

A flow that says `resource:` is a resource of the MCP server: something a client reads, by
its URI, to have it in front of the model (fnetai/cli#119). Reading it runs the flow, and what
the flow returns is the content.

```yaml
about:
  resource: cafe://about                # the short form: the URI
  steps:
    - write:
        return: "# The café counter\n\nOpen every day from eight."

order:
  resource:
    uri: cafe://orders/{id}             # a URI template: {id} is a param of the flow
    title: An order
    description: The state of an order, by its number.
    mimeType: application/json
  params:
    - id: ""
  steps:
    - find:
        return: { id: e::v.id, state: ready }
```

| Key | Is |
| --- | --- |
| `uri` | the address of the resource, with a scheme (`cafe://menu`, `file:///report.md`). Variables in braces (`{id}`, `{+path}`, `{?q}`, RFC 6570) make it a template. A URI without variables is listed in the form a URL has (`https://Example.com` becomes `https://example.com/`, and the build says so) |
| `name` | its name in the list (the name of the flow when not given) |
| `title`, `description` | for the client and the person behind it |
| `mimeType` | what the content is, when it is not what the value says (below) |
| `annotations` | as MCP names them: `audience: [user]`, `priority: 0.8` |
| `complete` | what completes each variable of a template: a list, or a flow ("Completion" below) |
| `list` | the flow that gives the resources a template holds, so that `resources/list` shows them (below) |
| `updates` | when it changes for those who subscribe: `every` (seconds), `watch` (a file or folder) ("Subscriptions" below) |

- **Listed.** `resources/list` gives the resources whose URI has no variable;
  `resources/templates/list` gives the templates. A client reads `cafe://orders/42`, and the
  flow of `cafe://orders/{id}` runs with the param `id: "42"`. A variable is a text, decoded
  (`a%20b` gives `a b`), and an exploded one (`{ids*}`) a list. Up to 1.33.0 it was given as
  it stood in the URI (`a%20b`). A
  variable reaches the flow only as a param of it: the build warns about one the flow does not
  declare. The variables of a query (`{?q,lang}`) are all needed, in the order of the
  template: `?q=x&lang=en` matches, `?q=x` and `?lang=en&q=x` do not.
- **The content.** A text is the content as it is (`text/plain` unless `mimeType` says
  otherwise); bytes (a `Uint8Array` or `Buffer`) are a blob (`application/octet-stream`);
  any other value is its JSON (`application/json`).
- **What a template holds.** `list: <flow>` names a flow that gives the resources of the
  template, as a list (or `{ resources: [...] }`): each item is a text (the value of its one
  variable), or a map of all its variables with a `name`, `title`, `description` or `mimeType`.
  `resources/list` then shows each, the template with its variables put in and encoded as a URI
  needs (`cafe://orders/42`, `cafe://notes/a%20b`; a read decodes them back), named
  `<name> <values>` unless the item names it; a title or description it does not give is the
  template's. An item that does not give every variable is left out. The flow does not ask,
  runs without `cli/index.js` (as a completing flow), stops when the client cancels, and runs
  on every `resources/list`; one that fails lists nothing for its template, says why on
  standard error, and leaves the rest of the list as it is.
- **Not found.** A URI that matches no resource is answered with `Resource not found`.
- **It can ask.** On both the bun runtime (SDK v2) and the rust runtime (`rmcp`), a `prompt:`
  step in a resource asks the client, as in a tool (above): the read answers that it needs input
  (`2026-07-28`), and the client reads again with the answer; a 2025 client gets
  `elicitation/create`.
- **A tool too.** One flow can be a tool and a resource (`menu` in `mcp/10.yml`); it gets one
  entry for both.
- **Switching it on.** A resource switches the MCP mode on, as a tool does. A project without
  `tool:` on a flow keeps its one tool, the project, beside its resources.
- **Runtimes.** Resources are served by both the bun runtime (SDK v2) and the rust runtime
  (`rmcp`); on the legacy SDK v1 build, the build warns that it lists none.

Reference: `mcp/10.yml` (two resources, a template and what it holds, one that asks, one that is also a tool),
played with `frun mcp-10`.

## Completion: values for what is typed

While a person (or a model) fills in an argument of a prompt or a variable of a resource
template, a client can ask the server for values (`completion/complete`). `complete:` says
where they come from (fnetai/cli#121):

```yaml
review:
  prompt-template:
    arguments:
      code: The code to review                    # a text: what it is
      language:
        description: The language of the code
        complete: [javascript, typescript, rust] # a list

order-status:
  resource:
    uri: cafe://orders/{id}
    complete:
      id: order-ids                              # a flow

order-ids:
  params:
    - value: ""
  steps:
    - list:
        return: "e::['41', '42', '43'].filter((one) => one.startsWith(v.value))"
```

- **A list** gives the values that start with what was typed, case ignored.
- **A text** names a flow of the flows file. It runs with `value` (what was typed) and
  `arguments` (the other arguments or variables given already), and returns a list, or
  `{ values, total, hasMore }`. It can look anywhere: a file, a database, a node.
- **What a flow returns.** A list (texts, numbers and booleans; other values are left out), a
  single text (one value), or `{ values, total, hasMore }`.
- **At most 100** values go out, with `total` and `hasMore`. An argument or variable with no
  `complete:` gets none; a prompt or resource the server does not have is refused (-32602).
- **A completing flow does not ask.** It has nobody to answer: a `prompt:` step in it fails, and
  the client gets an error (the build warns). It stops when the client cancels.
- **One handler.** The server answers `completion/complete` itself and declares
  `completions` (the SDK reads completion from zod schemas only, and the schemas of the prompts
  are JSON schemas).
- **Checks.** A `complete:` for a name that is not an argument or variable is warned about; a
  flow name that is not a flow stops the build.
- **Runtimes:** both the bun runtime (SDK v2) and the rust runtime (`rmcp`).

Reference: `mcp/13.yml`, played with `frun mcp-13`.

## Subscriptions: telling of changes

A client can subscribe to a resource (2025: `resources/subscribe`; 2026-07-28: a
`subscriptions/listen` stream with `resourceSubscriptions`) to hear when it changes, and read it
again. A resource of a flow is worked out when it is read, so the server has to be told *when*
it changes. The first way is the tool that changes it (fnetai/cli#121):

```yaml
place-order:
  tool: Places an order.
  changes: ["cafe://orders/{id}", cafe://menu]     # quote a URI with braces in a list
  params:
    - id: ""
  steps: [...]
```

- **After a call that succeeds** (not one that fails, not one that asks), the server tells the
  clients that subscribed to each URI (`notifications/resources/updated`). It sends that before
  the answer of the call; over stdio it also arrives first, over HTTP it goes on another stream
  (a 2025 session's own stream, which the client must have open; a 2026 listen stream), so it
  may arrive after. A telling that fails (a value a URI cannot hold) is said on standard error,
  and the call still succeeds: what it did is done.
- **A template** is filled from the arguments of the call (`{id}` from `id`); one it cannot fill
  is left out. A template that has a `list:` also makes the server say the list of resources
  changed (`notifications/resources/list_changed`).
- **Each client hears only the resources it subscribed to.** Over stdio and HTTP, in both
  revisions: a 2025 session keeps its URIs, and a 2026 listen stream is filtered by the SDK.
  `list_changed` goes to every 2025 connection (there is no subscription for it), and to the
  2026 streams that asked for it. A 2025 HTTP session that subscribes is not closed as idle
  (`cli.mcp.session_idle`) while it holds subscriptions.
- **Declared only when used.** The server says it takes subscriptions (`resources.subscribe`)
  only when a tool says `changes:` or a resource says `updates:`.
- **Checks.** `changes:` on a flow that is not a tool is warned about, and so is a URI no flow
  serves as a resource, a template variable the tool has no input for, or braces that do not
  close (that item is not read).
- **BPMN.** The ends of the tool flow (at its own level, and a `return` at any depth) are message
  end events: `changed: <uri> <uri>`, the URIs apart by a space.
- **Tools only.** The A2A agent (a skill, also one that is a tool) tells of no changes.
- **What it needs:** the SDK v2 (the bun runtime); the build warns that a server built with the
  SDK v1 takes no subscriptions.

Reference: `mcp/14.yml`, played with `frun mcp-14`.

A resource can also tell of its own changes, with `updates:`:

```yaml
clock:
  resource:
    uri: clock://now
    updates:
      every: 1                       # seconds: read again at that pace
notes:
  resource:
    uri: notes://today
    updates:
      watch: ../../notes/today.md    # a file (or a folder) it is made of
```

- **`every: <seconds>`** (from 0.1 to 2147483). The server reads again the resources it can name, at that pace: a URI
  without variables, the items of a template's `list:`, and the URIs a 2025 client subscribed
  to (a 2026 listen stream is not seen by the server, so a template without `list:` is read
  again only for those). When what one gives differs from the read before, its subscribers are
  told; a `list:` whose items differ is told as a changed list (a list flow that fails tells
  nothing). It runs while the server runs, from its start, also when nobody listens (the server
  cannot see a 2026 listen stream), so keep a flow that costs at a slow pace. A read that takes
  longer than ten seconds (or than `every`) is stopped. It reads without `cli/index.js`.
- **`watch: <file or folder>`** (a resource whose URI has no variable). A change of the file, or
  of a file in the folder, is a change of the resource. A file is watched from its folder, so a
  save that replaces it (as many editors do) is seen too. The path is read from where the program
  runs: in `.workspace/<name>/`, the project root is `../../`. A leading `../` prints a warning. A file or folder that is not there yet is waited
  for in the nearest folder that is (not the root of the disk); a folder watched so holds many
  folders, so keep it near. On macOS a change may be told seconds late while many files are
  written elsewhere on the disk; add `every:` alongside `watch:` when you need a bound.
- **A resource read again does not ask**; one that fails is said on standard error and keeps its
  last content.
- **BPMN.** The `resource:` start event says it: `resource: clock://now (updates: every 1 s)`.

Reference: `mcp/15.yml`, played with `frun mcp-15`.

## The resources of the project itself

The MCP server of a project can also describe the project: what it is, what it takes and, in a
flow project, its flows and their diagram. An agent that meets the server then sees more than its tools
(fnetai/cli#121). One line in the project file turns it on:

```yaml
features:
  cli:
    mcp:
      resources: true            # or some of them: [readme, flows]
```

| Name | URI | Content |
| --- | --- | --- |
| `readme` | `flownet://<project>/readme` | the readme the build puts together (`readme.md`, `fnet/how-to.md`, the schemas), `text/markdown` |
| `input` | `flownet://<project>/input` | the input schema of the project, the one the program checks its arguments against, `application/schema+json` |
| `flows` | `flownet://<project>/flows` | (a flow project) the flows that are built, as they are written (an `if::` stays an `if::`; a flow with `enabled: false` is left out, and so is every key that starts with `$`, such as `$play`), with the flows a step calls from `src/`, `application/yaml` |
| `bpmn` | `flownet://<project>/bpmn` | (a flow project) the BPMN diagram of the flows, as `fnet build --bpmn` draws it, `application/xml` |

- **`<project>`** is the name of the project as a host name can be: in lower case, and with
  any other character than a letter, a digit, `.` or `-` made `-` (`Café Probe_v2` is
  `caf-probe-v2`).
- **Written into the program.** The content is put into the program when it is built, so the
  program reads no file to serve it, and a published package needs nothing more.
- **Off unless it is asked for.** The flows and the diagram show how the project works, so the
  server lists none of these until the project file says so.
- **No readme, no `readme`.** A project without `readme.md` builds without that resource, and
  the build says so.
- **Its URIs are its own.** A `resource:` of a flow at one of the URIs the project serves
  (or with its name, `project-readme` and so on) stops the build.
- **A node project** has `readme` and `input` (it has no flows): `resources: true` gives those
  two, and `flows` or `bpmn` in its list is warned about.
- **What it needs.** It switches the MCP mode on, and needs the SDK v2 (the bun runtime).

Reference: `mcp/12.yml`, played with `frun mcp-12`.

## Prompts: a flow that writes a request

A flow that says `prompt-template:` is a prompt of the MCP server: a ready-made request that a
person picks in the client, often as a slash command (fnetai/cli#119). Getting it runs the flow,
and what the flow returns is the messages that start the conversation.

```yaml
review:
  prompt-template:
    title: Code review
    description: Reviews a piece of code in a language.
    arguments:
      code: The code to review
  params:
    - code                     # no default: a required argument
    - language: javascript
  steps:
    - write:
        return: e::`Review this ${v.language} code:\n\n${v.code}`
```

| Key | Is |
| --- | --- |
| `name` | its name in the list (the name of the flow when not given) |
| `title`, `description` | for the client and the person who picks it; a text after `prompt-template:` is the description |
| `arguments` | what each argument is: a map of a param to its description, or to `{ description, complete }` ("Completion" above) |

- **The key is not `prompt:`.** `prompt:` is the step that asks a question; a prompt of MCP is
  the template of a request, and the key says so. On both the bun runtime (SDK v2) and the rust
  runtime (`rmcp`), a `prompt:` step inside a prompt-template asks the client, as in a tool
  (above).
- **Arguments.** The params of the flow are the arguments of the prompt, as texts (MCP gives a
  prompt texts): a param without a default is required, and one with a default is not and has
  it when it is not given. A text given for a param whose default is a number, a boolean, a
  list or an object is read as that kind (`"5"` is 5, `"false"` is false, `"[1,2]"` a list);
  one that is not stays the text. A get that leaves a required argument out is refused with
  `Invalid arguments for prompt`.
- **Messages.** A text is one message of the user. A list is the messages, each a text (of the
  user), `{ role, text }`, or `{ role, content }` with a content block of MCP (`text`, `image`,
  `audio`, `resource`, `resource_link`; other content is its JSON, as a text). An object with
  `messages` gives those messages, read the same way, and keeps its `description`. Any other
  value is its JSON, from the user. `role` is `user` or `assistant`; any other role is `user`.
- **One flow, several roles.** A flow can be a tool, a resource and a prompt-template; it gets
  one entry for all.
- **Switching it on.** A prompt-template switches the MCP mode on, as a tool does; a project
  without `tool:` on a flow keeps its one tool, the project.
- **Runtimes.** Prompts are served by both the bun runtime (SDK v2) and the rust runtime
  (`rmcp`); on the legacy SDK v1 build, the build warns that it lists none.

Reference: `mcp/11.yml` (a prompt with arguments, one that gives a conversation, one that
asks), played with `frun mcp-11`.

## Transports

- **stdio** (when nothing is said): one JSON-RPC message per line on standard input and output.
  Standard output carries only those messages: what the program would print there
  (`print_steps`, a `console.log` of a step) goes to standard error.
- **http**: `fnet cli --cli-mode mcp --mcp-transport http --cli-port 3000 [--cli-host
  127.0.0.1]` serves the streamable HTTP transport at `/mcp` (`features.cli.mcp.path` names
  another path), on every address (`0.0.0.0`) unless `--cli-host` says one. `cli.port` and
  `cli.host` in the project file are the program's own defaults, also read from `<BIN>_PORT`
  and `<BIN>_HOST`; a flag wins (since 1.47.0, `reference/program.md`).
  - With the SDK v2 it is `Bun.serve` with the handlers of the SDK, no web framework. A
    2026-07-28 request is served by a server of its own (that revision has no session). A 2025
    client is served in a session it opens with `initialize`, as the SDK v1 served it: an
    `Mcp-Session-Id`, its own stream with `GET`, `DELETE` to end it, and `404` for a session
    the server does not know. In a session the server can send it requests, such as the
    questions of a tool. A stream stays open however long it is quiet (a long tool call
    with its progress). A session is closed when it is idle for 30 minutes
    (`cli.mcp.session_idle`, in seconds; see below). With the SDK v1 it is express,
    a server for each session.
  - **Who may reach it** (SDK v2): on a loopback address (`127.0.0.1`, `localhost`, `::1`)
    only local hosts and pages; a request with another `Host` or `Origin` header gets `403`,
    against DNS rebinding. The project file names them for any address:

    ```yaml
    features:
      cli:
        mcp:
          hosts: [tools.example.com]
          origins: [https://app.example.com]
    ```

    On a loopback address the named ones are served besides the local ones: name the host a
    reverse proxy in front of the server keeps (a proxy that sends `Host: api.example.com`
    to `--cli-host 127.0.0.1` is refused until it is named). On every address with none
    named, every host is served, as before.
  - A schema of a tool that the SDK v2 cannot compile (a dialect it does not take, such as
    `$schema: draft-04`, a `$ref` that leads nowhere, or the tuple form of `items`) stops the
    build with the name of its tool; the server would refuse every request.
  - `cli.mcp.http: true` adds `POST /<path>/input` (a JSON body in, the result as JSON out)
    and `cli.mcp.ws: true` `/<path>/ws` (a JSON message in, the result out), both running the
    project as the command line program does, behind the same guards. Reference: `mcp/06.yml`.

## Does `session_idle` remove a session while its call is still running?

No. On the HTTP transport (SDK v2), a 2025 session is closed only after it has been idle for
`cli.mcp.session_idle` seconds (default `1800`, 30 minutes). It is not idle while a call runs,
while a stream (`GET` or streaming `POST`) is open, or while the session holds resource
subscriptions; the idle timer starts only after the last of them ends.

## The end of the input, and long messages

These hold for a stdio server, on Bun (SDK v2) and on Rust.

- **The client closes standard input while a call runs.** The server takes no new messages, lets the calls that run end, and sends their answers. It waits 5 seconds at most. Then it ends the programs the flow has started and exits with 0. Without a running call it exits at once.
- **The client closes standard output**, or is gone when an answer is written. On Bun and on Rust this is the same end: no new messages, the calls that run get 5 seconds, their answers are lost, exit 0. Up to 1.76.0 a Bun call that ran had no limit in this case, and a Rust server stayed until standard input was closed.
- **What it does not wait for:** a question to the user (it fails at once, nobody can answer it any more), a call the client has cancelled, an open `subscriptions/listen`, and the next run of a `schedule:` step.
- **A long message.** One line may have 16 MiB. A longer one is not kept in memory: the server says so once on standard error, answers it with the error `-32600`, `Request too large`, when the line has an `id`, and goes on with the next line.

Before the CLI version of this change, a Bun server lost the answers of the calls that ran, could stay open for as long as such a call did, and ended without a word on a line over 10 MiB. A server with the SDK v1 (`cli.mcp.sdk: 1`) answers the calls that run and then ends, without the limit of 5 seconds; a line over 10 MiB still ends it without a word.

## Playing the server

`fnet play` plays a list with `entry: mcp` as a client would: it starts the program with
`--cli-mode mcp` and talks to it, without a page or a DOM.

```yaml
$play:
  entry: mcp
  steps:
    - tools: [menu, quote]
    - input: { type: object, properties: {} }
      of: menu
    - call: quote
      with: { items: [tea, cookie], tip: 1 }
    - returns: { items: [tea, cookie], takeaway: false, total: 5.5 }
```

Without `protocol:` a list of a server built with the SDK v2 is played twice, as a 2025
client and as a 2026-07-28 client, each with a server of its own; `transport: http` (with
`port:`) plays it over HTTP, and `refuses:` checks the guards. `reference/play.md` lists every
step. A list reads resources with `resources:`, `templates:`, `read:` and then `returns:`,
`mimeType:` or `missing: true`, and gets prompts with `prompts:`, `arguments:` (with `of:`),
`get:` (with `with:` and `answers:`) and `messages:`, and asks for completions with
`complete:` and `values:`, and subscribes with `subscribe:`, then `updated:` and
`listChanged:`. Each flow of the `mcp` category of `fnet-reference` is played
so: `frun mcp`.

## BPMN

A flow that is a tool starts when a client calls it, so its start event is a message start
event named `tool: <name>`, and the diagram has one message element for each tool
(`message_<name>`). A tool flow that a step of another flow calls is started both ways, so it
has a plain start event too, the one a call activity needs (`menu` in `mcp/02.yml`).
`fnet build --bpmn` draws it; a flow that is not a tool keeps its plain start event. A flow
that is a resource starts when a client reads it: a message start event named
`resource: <uri>` (message `resource:<uri>`), and a flow that is a prompt when a client gets
it: `prompt-template: <name>`. A flow that is more than one has a start for each.

Subscriptions are drawn too. A tool that says `changes:` ends in message end events named
`changed: <uri> <uri>`: it tells of those resources when it ends. A resource that says
`updates:` carries it in the name of its start event:
`resource: clock://now (updates: every 1 s)`, `resource: notes://today (updates: watch
../../notes/today.md)`.

## Limits

- **No page.** A tool runs in the program, so a form step in a tool flow has nowhere to show:
  the build warns (`flow 'main' is a tool and has a form step`), and a call fails when it
  reaches the form. A flow that asks a person is not a tool yet.
- **A flow in a file of its own** (`src/<name>.yml`) is read when a step calls it; one that
  says `tool:` and is called by none is not a tool.
- **A run for each call.** Each call runs the flow anew; variables do not last from one call
  to the next.
- **Tools, resources and prompts, no more.** A resource is what its flow returns when it is
  read, a prompt what its flow returns when it is got. A subscriber hears of a change through
  the `changes:` of a tool or the `updates:` of the resource.
- **Questions run the flow again.** The steps before a question run again for each answer
  (below). The run that asked is stopped, so the branches of a `parallel` beside a question
  start no new step; the ones already running end as they would, and run again with the next
  answer. The build warns about a question inside `parallel`.
- **What a cancel cannot end.** A function of the project that is running, a `fetch` in it
  included, ends as it would on Bun unless it listens to the signal. The steps of Flownet itself
  (`http:`, `sleep:`, `wait:`, `shell:`, `parallel:`) end: "Progress and cancel" above.
- **A node is one tool.** `tool:` is a key of a flow.

## Before

Up to 1.29.0 the server had only the one tool of the project, whatever the flows file said;
`tool:` on a flow was not read, and `fnet play` played only a page or a library. And the
stdio server printed `print_steps` and the `console.log` of steps on standard output, among
its messages, where a client cannot read them.

Up to 1.29.0 every MCP server was built with the SDK v1 and express, answered 2025 clients
only and passed the arguments of a call as they came. A project under the bun runtime that
wants that server keeps it with `cli.mcp.sdk: 1`. What changes for the others:
- a call whose arguments do not fit the schema (`input:` of the project, or of the tool) is
  answered with `Input validation error` instead of running;
- a server on a loopback address refuses other hosts and pages;
- an unknown tool is refused with `Tool <name> not found`;
- `cli.mcp.ws: true` works (it needed `express-ws`, which the build did not add);
- a `prompt:` step of a tool asks the client; it read the standard input before, which is the
  MCP channel of a stdio server.

A project whose flows do not say `tool:` builds the same tools as before.

## Related

- `limit-request-body-size.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
- `let-an-mcp-tool-ask-the-user.md`
- `reference/a2a.md`
- `expose-a-node-as-an-mcp-tool.md`
- `reference/play.md`
- `reference/flows.md`
- `what-one-function-becomes-after-a-build.md`
