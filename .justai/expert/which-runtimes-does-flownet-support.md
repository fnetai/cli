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

## Related

- `keep-a-javascript-and-a-python-core-in-one-node.md`
- `what-is-a-reference-core.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `create-your-first-node.md`
