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
  - "How do I expose a Flownet node as an MCP tool?"
  - "How do I make an MCP server with Flownet?"
  - "fnode cli --cli-mode mcp"
  - "Unknown CLI mode: mcp"
  - "How does an AI assistant call my Flownet node?"
  - "What is the name of the MCP tool of a Flownet project?"
  - "MCP mode"
  - "features.cli.mcp.enabled"
  - "MCP server over stdio"
  - "Make an MCP tool from a function"
  - "Tool for an AI assistant"
---

# Expose a node as an MCP tool

Switch the mode on in the project file:

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: node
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

## Related

- `serve-a-node-over-http.md`
- `what-one-function-becomes-after-a-build.md`
