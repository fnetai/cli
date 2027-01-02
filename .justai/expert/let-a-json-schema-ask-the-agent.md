---
tags:
  - flownet
  - flow
  - mcp
  - a2a
  - json-schema
  - object-from-schema
  - elicitation

summary: |
  Yes: @fnet/object-from-schema called in an MCP tool or an A2A skill asks the agent (or the
  person behind it) for the values of the JSON Schema, one form per object. In a terminal the
  same step asks there. Bun only, with a CLI newer than 1.77.1.

queries:
  # Questions
  - "Can an agent fill in a JSON Schema that my MCP tool asks for?"
  - "How does a node that asks with a JSON Schema ask the agent when the flow is an MCP tool?"
  - "Why does my tool that calls object-from-schema fail with \"A prompt needs a terminal\"?"
  - "How do I ask an assistant for a whole object instead of one question at a time?"
  - "Can an A2A skill ask the other agent for an object that a JSON Schema describes?"

  # Noun/keyword phrases
  - "object-from-schema in an MCP tool"
  - "JSON Schema elicitation"
  - "PROMPT_INPUT_ENDED in a tool"

  # Imperative/task forms
  - "Ask an agent for an object from a JSON Schema"
  - "Ask for a config through MCP"
---

# Let a JSON Schema ask the agent

Call `@fnet/object-from-schema` in a flow that says `tool:`. Its questions go to the MCP client
as forms, one form for the plain fields of each object:

```yaml
main:
  steps:
    - ask:
        call: configure
        result: made
    - done:
        return: v::made.value

configure:
  tool: Writes the settings of a service; asks for them.
  steps:
    - ask:
        call: npm:@fnet/object-from-schema
        args:
          schema:
            type: object
            properties:
              name: { type: string, title: Service name }
              env: { type: string, title: Environment, enum: [dev, prod] }
              note: { type: string, title: Note }
              db:
                type: object
                title: Database
                properties:
                  host: { type: string, title: Host }
                  port: { type: integer, title: Port, minimum: 1 }
                required: [host, port]
            required: [name, env, db]
        result: config
    - done:
        return: v::config
```

The client gets two forms: first `name`, `env` and `note`, then `host` and `port` with the line
`db: Database` above them. `note` is not required: when it is left out, it is not in the result.

```json
{ "name": "web", "env": "prod", "db": { "host": "db.internal", "port": 5432 } }
```

- **In a terminal** (`fnet cli`, which runs `main`) the same flow asks the person there, one
  question after another.
- **In an A2A skill** (`skill:` in place of `tool:`) the forms go to the agent that sent the task.
- **Any node that calls `@fnet/prompt`** asks in the same way; `@fnet/object-from-schema` is one.
- **Which client** does not matter: it has to say that it can answer questions (elicitation).
- **Ask first, then act.** The flow runs again from the start with each answer.

## When the tool fails with "A prompt needs a terminal"

`PROMPT_INPUT_ENDED` (`The input ended before the question ... was answered. A prompt needs a
terminal.`) from a tool means that the node looked for a terminal and not for the client. It needs
all of these:

- a project built by a Flownet CLI newer than 1.77.1;
- `@fnet/object-from-schema` 0.2.2 or newer and `@fnet/prompt` 0.2.21 or newer. An older copy can
  still be in the `.workspace` of the project;
- the Bun runtime with the MCP SDK v2. On Rust write the questions as `prompt:` steps.

## Related

- `reference/mcp.md`, "A node that asks the client": what the host hands to the node
- `let-an-mcp-tool-ask-the-user.md`: one question with a `prompt:` step
- `let-an-a2a-skill-ask-the-agent.md`
- `fnet-reference/fnet/mcp/19.yml`: a longer example, played with `frun mcp-19`
