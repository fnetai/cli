---
tags:
  - flownet
  - flow
  - fnet
  - concept

summary: |
  A flow is a list of steps written in YAML that calls functions, nodes and other flows in an
  order. You write `src/index.yml`; `fnet` builds it into the same kind of output a node has.

queries:
  # Questions
  - "What is a flow in Flownet?"
  - "What is a Flownet flow?"
  - "What does a flow look like?"
  - "What is fnet/flows.yaml?"
  - "What is src/index.yml in a flow project?"
  - "What is an fnet project?"

  # Noun/keyword phrases
  - "Flownet flow"
  - "Flow definition"
  - "flows.yaml example"
  - "main flow"

  # Imperative/task forms
  - "Show a minimal flow"
  - "Understand what a flow is"
  - "Learn how a flow is written"
---

# What is a flow?

A flow is a list of steps, written in YAML, that calls functions, nodes and other flows in an
order.

```yaml
# src/index.yml
main:
  params:
    - name
  steps:
    - greet:
        call: make-greeting
        args:
          name: v::name
        result: greeting
    - done:
        return: v::greeting
```

`main` is the flow that runs. Each step has a name and one action: here a call to a function
and a return.

The project file is `fnet.yml` and the command is `fnet`. A built flow is used like a built
node: as a library, from the command line, or from another flow.

## Related

- `what-is-a-node.md`
- `node-or-flow-which-one-do-i-make.md`
- `create-your-first-flow.md`
