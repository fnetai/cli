---
tags:
  - flownet
  - node
  - fnode
  - getting-started

summary: |
  `fnode create --name hello` makes a node project. Write one function in `src/index.js` and
  run it with `fnode cli:dev --name Ada`; command line flags arrive as the function's input
  object.

queries:
  - "How do I create my first Flownet node?"
  - "How do I start a new Flownet project?"
  - "fnode create"
  - "Flownet hello world"
  - "What does fnode create generate?"
  - "How do I pass arguments to a Flownet node?"
  - "How do I run a node without building it every time?"
  - "fnode create --name hello"
  - "fnode cli:dev"
  - "Create a node project"
  - "Getting started with a node"
  - "--vscode false"
  - "VS Code opens when I create a project"
---

# Create your first node

```bash
fnode create --name hello
```

This writes the project, builds it once and initialises a git repository. Add
`--vscode false` if it should not open VS Code.

Write the function:

```js
// src/index.js
export default async ({ name = "world" } = {}) => {
  return { message: `Hello, ${name}!` };
};
```

Run it:

```bash
fnode cli:dev --name Ada
```

```text
{
  message: "Hello, Ada!",
}
```

`--name Ada` arrives as `{ name: "Ada" }`. `fnode cli:dev` runs your source directly, so there
is no build step while you edit.

## Related

- `build-a-node-and-run-the-built-program.md`
- `which-files-of-a-flownet-project-do-i-write.md`
- `what-is-a-node.md`
