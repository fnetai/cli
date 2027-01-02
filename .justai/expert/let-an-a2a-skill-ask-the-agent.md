---
tags:
  - flownet
  - flow
  - a2a
  - skill
  - prompt
  - input-required
  - agents

summary: |
  Yes: a prompt: step of a flow that runs as an A2A skill asks the agent that sent the task.
  The task needs input (input-required), its status message holds the question and the schema
  of the answer, and the next message to the task is the answer. The same step asks the
  terminal when the flow runs in one, and the client when it is an MCP tool.

queries:
  # Questions
  - "Can an A2A skill written as a flow ask a question?"
  - "How does another agent answer my skill's question?"
  - "How do I ask for missing information in an A2A skill?"
  - "Can the same flow ask in the terminal, through MCP and through A2A?"
  - "Can the other agent answer with plain text?"

  # Noun/keyword phrases
  - "prompt step in an A2A skill"
  - "input-required task"
  - "TASK_STATE_INPUT_REQUIRED"

  # Imperative/task forms
  - "Ask the other agent from an A2A skill"
  - "Answer the question of a Flownet agent"
---

# Let an A2A skill ask the agent

Write the question as a `prompt:` step, as for a terminal:

```yaml
order:
  skill:
    name: Take an order
    description: Takes an order for a drink; asks for what it was not told.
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

A message without `drink` leaves the task `input-required`. The status message says
`Which drink?` and carries the schema of the answer as a data part
(`application/schema+json`):

```json
{ "type": "object", "properties": { "drink": { "title": "Which drink?", "type": "string", "enum": ["latte", "cappuccino", "tea"] } }, "required": ["drink"] }
```

The other agent answers with a message to the same task (its `taskId`). The message is a data
part such as `{ "drink": "tea" }`, or the plain text `tea`. The flow then runs again from the
start with the answer, and the task is completed with `{ drink: "tea" }`.

- **A text answer fills one field:** the one the data leaves open. It works for a single
  question: `tea`, `2`, `yes`, `oat milk, honey`. An empty text takes the question's
  `initial`, or is the empty answer of a text question.
- **A wrong answer is asked again:** one that does not fit the question, or that the step's
  `validate` refuses, gets the question again with the reason.
- **The answers are kept on the task.** They are in its metadata (`answers`: `{ question,
  answer }`).
- **The flow runs again for each answer.** Ask first, then do what changes something.
- **Cancelling.** There is no "decline": the other agent cancels the task (`CancelTask`).
- **Secrets are not asked:** `password` and `invisible` questions are refused.
- **Nodes that call `@fnet/prompt`:** a skill calling `@fnet/object-from-schema` (or any node
  calling `@fnet/prompt`) asks the other agent automatically through
  `globalThis[Symbol.for('fnet.asker')]`. `@fnet/object-from-schema` asks the plain fields of
  each object as one form with `omit: true`, puts waiting notes and the object path/title in
  `about` (above the text part of the `input-required` message), and disables Back.
- **No message while the flow runs.** A message to a task whose flow is running is refused
  until the flow asks for one.

Which prompt types can be asked, and how: `reference/a2a.md`. The reference flow is
`fnet-reference/fnet/a2a/04.yml`; play it with `frun a2a-04`.

## Related

- `reference/a2a.md`
- `publish-a-flow-as-an-a2a-agent.md`
- `let-an-mcp-tool-ask-the-user.md`
