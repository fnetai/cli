---
tags:
  - flownet
  - flow
  - a2a
  - agent
  - skill

summary: |
  Write skill: on the flow. The project becomes an A2A agent with that skill: fnet cli
  --cli-mode a2a serves its agent card and its JSON-RPC endpoint, and another agent sends it
  messages; what the flow returns is the artifact of the task.

queries:
  # Questions
  - "How do I make a Flownet flow an A2A agent?"
  - "Can another agent call my Flownet flow?"
  - "Does Flownet support the A2A protocol?"

  # Noun/keyword phrases
  - "A2A agent from a flow"
  - "skill: on a flow"

  # Imperative/task forms
  - "Publish a flow as an A2A agent"
  - "Serve a flow to other agents"
---

# Publish a flow as an A2A agent

```yaml
# src/flows.yml
main:
  steps:
    - hello:
        return: Ask my agent.

quote:
  skill: Prices an order at the café counter.
  params:
    - items: []
  steps:
    - done:
        return: "e::({ items: v.items, total: v.items.length * 3 })"
```

```bash
fnet build
fnet cli --cli-mode a2a --cli-port 8791
```

- The agent card is at `http://localhost:8791/.well-known/agent-card.json`, with the skill
  `quote`; the JSON-RPC endpoint at `/a2a` (A2A 1.0).
- A message with a data part `{ items: [latte, tea] }` runs the flow with those params; the task
  is completed, its artifact `{ items: [latte, tea], total: 6 }`.
- The project file needs nothing; works on both the Bun and Rust runtimes (see `reference/rust.md` for Rust details).
- A flow can say `tool:` too: then it is also a tool of the MCP server of the project.

Everything else: `reference/a2a.md`. Reference: `fnet-reference/fnet/a2a/01.yml`, played with
`frun a2a-01`.

## Related

- `reference/a2a.md`
- `route-messages-at-an-a2a-agent.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
