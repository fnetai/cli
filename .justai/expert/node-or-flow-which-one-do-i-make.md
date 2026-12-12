---
tags:
  - flownet
  - node
  - flow
  - project-type

summary: |
  Make a node for one capability with a clear input and output. Make a flow when several
  capabilities have to run in an order. If unsure, start with a node; a flow can call it later.

queries:
  # Questions
  - "Should I make a node or a flow?"
  - "What is the difference between fnode and fnet?"
  - "fnode.yml or fnet.yml?"
  - "When do I need a flow instead of a function?"
  - "Can a flow call a node?"

  # Noun/keyword phrases
  - "Node vs flow"
  - "fnode vs fnet"
  - "Node or flow"

  # Imperative/task forms
  - "Choose between a node and a flow"
  - "Decide the project type"
  - "Understand when a flow is needed"

  # Symptoms
  - "I am not sure whether my project should be a node or a flow"
---

# Node or flow: which one do I make?

- One capability with a clear input and output: a **node**.
- Several capabilities that run in an order: a **flow**.
- Several capabilities that others use one at a time (a client that publishes, reads and
  downloads): a **flow project**, one flow for each. An agent gets them as tools, a program as
  functions (`run-a-flow-of-a-package-from-a-program.md`).
- Not sure: a node. A flow can call it later.

| | Node | Flow |
| --- | --- | --- |
| You write | `src/index.js` | `src/index.yml` and the functions it calls |
| Project file | `fnode.yml` | `fnet.yml` |
| Command | `fnode` | `fnet` |

A flow does not replace nodes; it composes them. The logic stays in functions, the order of
things is written in YAML.

## Related

- `what-is-a-node.md`
- `what-is-a-flow.md`
- `which-runtimes-does-flownet-support.md`
