---
tags:
  - flownet
  - overview
  - core
  - layers

summary: |
  Flownet is a development framework in which you write only the logic of a piece of software
  (the Core) and the tooling produces everything around it (the Layers): the build, the entry
  points, the package, the delivery.

queries:
  # Questions
  - "What is Flownet?"
  - "What does Flownet do?"
  - "Is Flownet a framework?"

  # Noun/keyword phrases
  - "Flownet in one sentence"
  - "Flownet overview"
  - "Flownet"
  - "Flownet framework"
  - "Flownet definition"

  # Imperative/task forms
  - "Explain Flownet to someone who has never seen it"
  - "Describe Flownet briefly"
  - "Understand what Flownet is"
  - "Learn the basic idea of Flownet"

  # Symptoms
  - "I have never heard of Flownet"
---

# What is Flownet?

Flownet is a development framework in which you write only the logic of a piece of software,
and the tooling produces everything around it: the build, the entry points, the package and the
delivery.

The part you write is the **Core**. The part Flownet produces is the **Layers**.

In practice: you write one function, run one build command, and the function is a library, a
command line program, an HTTP endpoint and an MCP tool. You wrote none of those four.

You work with it through a command line tool, the Flownet CLI.

## Related

- `what-is-core-and-what-are-layers.md`
- `why-does-flownet-exist.md`
- `what-one-function-becomes-after-a-build.md`
- `what-is-the-flownet-cli.md`
