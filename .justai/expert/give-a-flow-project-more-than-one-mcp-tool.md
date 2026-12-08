---
tags:
  - flownet
  - flow
  - mcp
  - tool
  - agents

summary: |
  Yes: every flow that says `tool:` is a tool of the MCP server of the project, named after
  the flow, with its params as its input schema. Nothing else is written; the MCP mode
  switches on by itself.

queries:
  # Questions
  - "Can the MCP server of a flow project have more than one tool?"
  - "How do I register several tools in one MCP server with Flownet?"
  - "How do I make a flow an MCP tool?"
  - "Can each flow of a project be an MCP tool?"

  # Noun/keyword phrases
  - "tool: on a flow"
  - "several MCP tools in one project"
  - "one MCP server, many tools"

  # Imperative/task forms
  - "Give an MCP server several tools"
  - "Turn flows into MCP tools"
---

# Give a flow project more than one MCP tool

Write `tool:` on each flow that is a tool, with what it does:

```yaml
# src/flows.yml
main:
  steps:
    - hello:
        return: The café counter is open.

menu:
  tool: Lists what the counter sells, with the price of each.
  steps:
    - prices:
        return: { latte: 4.5, tea: 2.5, cookie: 2 }

quote:
  tool: Prices an order.
  params:
    - items
    - tip: 0
  steps:
    - prices:
        call: menu
        result: listed
    - done:
        return: e::v.items.reduce((sum, item) => sum + v.listed.value[item], 0) + v.tip
```

```bash
fnet build
fnet cli --cli-mode mcp      # what the MCP client starts
```

The server lists `menu` and `quote`. Each takes its params: `quote` takes
`{ items (required), tip: number, default 0 }`. A call runs that flow with the arguments of
the call and gives back what it returns, as JSON text.

- The project file needs nothing: a flow that says `tool:` switches the MCP mode on.
- `main` is a tool only when it says `tool:` too.
- A tool can have another name, a title, an input schema written by hand, an output schema
  (structured content) and annotations: `reference/mcp.md`.
- Up to 1.29.0 the server had one tool, the project, and `tool:` was not read.

Reference: `fnet-reference/fnet/mcp/02.yml`, played with `frun mcp-02`.

## Related

- `reference/mcp.md`
- `expose-a-node-as-an-mcp-tool.md`
