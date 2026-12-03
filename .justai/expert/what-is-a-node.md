---
tags:
  - flownet
  - node
  - fnode
  - concept

summary: |
  A node is one function with its input and output, kept in a project of its own. You write
  `src/index.js`; `fnode` builds it into a library and a command line program.

queries:
  # Questions
  - "What is a node in Flownet?"
  - "What is a Flownet node?"
  - "What does a node look like?"
  - "What is in src/index.js of a node?"
  - "What is an fnode project?"

  # Noun/keyword phrases
  - "Flownet node"
  - "Node definition"
  - "Node project"
  - "One default export function"

  # Imperative/task forms
  - "Show a minimal node"
  - "Understand what a node is"
  - "Learn what the Core of a node looks like"
---

# What is a node?

A node is one function, in a project of its own.

```js
// src/index.js
export default async ({ name = "world" } = {}) => {
  return { message: `Hello, ${name}!` };
};
```

One default export. It takes one object and returns a value. That is the whole Core of a node.

The project file is `fnode.yml` and the command is `fnode`. After `fnode build` the function
can be imported as a library, run from the command line, and called by a flow.

## Related

- `what-is-a-flow.md`
- `node-or-flow-which-one-do-i-make.md`
- `create-your-first-node.md`
