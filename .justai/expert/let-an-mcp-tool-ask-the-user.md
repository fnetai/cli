---
tags:
  - flownet
  - flow
  - mcp
  - tool
  - prompt
  - elicitation
  - agents

summary: |
  Yes: a prompt: step of a flow that runs as an MCP tool asks the client (elicitation), and
  the flow goes on with the answer. The same step asks the terminal when the flow runs in one.

queries:
  # Questions
  - "Can an MCP tool written as a flow ask the user a question?"
  - "How do I ask for missing information in an MCP tool?"
  - "Does Flownet support MCP elicitation?"
  - "Can the same flow ask in the terminal and through MCP?"

  # Noun/keyword phrases
  - "prompt step in an MCP tool"
  - "elicitation from a flow"
  - "input_required"

  # Imperative/task forms
  - "Ask the user from an MCP tool"
  - "Ask for what a tool was not told"
---

# Let an MCP tool ask the user

Write the question as a `prompt:` step, as for a terminal:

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
    - place:
        return: { drink: e::v.drink || v.picked.drink }
```

Called without `drink`, the tool asks "Which drink?" through the client (the assistant shows
the question, or answers it) and returns `{ drink: "tea" }`. Run in a terminal, the same step
asks there.

- Works on both the Bun runtime (SDK v2) and the Rust runtime (`rmcp`); the client must be able to answer
  questions (MCP elicitation, 2025 or 2026-07-28).
- The flow runs again from the start with each answer: ask first, then do what changes
  something.
- A declined question fails the step with `PROMPT_CANCELLED`, as in a terminal; `try` catches it.
- Secrets (`password`) are not asked through MCP.
- Nodes that call `@fnet/prompt` (such as `@fnet/object-from-schema`) also ask the client
  automatically inside MCP tools, resources, and prompt-templates through
  `globalThis[Symbol.for('fnet.asker')]`. `@fnet/object-from-schema` groups the plain fields of
  each object into one form, passes `omit: true` so omitted optional fields stay absent from the
  result object (not `false`, `0`, the first choice, or `[]`), puts waiting notes and the object
  path/title in `about`, and disables Back. Reference: `fnet-reference/fnet/mcp/19.yml`.

Which prompt types can be asked and how: `reference/mcp.md`. Reference:
`fnet-reference/fnet/mcp/07.yml`, played with `frun mcp-07`.

## Related

- `reference/mcp.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
- `let-a-json-schema-ask-the-agent.md`
