---
tags:
  - flownet
  - node
  - flow
  - fnode
  - fnet
  - project-type

summary: |
  Flownet has two project types. A node is one function: `fnode create`, project file
  `fnode.yml`. A flow is a list of steps in YAML that calls functions, nodes and other flows:
  `fnet create`, project file `fnet.yml`. Both get the same generated Layers. Make a node for a
  capability, a flow when several capabilities have to run in an order.

queries:
  - "What is a node in Flownet?"
  - "What is a flow in Flownet?"
  - "What is the difference between fnode and fnet?"
  - "Should I make a node or a flow?"
  - "Node vs flow"
  - "fnode.yml or fnet.yml?"
  - "Which runtimes does Flownet support?"
  - "Can I write a Flownet node in Python?"
  - "Can a flow call a node?"
  - "When do I need a flow instead of a function?"
---

# Node or flow: which project to make

## The two project types

| | Node | Flow |
| --- | --- | --- |
| What it is | one function | steps that call functions, nodes and flows |
| You write | `src/index.js` | `fnet/flows.yaml`, and the functions it calls in `src/` |
| Project file | `fnode.yml` | `fnet.yml` |
| Created with | `fnode create --name <name>` | `fnet create --name <name>` |
| Built with | `fnode build` | `fnet build` |
| Run with | `fnode cli` | `fnet cli` |
| Runtimes | `node` (default), `bun`, `python` | `node` (default), `bun` |

Choose the runtime at creation: `fnode create --name hello --runtime bun`.

## A node

```js
// src/index.js
export default async ({ name = "world" } = {}) => {
  return { message: `Hello, ${name}!` };
};
```

One default export. It takes one object and returns a value.

## A flow

```yaml
# fnet/flows.yaml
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

`main` is the entry flow. `call: make-greeting` runs the function in `src/make-greeting.js`,
which has the same shape as a node: one default export that takes one object.

## Which one

- One capability with a clear input and output: a **node**.
- Several capabilities in an order, with branches, loops or error handling between them: a
  **flow**.
- Not sure: start with a node. A flow can call it later.

A flow does not replace nodes; it composes them. The logic stays in functions, the order of
things is written in YAML.

## What they share

Both project types get the same Layers: a library build, a command line entry with its modes
(HTTP, MCP and others), a `commands:` section run by `frun`, and publish targets in
`fnet/targets.yaml`. What you learn in one applies to the other.

## Related

- `make-your-first-node.md`
- `make-your-first-flow.md`
- `core-and-layers-what-you-write-and-what-flownet-generates.md`
