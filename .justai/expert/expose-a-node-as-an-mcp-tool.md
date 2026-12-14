---
tags:
  - flownet
  - node
  - cli-mode
  - mcp
  - agents

summary: |
  Switch `features.cli.mcp.enabled` on in the project file, build, and let an MCP client
  start `fnode cli --cli-mode mcp`. The client sees one tool named after the project; calling it
  runs your function.

queries:
  # Questions
  - "How do I expose a Flownet node as an MCP tool?"
  - "How do I make an MCP server with Flownet?"
  - "How does an AI assistant call my Flownet node?"
  - "What is the name of the MCP tool of a Flownet project?"

  # Noun/keyword phrases
  - "fnode cli --cli-mode mcp"
  - "MCP mode"
  - "features.cli.mcp.enabled"
  - "MCP server over stdio"
  - "Tool for an AI assistant"

  # Imperative/task forms
  - "Make an MCP tool from a function"
  - "Expose a function to an AI assistant"
  - "Start a node as an MCP server"
  - "Switch the MCP mode on"

  # Symptoms
  - "Unknown CLI mode: mcp"
---

# Expose a node as an MCP tool

Switch the mode on in the project file:

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: bun
  cli:
    mcp:
      enabled: true
```

Build:

```bash
fnode build
```

An MCP client starts the server with:

```bash
fnode cli --cli-mode mcp
```

The server speaks MCP over standard input and output. The client sees one tool, named after
the project (`hello`). A call with `{"name":"Ada"}` runs your function and returns its result
as text: `{"message":"Hello, Ada!"}`.

The function did not change for this.

A flow project is an MCP server the same way, and each of its flows can be a tool of its own
(`tool:` on the flow): `give-a-flow-project-more-than-one-mcp-tool.md`. Every key of the
server, the transports and how to play it without a client: `reference/mcp.md`.

## What the tool says of itself

`cli.mcp.tool` names the tool and says what it is (since 1.45.0 also its title, hints and
output):

```yaml
features:
  cli:
    mcp:
      enabled: true
      tool:
        name: greet
        title: Greet someone
        description: Says hello to a person by name.
        annotations: { readOnlyHint: true }     # it changes nothing
        output:                                  # what it returns: then also structured content
          type: object
          properties: { message: { type: string } }
```

`annotations` tell the client what kind of tool it is: `readOnlyHint` (it changes nothing),
`destructiveHint` (it can delete or change what is there), `idempotentHint`, `openWorldHint`.
A node that changes the system (`@fnet/service` registers services) says
`destructiveHint: true`, so a client asks before it calls. `output: true` takes the project's
`output:` schema. Every key: `reference/mcp.md`, "One tool: the project".

## What the server says about the node

`cli.mcp.resources: true` under `features` adds the node's own readme and input schema as
resources of its server (`flownet://<name>/readme`, `flownet://<name>/input`), so an assistant
can read what the tool is for before it calls it (`reference/mcp.md`, "The resources of the
project itself").

## Related

- `reference/mcp.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
- `serve-a-node-over-http.md`
- `what-one-function-becomes-after-a-build.md`
