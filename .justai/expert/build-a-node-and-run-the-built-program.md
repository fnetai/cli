---
tags:
  - flownet
  - node
  - fnode
  - build

summary: |
  `fnode build` generates the Layers and builds the node into `.workspace/bun/dist/` (or
  `.workspace/<name>/dist/`): a library in ESM (and CommonJS when enabled) and a command line
  program. `fnode cli` runs the built program.

queries:
  # Questions
  - "How do I build a Flownet node?"
  - "What does fnode build produce?"
  - "What is the difference between fnode cli and fnode cli:dev?"
  - "How do I use a Flownet node as a library?"
  - "Where is the built output of a node?"

  # Noun/keyword phrases
  - "fnode build"
  - "fnode cli"
  - ".workspace/bun/dist"
  - "ESM and CommonJS output"

  # Imperative/task forms
  - "Build a node"
  - "Build a node and run it"
  - "Use a built node as a library"
  - "Find the build output of a node"

  # Symptoms
  - "fnode cli does not show my latest change"
---

# Build a node and run the built program

```bash
fnode build
fnode cli --name Ada
```

```text
{
  message: "Hello, Ada!",
}
```

| Command | Runs |
| --- | --- |
| `fnode cli:dev` | your source, no build needed |
| `fnode cli` | the built program; build first |

The build output is in `.workspace/bun/dist/` (or `.workspace/<name>/dist/`):

| Folder | Is |
| --- | --- |
| `default/esm`, `default/cjs` | the library |
| `cli/esm` | the command line program |
| `app/esm` | the app entry |

The library exports your function, so another project uses it as a normal package:

```js
import hello from "hello";
await hello({ name: "Ada" });   // { message: "Hello, Ada!" }
```

## Related

- `create-your-first-node.md`
- `what-is-the-workspace-folder.md`
- `serve-a-node-over-http.md`
