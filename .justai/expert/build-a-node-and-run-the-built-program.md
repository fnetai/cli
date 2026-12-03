---
tags:
  - flownet
  - node
  - fnode
  - build

summary: |
  `fnode build` generates the Layers and builds the node into `.workspace/dist/`: a library
  in ESM and CommonJS and a command line program. `fnode cli` runs the built program.

queries:
  - "How do I build a Flownet node?"
  - "fnode build"
  - "What does fnode build produce?"
  - "What is the difference between fnode cli and fnode cli:dev?"
  - "How do I use a Flownet node as a library?"
  - "Where is the built output of a node?"
  - "fnode cli"
  - ".workspace/dist"
  - "ESM and CommonJS output"
  - "Build a node"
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

The build output is in `.workspace/dist/`:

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
