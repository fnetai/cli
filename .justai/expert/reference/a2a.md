---
tags:
  - flownet
  - a2a
  - agent
  - skill
  - flow
  - reference

summary: |
  The reference for the A2A agent of a Flownet project (Agent2Agent, v1.0). Every flow that
  says `skill:` is a skill of the agent; the command line program serves the agent card and
  the JSON-RPC endpoint (`fnet cli --cli-mode a2a`), on `Bun.serve` with `@a2a-js/sdk` on Bun
  and a native `hyper` / `tokio` server on Rust. A
  message is the params of the flow, what the flow returns is the artifact of the task, a
  `prompt:` step asks the agent that sent the task (input-required), each step the flow
  starts is the status of its task (working, at that step), and a flow that says `agent:`
  takes the messages that name no skill (the front desk). This document covers switching it
  on, the skill of a flow, the agent card, which skill a message goes to, what a message
  becomes and what a task gives, the front desk, the questions of a skill, the steps of a skill, the server and
  its guards, playing the agent with `fnet play`, a flow that is a tool and a skill, the BPMN
  of a skill, and the limits.

queries:
  # Questions
  - "How do I publish a Flownet flow as an A2A agent?"
  - "What is skill: on a flow?"
  - "How does another agent call a Flownet flow?"
  - "Where is the agent card of a Flownet project?"
  - "What does an A2A message become in a flow?"
  - "What does the agent give back when the flow returns?"
  - "How does a Flownet agent know which skill a message is for?"
  - "Can a flow be an MCP tool and an A2A skill at once?"
  - "What is the difference between MCP and A2A in Flownet?"
  - "How do I test the A2A agent of a flow?"
  - "Can an A2A skill ask the agent that sent the task a question?"
  - "How does another agent answer the question of a skill?"
  - "What is input-required in a Flownet agent?"
  - "Can another agent follow the steps of my skill as it works?"
  - "How does a Flownet agent report progress over A2A?"
  - "Are the steps of a flow in the history of an A2A task?"
  - "How does a Flownet agent route a message that names no skill?"
  - "What is agent: on a flow?"

  # Noun/keyword phrases
  - "skill: on a flow"
  - "fnet cli --cli-mode a2a"
  - "/.well-known/agent-card.json"
  - "SendMessage"
  - "entry: a2a"
  - "metadata.skill"
  - "@a2a-js/sdk"
  - "TASK_STATE_COMPLETED TASK_STATE_FAILED TASK_STATE_REJECTED"
  - "TASK_STATE_INPUT_REQUIRED"
  - "application/schema+json"
  - "metadata.step"
  - "agent: on a flow"
  - "front desk of an agent"
  - "TASK_STATE_WORKING"

  # Imperative/task forms
  - "Make a flow a skill of an agent"
  - "Serve a project as an A2A agent"
  - "Route a message to a skill"
  - "Play an A2A agent"

  # Symptoms
  - "The agent has several skills; say which one in the metadata of the message"
  - "The agent has no skill"
  - "Unknown CLI mode: a2a"
  - "VersionNotSupportedError"
  - "How do I cancel a task of a Flownet agent?"
  - "How does a Flownet agent receive files?"
  - "That answer does not fit the question"
  - "is working: its flow takes a message only when it asks for one"
---

# The A2A agent of a project

MCP connects an assistant to its tools; A2A (Agent2Agent) connects agents to each other. A
Flownet project can be both: its flows that say `tool:` are the tools of its MCP server
(`reference/mcp.md`), its flows that say `skill:` are the skills of its A2A agent.

## Switching it on

A flow that says `skill:` (or `agent:`, the front desk) switches the A2A mode of the command
line program on; `cli.a2a: false` keeps it off. It works on both the Bun runtime (adds
`@a2a-js/sdk` to the workspace) and the Rust runtime (native `hyper` / `tokio` / `socket2`
server, no external A2A SDK; see `reference/rust.md`). A node project has no skills: on Bun
`cli.a2a: true` does nothing and warns, and on Rust it stops the build.

