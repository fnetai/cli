---
tags:
  - flownet
  - flow
  - a2a
  - agent
  - routing
  - skill
  - agents

summary: |
  Write agent: on a flow: it is the front desk of the A2A agent of the project. Every message
  that names no skill goes to it, so another agent can talk to yours in its own words; the
  flow routes the message with a step that calls a skill, answers it itself, or asks. A
  message that names a skill still goes straight to that skill.

queries:
  # Questions
  - "How does a Flownet agent route a message that names no skill?"
  - "Can another agent talk to my A2A agent without naming a skill?"
  - "Can I write the routing of an A2A agent as a flow?"
  - "What is agent: on a flow?"
  - "Can the router of my agent ask which skill is meant?"

  # Noun/keyword phrases
  - "front desk of an A2A agent"
  - "agent: on a flow"
  - "A2A routing flow"

  # Imperative/task forms
  - "Route the messages of an A2A agent"
  - "Give an A2A agent a default flow"
---

# Route messages at an A2A agent

A2A does not say which skill a message is for. A message that names one (`metadata: { skill:
order }`) goes to it. For the others, write a flow that says `agent:`, the front desk:

```yaml
desk:
  agent: The café counter; say what you would like, in words.
  params:
    - text: ""
  steps:
    - read:
        assign:
          - wants: "e::/menu|price|cost/i.test(v.text) ? 'menu' : 'order'"
    - menu:
        if::e::v.wants === 'menu':
          call: menu
          return: e::result?.value
    - order:
        call: order
        return: e::result?.value

order:
  skill: Takes an order for a drink.
  steps: [...]

menu:
  skill: The menu, with prices.
  steps: [...]
```

`What does it cost?` goes to the desk, which calls `menu`; `A latte, please` goes to `order`.

- **It is a flow.** It reads the message as a skill does (`text`, the keys of the data,
  `files`). It can call a skill or any flow, answer itself, or ask (`prompt:`) when it cannot
  tell: "Would you like to order, or see the menu?".
- **Questions go on.** A question of the skill it called is the question of the task. The
  answer runs the desk again, which routes the message the same way and comes back to the
  question.
- **Steps** show the desk, then the skill it called: `/desk/order`, `/order/size`. Each flow
  decides for its own: a skill that says `steps: false` shows none when the desk calls it.
- **Not a skill.** The desk is not on the agent card, unless it also says `skill:`. Its text
  is the description of the agent, unless `cli.a2a.description` gives one. An agent has at
  most one desk, and a desk alone (no skill) is an agent too.
- **Without a desk** an agent gives every message to its only skill; with several skills, a
  message that names none is rejected.

The routing can be anything a flow does: words matched, a table, a node, a model that reads
the message. The reference flow is `fnet-reference/fnet/a2a/06.yml`; play it with
`frun a2a-06`. More: `reference/a2a.md`.

## Related

- `reference/a2a.md`
- `publish-a-flow-as-an-a2a-agent.md`
- `let-an-a2a-skill-ask-the-agent.md`
- `follow-the-steps-of-an-a2a-skill.md`
