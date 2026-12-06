---
tags:
  - flownet
  - why
  - core
  - layers

summary: |
  Most of the work on a piece of software is not the problem it solves but the build, the
  packaging and the delivery around it, repeated in every project. Flownet does that part once,
  in the CLI, for every project.

queries:
  # Questions
  - "Why does Flownet exist?"
  - "What problem does Flownet solve?"
  - "What is the purpose of Flownet?"
  - "Why should I use Flownet?"
  - "What is the idea behind Flownet?"

  # Noun/keyword phrases
  - "Flownet purpose"
  - "Flownet benefits"
  - "Reason to use Flownet"

  # Imperative/task forms
  - "Explain why Flownet was made"
  - "Understand the problem Flownet solves"
  - "Learn why Core and Layers are separated"

  # Symptoms
  - "I set up the same build configuration in every project"
  - "Too much boilerplate around a small function"
---

# Why does Flownet exist?

Most of the work on a piece of software is not the problem it solves. It is the build
configuration, the bundling, the entry points, the packaging, the publish step. That work is
nearly the same in every project, and it is still done again in every project.

Flownet takes that part over. It is written once, in the CLI, and generated for every project.

Two things follow:

- You spend your time on the logic.
- Every project has the same shape. New tooling reaches all of them when the CLI is updated;
  nothing is copied from project to project.

## Related

- `why-is-a-unit-of-software-built-as-a-flow-or-a-node.md`
- `what-is-core-and-what-are-layers.md`
- `who-is-flownet-for.md`