```bash
fnet cli --cli-mode a2a --cli-port 8791 [--cli-host 127.0.0.1]
```

Without `--cli-port` / `--cli-host`, `cli.port` and `cli.host` of the project file are the
defaults, also read from `<BIN>_PORT` and `<BIN>_HOST` (since 1.47.0, `reference/program.md`).

## A skill for each flow

```yaml
quote:
  skill:
    name: Quote an order
    description: Prices an order at the café counter.
    tags: [coffee, price]
    examples: ["{ items: [latte, croissant] }"]
  params:
    - items: []
  steps: [...]
```

| Key | Meaning |
| --- | --- |
| `id` | the id of the skill; the name of the flow when not given |
| `name` | a name for people; the id when not given |
| `description` | what it does |
| `tags`, `examples` | words it is found by, and what one may ask it (lists of texts) |
| `inputModes`, `outputModes` | the media types it takes and gives, when not the agent's |
| `steps` | `false`: its task shows no step as it works (see "The steps of a skill"); not on the card |

`skill: true` and `skill: <what it does>` are the short forms, as for `tool:`. Two skills of
one id stop the build; a key that is not one of these warns (with the one it meant).
Reference: `a2a/01.yml`.

## The agent card

`GET /.well-known/agent-card.json`. Its name is `cli.a2a.name` (else the title or the name of
the project), its description `cli.a2a.description` (else what the front desk says, `agent: <text>`; else
the project's), its version the
project's; `cli.a2a.provider` (`{ organization, url }`) names who offers it. One interface:
JSON-RPC at `/a2a` (`cli.a2a.path`), protocol version 1.0. Its address is `cli.a2a.url` when
the agent is served behind another (a proxy, a domain); else the address it is bound to; on
every address (`0.0.0.0`, the default), the host the client asked for the card by, so that an
agent on another machine reaches it. The card says it streams; push notifications are not
offered.

## Which skill a message is for

A2A does not say; the agent decides. A Flownet agent:
- gives a message that names a skill (`metadata: { skill: price }`) to that skill; one that
  names a skill the agent does not have is **rejected**, and the agent says why (`The agent
  has no skill "brew"; its skills: price, quote.`);
- gives a message that names none to its **front desk**, the flow that says `agent:` (below);
- without a front desk: with one skill, gives it every message; with several, rejects a
  message that names none (`The agent has several skills; say which one ...`).

The task keeps where it went: an answer to its question goes to the same flow, whatever its
metadata says. Reference: `a2a/02.yml`.

## The front desk

A flow that says `agent:` takes every message that names no skill: another agent can talk to
the agent in its own words, and the flow decides. It is a flow like any other: it reads the
message (its params, as for a skill), and routes it with a step that calls a skill (`call:
order`), answers it itself, or asks.

```yaml
desk:
  agent: The café counter; say what you would like, in words.
  params:
    - text: ""
  steps:
    - read:
        assign:
          - wants: "e::/menu|price/i.test(v.text) ? 'menu' : (/latte|tea/i.test(v.text) ? 'order' : '')"
    - ask:
        if::e::!v.wants:
          prompt: { type: select, name: wants, message: Would you like to order, or see the menu?, choices: [order, menu] }
          result: picked
    - menu:
        if::e::(v.wants || v.picked.wants) === 'menu':
          call: menu
          return: e::result?.value
    - order:
        call: order
        return: e::result?.value
```

| `agent:` | Meaning |
| --- | --- |
| `true` | the flow is the front desk |
| a text | ... and this is what the agent does: the description of the card, unless `cli.a2a.description` gives one (it comes before the description of the project) |
| `{ description, steps }` | the same; `steps: false`: the desk shows no step of its own |

- **Not a skill.** The front desk is not on the card, unless it says `skill:` too (then a
  message that names that skill runs it as a skill, one that names none as the desk).
- **One.** Two flows that say `agent:` stop the build.
- **Questions, steps, cancel** are those of a skill. A question of a skill the desk called is
  the question of the task; the answer runs the desk again from the start, which routes the
  message the same way and comes to the question with its answer. The stream shows the steps
  of the desk, then those of the skill it called (`/desk/order`, `/order/size`). Each flow
  decides for its own steps: a skill that says `steps: false` shows none also when the desk
  calls it, and a desk that says it hides only its own (a flow that is both a skill and the
  desk shows none when either says it).
- **An agent of a front desk only** (no skill) is an agent too: its card lists no skills.

The routing in the reference is a few words matched. It can be anything a flow can do: a
table, a node, a model that reads the message. Reference: `a2a/06.yml`.

## What a message becomes, and what a task gives

| The message | The flow gets |
| --- | --- |
| a data part holding an object | its keys, as params (`{ items: [...] }` → `items`) |
| text parts | `text`: the texts, joined with new lines |
| file parts | `files`: `{ name, mediaType, url }`, or `{ name, mediaType, bytes }` (base64) for a file sent in the message |
| a data part holding something else | `data`: a list of such values |

`text`, `files` and `data` are the parts of the message: they take the place of a data key of
the same name. Reference: `a2a/03.yml`.

| The flow | The task |
| --- | --- |
| returns a text | `completed`, with an artifact of one text part |
| returns anything else (an object, a list, a number) | `completed`, with an artifact of one data part |
| returns nothing | `completed`, without an artifact |
| fails | `failed`; the agent says `Error: <message>` in its status. What the error says of itself besides the message (its `name` when it has one of its own, its `code`, its `status`) is the `metadata.error` of that message, so the other agent acts on which failure it was and not on the wording (since 1.38.0, `a2a/07.yml`; a plain `Error` has none) |

The task is kept by the agent while it runs (in memory): `GetTask`, `ListTasks`,
`SendStreamingMessage` and `SubscribeToTask` (SSE, open however long the task is quiet) are
answered by the SDK. A message to a task that is over is refused
(`UnsupportedOperationError`), as A2A says; so is one to a task whose flow runs (`The task
<id> is working: its flow takes a message only when it asks for one (input-required).`).

**Cancel.** `CancelTask` on a running task stops its flow (no step starts after it, and the
task is canceled at once): a function step that runs ends as it would, whereas steps that start
external programs (`pipeline:`, `call: bin:`, `shell:`) stop their process trees (`SIGTERM`,
the step's grace period, then `SIGKILL`). The same abort runs when a task pauses at a question
(`input-required`). A background program left behind by an earlier finished step belongs to the
program root (each step hands surviving background programs to the program root on normal exit),
so cancelling a later step leaves it alive until the program ends. Limit: inside `shell:`, a
`filemap:` operation cannot be aborted mid-way — the step stops waiting and rejects with
`CANCELLED` while `filemap:` may continue afterwards. A message sent with `returnImmediately` is
answered at once while its task runs on. Reference: `a2a/03.yml`.

**A lost connection is not a cancel.** Dropping a `SendStreamingMessage` or `SubscribeToTask`
SSE stream does not cancel the task: it keeps running and records its outcome in the store
(`completed`, `failed`, or `input-required`), `GetTask` returns that outcome, and
`SubscribeToTask` attaches to the events that remain. Dropping one subscriber does not disturb
another. Only `CancelTask` cancels a task; stopping the agent (`SIGINT`/`SIGTERM`) ends the
program and everything running under it.

**The version.** The agent serves A2A 1.0. A request says its version with the `A2A-Version`
header; one that says none is a 0.3 request, as A2A says, and gets `VersionNotSupportedError`
(-32009) with the versions the agent serves. A body that is not JSON gets `-32700`.

## The questions of a skill

A `prompt:` step asks the terminal when the flow runs in one, the client when the flow is an
MCP tool (`reference/mcp.md`), and the agent that sent the task when the flow is a skill: the
same flow, the same questions, the same answers. The flow stops at the question and the task
needs input:

| The task | Holds |
| --- | --- |
| its state | `input-required` |
| the message of its status | a text part, the question (`Which size?`), and a data part with the schema of the answer (`mediaType: application/schema+json`): flat fields, as `fieldsOf` makes them for MCP |
| its metadata | `answers`: the questions asked and their answers so far (`[{ question, answer }]`), and `asking`: the question it waits for |

The answer is the next message to the same task (`taskId`, and its `contextId`):

- **a data part** with the fields of the schema: `{ size: large }`; an empty one takes the
  `initial` of a question that has one;
- **an empty text** takes the `initial` of a question that has one, and is the empty answer
  (`""`) of a text question that has none;
- **a text** for the one field the data leaves open: `large` (a choice, in any case), `2` (a
  number), `yes` / `no`, `oat milk, honey` (a list of choices). A text beside data that fills
  every field is only words.

The flow runs again from the start, with the params of the message that started the task
and the answers it has, until it asks no more; then the task is completed (or failed) as
always, and its metadata keeps the answers. As for a tool: ask first, then do what changes
something, since the steps before a question run again for each answer; and the questions
have to be the same each time the flow runs (`PROMPT_CHANGED` fails the task otherwise).

| The answer | The agent |
| --- | --- |
| does not fit the question (not a choice, not a number, a required field missing) | asks again: `That answer does not fit the question: size is one of small, medium, large, not "huge".` and the question |
| is refused by the question's `validate` | asks again: what `validate` said, and the question |
| fits | goes on |

There is no "decline": an agent that does not want to answer cancels the task (`CancelTask`
ends a task at a question). A secret (`password`, `invisible`) is not asked (`PROMPT_NOT_ASKED`);
the question types are those of MCP: `input`, `text`, `numeral`, `number`, `confirm`, `toggle`,
`select`, `autocomplete`, `multiselect`, `list`, `form`.

As in MCP (`reference/mcp.md`), `validate` runs on the raw answer before `result` (matching the
terminal), `required: false` without `initial` leaves `input`, `text`, `list`, and `multiselect`
optional on the wire on both Bun and Rust and `form` parts on Bun (Rust refuses `form` and
`autocomplete` at build time by name), `title` and `description` are forwarded
when given, and on Bun the skill runs inside `globalThis[Symbol.for('fnet.asker')]`
(`{ version: 1, ask(questions, options) }`) supporting `signal`, `omit: true`, and `about`
(prepended above the `input-required` text part). Nodes calling `@fnet/prompt` or
`@fnet/object-from-schema` therefore ask the other agent automatically.

**Secrets in questions (Bun and Rust).** Any declared secret read in the process is replaced by
`[secret <name>]` in outbound `status.message`, `history`, `requestedSchema` (`title`, `enum`,
and `form` field titles/keys on Bun), `metadata.asking`, `metadata.answers[].question`,
`validate` error text, and verbose logs; `PROMPT_CHANGED` compares redacted texts. When
`initial` (or a `form` part's `initial`, or a `multiselect` `initial` item) holds a secret,
`default` is omitted from `requestedSchema`, the field gets
`description: "Leave empty to keep the default."`, and an omitted or empty reply falls back to
the raw `initial`. Redacted choices are validated against the redacted schema sent and mapped
back to raw values by position; two distinct choices that redact identically fail before asking
with `PROMPT_NOT_ASKED` (naming the step and field only). Client-written
`metadata.answers[].answer` is not redacted. Local terminal `prompt:` remains unredacted.

The answer goes to the skill of the task (a `skill` in its metadata is not read). An answer
sent with `returnImmediately` is given back with the task at work (`working`), not at the
question it answers; a stream (`SendStreamingMessage`) of an answer starts so too, then gives
the next question or the artifact. Reference: `a2a/04.yml`.

## The steps of a skill

Each step the flow of a skill starts is the status of its task: `working`, and the step as
the message of the status: its path (`/order/size`), as a text part and as `metadata.step` of
the message. Nothing is written for it; every skill does it, as an MCP tool reports each step
as progress (`reference/mcp.md`).

| Who | Sees |
| --- | --- |
| a stream (`SendStreamingMessage`, `SubscribeToTask`) | each step as it starts: a `statusUpdate`, `working`, with the step |
| `GetTask` while the flow runs | the step the flow is at, in `status.message` |
| `SendMessage` (blocking) | the task as it ends: the steps are not in it |
| the history of the task | the conversation: the messages sent to the task and the questions of the skill; not the steps |

The SDK adds each status message to the history of the task; the agent keeps the steps out
of it, so the history of a long flow stays the conversation. A skill that asks runs its flow
again from the start with each answer: the stream of an answer shows the steps before the
question again, then the ones after it. A stopped flow (`CancelTask`, a question) starts no
step, and shows none; a branch that runs on after the flow has given its outcome (the loser
of a `race`) shows none either.

**`steps: false`.** A skill that says it (`skill: { steps: false }`) shows no step: its task is
`working` until it ends, as a stream and `GetTask` show it. For a flow that runs many steps
over a large message (thousands of loop turns over a file sent in it): the SDK copies the
task once for each status it publishes. Reference: `a2a/05.yml`.

## The server and its guards

`Bun.serve` on Bun (no web framework) and `hyper` on Rust. On a loopback address (`127.0.0.1`, `localhost`, `::1`) the
agent answers only local hosts and pages; a request with another `Host` or `Origin` header
gets `403`, against DNS rebinding. `cli.a2a.hosts` and `cli.a2a.origins` name more (the host a
reverse proxy keeps). On every address (`0.0.0.0`, the default) every host is served unless
they are named.

## A tool and a skill

A flow that says both `tool:` and `skill:` is a tool of the MCP server and a skill of the A2A
agent of the same project: the same flow for an assistant and for another agent, from one
entry. Reference: `a2a/02.yml` (its `quote`), played by two named lists, one with
`entry: mcp` and one with `entry: a2a`.

## Playing the agent

`fnet play` plays a list with `entry: a2a` as another agent: it starts the program with
`--cli-mode a2a` on `127.0.0.1` and the port of the list (8791 when not given) and sends it
JSON-RPC messages.

```yaml
$play:
  entry: a2a
  port: 8791
  steps:
    - skills: [quote]
    - send:
        data: { items: [latte, croissant] }
    - state: completed
    - artifact: { lines: [...], total: 7.5 }
```

`reference/play.md` lists every step. Each flow of the `a2a` category of `fnet-reference` is
played so: `frun a2a`.

## BPMN

A flow that is a skill starts when another agent sends it a message: its start event is a
message start event named `skill: <id>`, with a message element for each skill
(`message_skill_x3a_<id>`). The front desk starts when another agent sends a message that names
no skill: a message start event named `agent: <flow>` (`message_agent_x3a_<flow>`). A flow
that is a tool and a skill (or the front desk) has a start event for each; one that a step of
another flow calls has a plain start event too.

## Limits

- **Questions run the flow again.** Each answer replays the flow from its start (as for an
  MCP tool); a task at a question keeps no run of its flow.
- **Steps are paths.** The status of a step is its path (`/brew/grind`): the names of the
  steps of the flow, as another agent sees them.
- **JSON-RPC only**, protocol 1.0: the HTTP+JSON and gRPC bindings and the v0.3 clients are not
  served.
- **Tasks in memory.** A restart forgets them; no push notifications, no authentication
  schemes. On Bun, the SDK keeps the events of a task that waits at a question open until it is
  answered (also when it is cancelled there): a few objects for each such task.
- **Flow projects only** (a node is not a skill); supported on both Bun and Rust (see
  `reference/rust.md` for Rust differences).

## Related

- `limit-request-body-size.md`
- `publish-a-flow-as-an-a2a-agent.md`
- `let-an-a2a-skill-ask-the-agent.md`
- `follow-the-steps-of-an-a2a-skill.md`
- `route-messages-at-an-a2a-agent.md`
- `reference/mcp.md`
- `reference/play.md`
- `reference/flows.md`
