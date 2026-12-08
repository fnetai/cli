---
tags:
  - flownet
  - runtime
  - node
  - bun
  - python

summary: |
  A node project runs on `node` (the default), `bun` or `python`. A flow project runs on
  `node` (the default) or `bun`. The runtime is chosen when the project is created and is
  written in the project file.

queries:
  # Questions
  - "Which runtimes does Flownet support?"
  - "Can I write a Flownet node in Python?"
  - "Does Flownet support Bun?"
  - "How do I choose the runtime of a Flownet project?"
  - "Where is the runtime of a project set?"

  # Noun/keyword phrases
  - "Flownet runtimes"
  - "--runtime bun"
  - "Does a bun build write CommonJS?"
  - "Cannot require a package built with the bun runtime"
  - "exports has no require entry"
  - "--runtime python"
  - "s::runtime.type"

  # Imperative/task forms
  - "Create a node with the Bun runtime"
  - "Choose the runtime of a project"
  - "Learn which runtimes a node can use"
---

# Which runtimes does Flownet support?

| Project | Runtimes |
| --- | --- |
| node (`fnode`) | `node` (default), `bun`, `python` |
| flow (`fnet`) | `node` (default), `bun` |

Choose it when you create the project:

```bash
fnode create --name hello --runtime bun
```

It is written in the project file:

```yaml
features:
  s::runtime.type: bun
```

## What a node and a bun build give

The same project gives the same library and program under both, and types that say the
same. Three things differ in the package:

| | node runtime | bun runtime |
| --- | --- | --- |
| The library | ES module and CommonJS (`dist/default/esm`, `dist/default/cjs`) | ES module only |
| `exports` in package.json | `import` and `require` | `import` only |
| Types (`dts: true`) | one file | the entry and the declarations it reaches, in their folders |

A package built with the bun runtime is loaded with `import`. Its package.json names only
what the build wrote; up to 1.28.0 it also named a CommonJS file and a types file that were
not there (fnetai/cli#92, #48).

## Related

- `how-does-a-node-give-its-types-to-typescript.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `keep-a-javascript-and-a-python-core-in-one-node.md`
- `what-is-a-reference-core.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `create-your-first-node.md`
