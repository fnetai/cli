---
tags:
  - flownet
  - flow
  - mcp
  - prompt-template
  - prompts
  - agents

summary: |
  Write prompt-template: on a flow: it is a prompt of the MCP server of the project, a
  ready-made request that a person picks in the client. Getting it runs the flow, and what the
  flow returns is the messages. Its arguments are the params of the flow, as texts. The key is
  not prompt:, which is the step that asks a question.

queries:
  # Questions
  - "Can a Flownet flow be an MCP prompt?"
  - "What is prompt-template: on a flow?"
  - "How do I give an MCP client a ready-made request?"
  - "Where do the arguments of an MCP prompt of a flow come from?"
  - "What is the difference between prompt-template: and the prompt: step?"
  - "How do I return several messages from an MCP prompt?"

  # Noun/keyword phrases
  - "prompt-template: on a flow"
  - "MCP prompt from a flow"
  - "prompts/get"
  - "slash command of an MCP server"

  # Imperative/task forms
  - "Publish a flow as an MCP prompt"
  - "Give an assistant a slash command written as a flow"

  # Symptoms
  - "Invalid arguments for prompt"
  - "is a prompt of the MCP server, which is built with the SDK v1"
---

# Give an MCP client a prompt-template

A tool is called by the model, a resource read by the application. A prompt is picked by the
person: a ready-made request, which clients often show as a slash command. Write
`prompt-template:` on the flow that writes it:

```yaml
review:
  prompt-template:
    description: Reviews a piece of code in a language.
    arguments:
      code: The code to review
  params:
    - code
    - language: javascript
  steps:
    - write:
        return: e::`Review this ${v.language} code:\n\n${v.code}`
```

The client lists `review`, with the argument `code` (required) and `language` (not). Getting it
with `code: "let x = 1"` gives one message of the user: `Review this javascript code: ...`.

- **Messages.** A text is one message of the user. A list gives several: texts, and
  `{ role: assistant, text: ... }` for what the model said. `{ description, messages }` gives
  those messages and keeps the description.
- **Arguments are texts.** A param without a default is required. A get without it is refused
  (`Invalid arguments for prompt`). A param whose default is a number or a boolean gets the
  text read as one (`"5"` is 5, `"false"` is false).
- **Values to choose from.** An argument written as `{ description, complete }` gets
  completions: a list, or a flow that gives them (`reference/mcp.md`, "Completion").
- **It is a flow.** It can read a file, call a node, look something up, and (on the bun runtime)
  ask (`prompt:`): the client asks the person, then gets the prompt again with the answer. On
  the rust runtime, a `prompt:` step inside a `prompt-template:` flow (directly or through
  `call:`) is refused at build time.
- **Why not `prompt:`.** `prompt:` is the step that asks a question. `prompt-template:` is a
  key of the flow, and says what an MCP prompt is: the template of a request.
- **Nothing else to write.** It switches the MCP mode on. Works on both the bun runtime
  (SDK v2) and the rust runtime (`rmcp`; without `prompt:` steps in the template flow).

Try it: `fnet-reference/fnet/mcp/11.yml`, played with `frun mcp-11`. All the keys:
`reference/mcp.md`, "Prompts: a flow that writes a request".

## Related

- `reference/mcp.md`
- `give-an-mcp-client-a-resource-to-read.md`
- `give-a-flow-project-more-than-one-mcp-tool.md`
- `let-an-mcp-tool-ask-the-user.md`
