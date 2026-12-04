---
tags:
  - flownet
  - cli
  - workspace
  - passthrough

summary: |
  `fnode` and `fnet` pass tools through to the generated workspace: `fnode npm ls` runs
  `npm ls` inside `.workspace/`. You do not `cd` into the workspace.

queries:
  # Questions
  - "How do I run npm inside a Flownet project?"
  - "How do I run a script in the workspace?"
  - "Should I cd into .workspace?"
  - "Where is node_modules in a Flownet project?"

  # Noun/keyword phrases
  - "fnode npm"
  - "fnode node"
  - "fnode bun"
  - "Passthrough commands"
  - "fnode npm ls"

  # Imperative/task forms
  - "Run a script in the workspace"
  - "Run npm inside .workspace without cd"
  - "List the dependencies of a project"

  # Symptoms
  - "There is no node_modules in my project folder"
---

# Run npm, node or bun inside a project

The dependencies and the build of a project live in `.workspace/`. To run a tool there, put
`fnode` or `fnet` in front of it:

```bash
fnode npm ls              # npm, run inside .workspace/
fnode node script.js      # node, same place
fnode bun --version
```

In a flow project use `fnet` the same way. You do not `cd` into `.workspace/`.

The arguments go to the tool as you typed them, and the command ends with the exit code of the
tool, so `fnode npm test && fnode npm publish` stops when the tests fail. The same holds for
`cli`, `serve`, `compile` and the other commands that run the built program.

Before 1.28.0 these commands always ended with `0`, and an argument with a space reached the
tool inside double quotes.

## Related

- `what-is-the-workspace-folder.md`
- `what-is-fnode.md`
