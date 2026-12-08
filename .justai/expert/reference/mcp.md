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
  tools of a flow project, what a call gives, the transports and their guards, playing the server with `fnet play`, the BPMN
  of a tool, and the limits.

queries:
  # Questions
  - "How do I publish a Flownet flow as an MCP server?"
  - "Can an MCP server of a Flownet project have more than one tool?"
  - "How do I make each flow a tool of the MCP server?"
  - "What is tool: on a flow?"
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
  - "Input validation error: Invalid arguments for tool"
  - "Output validation error: Invalid structured content for tool"
  - "Invalid Origin"
  - "@modelcontextprotocol/server"
  - "cli.mcp.sdk"
  - "2026-07-28"
  - "is a tool and has a form step"
  - "the project file names the one tool of the project"
  - "an MCP client fails on lines printed by print_steps"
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
| description | `features.cli.mcp.tool.description`, else the description of the project |
| input schema | `input:` of the project file, the schema the command line program checks its flags against |
| runs | `main` of a flow project (`cli` when there is one), the function of a node, or `cli/index.js` when the project has its own |

Reference: `mcp/01.yml` (the tool, its schema in `input:` and a call that fails).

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
| fails (`raise`, an error of a step) | an error: `Error: <message>` |
| is called with arguments that do not fit the input schema (SDK v2) | an error, and the flow does not run: `Input validation error: Invalid arguments for tool brew: data/shots must be <= 3` |
| returns structured content that does not fit `output` (SDK v2) | an error: `Output validation error: Invalid structured content for tool receipt: ...` |
| a tool the server does not have | the call is refused (a protocol error): `Tool <name> not found` with the SDK v2; `Tool not found: <name>` (`Tool not found` for the one tool of a project) with the SDK v1 |

A client that reads only text reads the same value either way.

## Transports

- **stdio** (when nothing is said): one JSON-RPC message per line on standard input and output.
  Standard output carries only those messages: what the program would print there
  (`print_steps`, a `console.log` of a step) goes to standard error.
- **http**: `fnet cli --cli-mode mcp --mcp-transport http --cli-port 3000 [--cli-host
  127.0.0.1]` serves the streamable HTTP transport at `/mcp` (`features.cli.mcp.path` names
  another path), on every address (`0.0.0.0`) unless `--cli-host` says one.
  - With the SDK v2 it is `Bun.serve` with the handler of the SDK, no web framework, and
    **stateless**: each request is served by a server of its own, for a 2025 client and a
    2026-07-28 one alike; there is no `Mcp-Session-Id`, and a 2025 client's `GET` (a stream of
    its own) and `DELETE` get `405`. With the SDK v1 it is express, a server for each session.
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
step. Each flow of the `mcp` category of `fnet-reference` is played so: `frun mcp`.

## BPMN

A flow that is a tool starts when a client calls it, so its start event is a message start
event named `tool: <name>`, and the diagram has one message element for each tool
(`message_<name>`). A tool flow that a step of another flow calls is started both ways, so it
has a plain start event too, the one a call activity needs (`menu` in `mcp/02.yml`).
`fnet build --bpmn` draws it; a flow that is not a tool keeps its plain start event.

## Limits

- **No page.** A tool runs in the program, so a form step in a tool flow has nowhere to show:
  the build warns (`flow 'main' is a tool and has a form step`), and a call fails when it
  reaches the form. A flow that asks a person is not a tool yet.
- **A flow in a file of its own** (`src/<name>.yml`) is read when a step calls it; one that
  says `tool:` and is called by none is not a tool.
- **A run for each call.** Each call runs the flow anew; variables do not last from one call
  to the next.
- **Tools only.** The server lists tools; prompts and resources are not written in a flow yet.
- **No progress or questions yet.** A tool does not report its progress, is not cancelled
  mid-run, and does not ask the client (elicitation, `input_required`) yet.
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
- HTTP is stateless (no `Mcp-Session-Id`; `GET` and `DELETE` get `405`), and a server on a
  loopback address refuses other hosts and pages;
- an unknown tool is refused with `Tool <name> not found`;
- `cli.mcp.ws: true` works (it needed `express-ws`, which the build did not add). A project
whose flows do not say `tool:` builds the same server as before.

## Related

- `give-a-flow-project-more-than-one-mcp-tool.md`
- `expose-a-node-as-an-mcp-tool.md`
- `reference/play.md`
- `reference/flows.md`
- `what-one-function-becomes-after-a-build.md`
