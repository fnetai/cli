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
  # Questions
  - "How do I create my first Flownet node?"
  - "How do I start a new Flownet project?"
  - "What does fnode create generate?"
  - "How do I pass arguments to a Flownet node?"
  - "How do I run a node without building it every time?"

  # Noun/keyword phrases
  - "fnode create"
  - "Flownet hello world"
  - "fnode create --name hello"
  - "fnode cli:dev"
  - "Getting started with a node"
  - "--vscode false"

  # Imperative/task forms
  - "Create a node project"
  - "Start a new node project"
  - "Run a node from source"
  - "Pass command line arguments to a node"

  # Symptoms
  - "VS Code opens when I create a project"
---

# Create your first node

```bash
fnode create --name hello
```

This writes the project, builds it once and initialises a git repository. In a terminal it
then opens VS Code; `--no-vscode` (or `--vscode false`) turns that off. Run by a script or
an agent, it opens nothing.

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
- `what-does-create-write-into-a-new-project.md`
- `which-files-of-a-flownet-project-do-i-write.md`
- `what-is-a-node.md`
