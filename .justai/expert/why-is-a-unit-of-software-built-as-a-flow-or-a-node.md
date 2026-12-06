---
tags:
  - flownet
  - why
  - flow
  - node
  - agents
  - understanding

summary: |
  In Flownet a unit of software comes out of a flow or a node. The reason is the one who has
  to work on it next, a developer or an AI agent: reading the flow of a unit shows its big
  picture in a short time, where reading its whole code base does not. Fast understanding,
  right operation.

queries:
  # Questions
  - "Why is software built as flows and nodes in Flownet?"
  - "Why does Flownet tie a piece of software to a flow?"
  - "How does an agent understand a Flownet project quickly?"
  - "Where do I start reading a Flownet project?"
  - "What is the big idea of Flownet?"
  - "Why is a flow easier to understand than a code base?"
  - "What does a flow tell me about a project?"

  # Noun/keyword phrases
  - "Flownet vision"
  - "the flow as the index of a project"
  - "big picture of a software unit"
  - "fast understanding, right operation"
  - "software unit"
  - "agents and flows"

  # Imperative/task forms
  - "Understand a Flownet project before changing it"
  - "Read the flow first"
  - "Explain the vision behind Flownet"
  - "Get the big picture of a project"

  # Symptoms
  - "I read the whole code base to find out what the project does"
  - "The agent changed the wrong place because it did not know how the system works"
---

# Why is a unit of software built as a flow or a node?

In Flownet a unit of software, something that is built, run and published, comes out of one
of two things: a **node** (one function) or a **flow** (steps that join functions, nodes and
other flows). Classic software development is tied to these two on purpose.

The reason is the one who works on the unit next. That can be a developer. More and more it
is an AI agent with a capable model behind it.

## Understanding comes before operating

Whoever is to change, repair or extend a system has to understand it first. There are two
ways to get there:

| Way | What it takes |
| --- | --- |
| read the code base and work out how the system runs | time, and the picture has to be put together from the parts |
| read the flow | a short time: the flow is the picture |

A flow is the index of its unit. It says, in order, what the unit does: which steps there
are, what each one calls, where it branches, what it gives back. Someone who has read it
knows where everything is before reading any code.

```yaml
main:
  steps:
    - start:            # total = 0
    - add-lines:        # for each item: add price * qty
    - apply-discount:   # call the flow discount
    - finish:           # return total, note, currency

discount:
  steps:
    - check:            # over 30: 10% off, else no discount
```

This is the outline of `fnet-reference/fnet/flow/01.yml`. Five names and their order are
enough to know what the unit is for, and which step to open for a change to the discount.

So the idea in short: **fast understanding, right operation.** One who understands a thing
can operate on it and improve it; one who has only searched it changes the place that was
found, which may not be the place that matters.

## What follows for a project

- **Start with the flow.** To learn a flow project, read its flows file (`src/index.yml`)
  before anything else. For a node, read its entry (`src/index.js`) and the project file.
- **Keep the flow readable as an index.** Name a step after what it does. Keep the order,
  the branches and the calls in the YAML, and the detail in the node or function a step
  calls. Logic that hides inside a step is missing from the index.
- **The same holds one level up.** A flow calls flows and nodes; each of them is a unit with
  its own index. A large system is read from the top, one flow at a time.

## Related

- `what-is-a-flow.md`
- `what-is-a-node.md`
- `why-does-flownet-exist.md`
- `who-is-flownet-for.md`
