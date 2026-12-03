---
tags:
  - flownet
  - node
  - layers
  - example

summary: |
  One function in `src/index.js` becomes, after `fnode build`, a library, a command line
  program, an HTTP endpoint and an MCP tool. The function is the same in all four; the rest is
  generated.

queries:
  # Questions
  - "What can I build with Flownet?"
  - "What does a Flownet node become after a build?"
  - "What does Flownet generate from one function?"

  # Noun/keyword phrases
  - "Flownet example"
  - "Library, CLI, HTTP and MCP from one function"
  - "Flownet outputs"
  - "Flownet demo"
  - "One function, many entry points"

  # Imperative/task forms
  - "Show me what Flownet does"
  - "See what Flownet makes from one function"
  - "Understand the outputs of a build"
---

# What one function becomes after a build

You write:

```js
// src/index.js
export default async ({ name = "world" } = {}) => {
  return { message: `Hello, ${name}!` };
};
```

After `fnode build` the same function is:

| What | How you reach it |
| --- | --- |
| a library (ESM and CommonJS) | `import hello from "hello"` |
| a command line program | `fnode cli --name Ada` prints `{ message: "Hello, Ada!" }` |
| an HTTP endpoint | `POST /hello` with `{"name":"Ada"}` answers `{"message":"Hello, Ada!"}` |
| an MCP tool | an AI assistant sees a tool named `hello` and calls it |

The library and the command line program are there by default. HTTP and MCP are switched on
with a line each in the project file.

## Related

- `create-your-first-node.md`
- `serve-a-node-over-http.md`
- `expose-a-node-as-an-mcp-tool.md`
