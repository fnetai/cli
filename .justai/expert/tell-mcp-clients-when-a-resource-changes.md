---
tags:
  - flownet
  - flow
  - mcp
  - resource
  - subscription
  - changes
  - updates
  - agents

summary: |
  An MCP client can subscribe to a resource of a flow and be told when it changes. The flows say
  when that is, in two ways: changes: on a tool lists the resources a call of it changes, and
  updates: on a resource says it changes by itself (every: reads it again at a pace, watch:
  follows a file or folder). The server then sends notifications/resources/updated to the clients
  that subscribed. Supported on both the Bun runtime (SDK v2, since 1.35.0) and the Rust runtime (`rmcp`).

queries:
  # Questions
  - "How do I tell MCP clients that a resource changed?"
  - "Can an MCP client subscribe to a resource of a Flownet flow?"
  - "What is changes: on a tool flow?"
  - "What is updates: on a resource?"
  - "What do every and watch do in updates:?"
  - "Does a Flownet MCP server support resource subscriptions?"
  - "Does the polling of updates every run when nobody is subscribed?"
  - "When does a Flownet MCP server send notifications/resources/updated?"
  - "Which should I use, changes: or updates:?"

  # Noun/keyword phrases
  - "changes: on a tool"
  - "updates: every"
  - "updates: watch"
  - "resources/subscribe"
  - "subscriptions/listen"
  - "notifications/resources/updated"
  - "notifications/resources/list_changed"
  - "MCP resource subscriptions of a flow"

  # Imperative/task forms
  - "Notify subscribers after a tool changes data"
  - "Make an MCP resource that follows a file"
  - "Make an MCP resource that is read again every few seconds"

  # Symptoms
  - "The client subscribed but is never told of a change"
  - "takes no subscriptions"
---

# Tell MCP clients when a resource changes

A resource of a flow is worked out when it is read (`give-an-mcp-client-a-resource-to-read.md`).
A client that showed it once does not know when to read it again, unless it subscribes and the
server tells it. The server cannot guess when the content changes, so the flows say it. There
are two ways, and a project can use both.

## `changes:` on a tool flow: the resources a call of it changes

`changes:` on a flow that is a tool lists the resources a call of that tool changes. Use it
when the change is made through a tool of the same server:

```yaml
place-order:
  tool: Places an order.
  changes: ["cafe://orders/{id}", cafe://menu]     # quote a URI with braces in a list
  params:
    - id: ""
    - drink: ""
  steps:
    - place:
        return: { id: e::v.id, drink: e::v.drink, state: placed }
```

After a call that succeeds, the server tells the clients that subscribed to each URI
(`notifications/resources/updated`). A template is filled from the arguments of the call
(`{id}` from `id`). A template that has a `list:` also makes the server say that the list of
resources changed (`notifications/resources/list_changed`). A call that fails, or one that
stops to ask, tells nothing.

This is the cheap and exact way: nothing runs between calls.

## `updates:` on a resource: it changes by itself (`every:`, `watch:`)

`updates:` on a flow that is a resource says how the server notices that its content changed.
Use it when the content changes outside the tools (time passes, a file is edited, a database
is written by another program):

```yaml
clock:
  resource:
    uri: clock://now
    updates:
      every: 1                       # seconds: read again at that pace
  steps:
    - now:
        return: e::new Date().toISOString().slice(0, 19)

notes:
  resource:
    uri: notes://today
    updates:
      watch: ../../notes/today.md    # a file (or a folder) it is made of
  steps: [...]
```

- **`every: <seconds>`** (0.1 to 2147483). The server runs the flow again at that pace and
  tells the subscribers when what it gives differs from the read before. For a template it
  reads the resources it can name: the items of its `list:`, and the URIs a 2025 client
  subscribed to.
- **`watch: <file or folder>`** (a resource whose URI has no variable). A change of the file,
  or of a file in the folder, is a change of the resource. The path is read from where the
  program runs: in `.workspace/<name>/`, the project root is `../../`. A leading `../` prints
  a warning.

## `every:` runs also when nobody is subscribed

The polling of `updates: { every: ... }` runs for as long as the server runs, also when no
client is subscribed or listens. The server cannot see a 2026 listen stream, so it cannot know
whether anybody listens. Keep a flow that costs (a query, a request) at a slow pace, or use
`watch:` or `changes:` where they fit. A flow read again this way does not ask: a `prompt:`
step in it fails.

## Which one to use: `changes:` or `updates:`

| The content changes when | Write |
| --- | --- |
| a tool of this server is called | `changes:` on that tool |
| a file or folder changes | `updates: { watch: <path> }` on the resource |
| something the server cannot see changes (time, a database, another service) | `updates: { every: <seconds> }` on the resource |

## What the client does

A client of the 2025 revision subscribes with `resources/subscribe`; one of the 2026-07-28
revision opens a `subscriptions/listen` stream. Each is told only of the resources it
subscribed to, over stdio and over HTTP. The server declares that it takes subscriptions
(`resources.subscribe`) only when a tool says `changes:` or a resource says `updates:`.

Supported on the Bun runtime (SDK v2) and the Rust runtime (`rmcp`); legacy `cli.mcp.sdk: 1` takes no
subscriptions (the build warns).

## Try it

`fnet play` plays a subscription: `subscribe:` a URI, do what changes it (`call:` a tool, or
`write:` a file — `write.file` always counts from the project root, whether the file exists
yet or not), and name what the client must be told with `updated:`.

```yaml
$play:
  entry: mcp
  steps:
    - subscribe: notes://today
    - write: { file: play-notes/today.md, text: "Buy beans." }
    - updated: [notes://today]
```

Working examples: `fnet-reference/fnet/mcp/14.yml` (`changes:`) and `mcp/15.yml` (`updates:`).
Everything else (order of the notification and the answer, HTTP sessions, BPMN, the checks of
the build) is in `reference/mcp.md`, under "Subscriptions: telling of changes".
