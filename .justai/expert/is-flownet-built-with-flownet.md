---
tags:
  - flownet
  - kernel
  - yaml
  - shell-flow

summary: |
  Yes. The CLI reads every project file through `@fnet/yaml` and runs every command group
  through `@fnet/shell-flow`, and both are ordinary Flownet nodes. What you make with Flownet is
  the same kind of thing Flownet is made of.

queries:
  # Questions
  - "Is Flownet built with Flownet?"
  - "What are the kernel nodes of Flownet?"
  - "Which nodes does the Flownet CLI itself use?"
  - "Are @fnet/yaml and @fnet/shell-flow Flownet nodes?"

  # Noun/keyword phrases
  - "Kernel nodes"
  - "Flownet self-hosting"
  - "@fnet/yaml and @fnet/shell-flow inside the CLI"

  # Imperative/task forms
  - "Name the nodes the CLI runs on"
  - "Understand what the CLI is made of"
  - "Learn which nodes are the kernel of Flownet"
---

# Is Flownet built with Flownet?

Yes.

- The CLI reads every project file through `@fnet/yaml`.
- The CLI runs every command group through `@fnet/shell-flow`.

Both are ordinary nodes: one function in `src/index.js`, built with `fnode`, published on npm.
The expert that returns this document is a flow served in MCP mode.

A node you publish can be used the same way: by another node, by a flow, or by the tooling.

## Related

- `what-is-a-node.md`
- `what-is-frun.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
