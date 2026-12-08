---
tags:
  - flownet
  - flow
  - a2a
  - skill
  - progress
  - streaming
  - agents

summary: |
  Yes: another agent can follow a Flownet skill as it works. Each step the flow starts is the
  status of its task: working, and the path of the step as the message of the status. A stream
  shows each step as it starts, GetTask the step the flow is at. Nothing is written for it.
  The history of the task keeps the conversation, not the steps.

queries:
  # Questions
  - "Can another agent follow the steps of my A2A skill as it works?"
  - "How does a Flownet agent report progress over A2A?"
  - "What does a streaming A2A client see while a skill runs?"
  - "How do I see where the flow of a working A2A task is?"
  - "Why are the steps not in the history of the task?"
  - "How do I turn off the steps of an A2A skill?"

  # Noun/keyword phrases
  - "progress of an A2A skill"
  - "working status message step"
  - "metadata.step"

  # Imperative/task forms
  - "Stream the steps of an A2A skill"
  - "Watch a Flownet agent work"
---

# Follow the steps of an A2A skill

Nothing is to be written: every skill does it. For this flow,

```yaml
brew:
  skill: Brews a coffee, step by step.
  steps:
    - grind:
        assign:
          - ground: true
    - brew:
        sleep: 1000
    - serve:
        return: { cup: ready }
```

a stream (`SendStreamingMessage`) of a message to `brew` gives:

| Event | State | Message of the status |
| --- | --- | --- |
| `task` | `submitted` | |
| `statusUpdate` | `working` | |
| `statusUpdate` | `working` | `/brew/grind` (text, and `metadata.step`) |
| `statusUpdate` | `working` | `/brew/brew` |
| `statusUpdate` | `working` | `/brew/serve` |
| `artifactUpdate` | | `{ cup: ready }` |
| `statusUpdate` | `completed` | |

- **GetTask** while the flow runs shows the step it is at: `working`, `/brew/brew`.
- **SendMessage** (blocking) gives the task as it ends: no steps.
- **The history** of the task keeps the conversation: the messages sent to it and the
  questions of the skill. The steps are its status while it runs, not its history.
- **A skill that asks** runs its flow again from the start with each answer: the stream of an
  answer shows the steps before the question again, then the ones after it.
- **A stopped flow** (`CancelTask`, a question) starts no step and shows none.
- **`steps: false`** on a skill (`skill: { steps: false }`) shows no step: its task is
  `working` until it ends. For a flow that loops thousands of times over a large message
  (the SDK copies the task once for each status it publishes).

The same steps are the progress of an MCP tool (`notifications/progress`). The reference flow
is `fnet-reference/fnet/a2a/05.yml`; play it with `frun a2a-05`. More: `reference/a2a.md`.

## Related

- `reference/a2a.md`
- `let-an-a2a-skill-ask-the-agent.md`
- `publish-a-flow-as-an-a2a-agent.md`
