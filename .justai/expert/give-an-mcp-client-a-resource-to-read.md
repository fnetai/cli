---
tags:
  - flownet
  - flow
  - mcp
  - resource
  - agents

summary: |
  Write resource: on a flow: it is a resource of the MCP server of the project, read by its
  URI. Reading it runs the flow, and what the flow returns is the content. A URI with
  variables ({id}) is a template whose variables are the params of the flow.

queries:
  # Questions
  - "Can a Flownet flow be an MCP resource?"
  - "How do I give an MCP client something to read?"
  - "What is resource: on a flow?"
  - "How do I make an MCP resource template with a variable in its URI?"
  - "What does an MCP client get when it reads a resource of a flow?"
  - "Can a resource ask the user?"

  # Noun/keyword phrases
  - "resource: on a flow"
  - "MCP resource from a flow"
  - "MCP resource template"
  - "resources/read"

  # Imperative/task forms
  - "Give an assistant context written as a flow"
  - "Publish a flow as an MCP resource"

  # Symptoms
  - "Resource not found"
  - "is a resource of the MCP server, which is built with the SDK v1"
---

# Give an MCP client a resource to read

A tool is something the model calls. A resource is something it reads: a menu, the state of an
order, a report. Write `resource:` on the flow that makes it:

```yaml
menu:
  resource: cafe://menu
  steps:
    - list:
        return: { latte: 4.5, tea: 3 }

order:
  resource:
    uri: cafe://orders/{id}
    description: The state of an order, by its number.
  params:
    - id: ""
  steps:
    - find:
        return: { id: e::v.id, state: ready }
```

The client lists `cafe://menu`, and `cafe://orders/{id}` as a template. When it reads
`cafe://orders/42`, the `order` flow runs with `id: "42"` and the client gets
`{"id":"42","state":"ready"}` as `application/json`.

- **What the content is.** A text stays a text (`text/plain`, or what `mimeType` says); bytes
  are a blob; anything else is its JSON.
- **It is a flow.** It can read files, call a node or another flow, and ask (`prompt:`): the
  client is asked, then reads again with the answer.
- **Values for a variable.** `complete: { id: order-ids }` names a flow (or a list) that
  gives the values of a variable while a client fills it in (`reference/mcp.md`, "Completion").
- **What a template holds.** `list: open-orders` names a flow that gives its resources
  (`cafe://orders/42`, ...), so that a client sees them in `resources/list`.
- **Told when it changes.** A tool that changes it says so: `changes: ["cafe://orders/{id}"]`
  on the tool flow, and the clients that subscribed are told after a call
  (`reference/mcp.md`, "Subscriptions"). A resource can tell of its own changes too:
  `updates: { every: 30 }` reads it again at a pace, `updates: { watch: ../../notes.md }` watches
  a file.
- **One flow, both.** A flow can say `tool:` and `resource:`.
- **Nothing else to write.** A resource switches the MCP mode on. Supported on both the Bun runtime (SDK v2) and the Rust runtime (`rmcp`).

Try it: `fnet-reference/fnet/mcp/10.yml`, played with `frun mcp-10`. All the keys:
`reference/mcp.md`, "Resources: a flow to read".

## The project itself

A project can also serve what describes it, with no flow written for it: `cli.mcp.resources:
true` gives its readme and input schema, and in a flow project its flows and BPMN diagram, at
`flownet://<project>/...`
(`reference/mcp.md`, "The resources of the project itself"; `mcp/12.yml`).

## Related

- `reference/mcp.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
- `let-an-mcp-tool-ask-the-user.md`
