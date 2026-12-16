---
tags:
  - flownet
  - node
  - flow
  - concept
  - design

summary: |
  Flownet is a Lego framework. A node is one piece with a contract, and its size, very small or
  very large, is not the measure: a piece that states itself well and does its one job without
  fault is how deterministic, faultless flows and nodes are built. So a small node is never
  merged away for its size, and a large one is not split for its size either. With Atom, a
  piece need not even go through npm.

queries:
  # Questions
  - "Why are some Flownet nodes so small?"
  - "Why does this tiny piece of code have a repository of its own?"
  - "Should I merge small nodes into one package?"
  - "Is a node with a few lines of code worth a project?"
  - "Why is Flownet split into so many small packages?"
  - "How small can a Flownet node be?"
  - "How large should a Flownet node be?"
  - "Should I split a large node into smaller ones?"
  - "What makes a good Flownet node?"
  - "Why not inline a small helper instead of making it a node?"
  - "Does every Flownet node have to be published to npm?"

  # Noun/keyword phrases
  - "Lego framework"
  - "small nodes"
  - "one piece one contract"
  - "deterministic building blocks"

  # Imperative/task forms
  - "Decide whether a piece should be its own node"
  - "Understand why Flownet keeps small pieces separate"
  - "Document a small node"

  # Symptoms
  - "this repository looks too small to exist"
  - "an agent proposed merging small nodes"
---

# Why are some Flownet nodes so small?

Because Flownet is a Lego framework. A node is a piece, and a flow is built from pieces. Some
pieces are very small, a few lines that answer one question, and that is on purpose. Others are
large. Size, small or large, is not what matters: **a piece that states itself well and does its
job without fault, whatever its size, is the way to deterministic and faultless flow and node
projects.**

## What a piece is worth

A piece is judged by its contract, not by its size:

- **One thing, the same way every time.** Its input and output are written down (the schema), and
  for the same input it gives the same output. A flow made of such pieces is deterministic.
- **Used where it is needed, as it is.** A flow, the CLI or another node composes the piece
  without knowing its inside. Changing the piece changes one place.
- **Built and checked on its own.** Each piece has its own build, tests and version, so a change
  to one piece is a small, visible step.

What hides a contract is a piece that does many things, not a piece that is large. A large node
that does one thing well is as good a piece as a small one.

## What follows from it

- **Do not merge or inline a node because it is small, and do not split one because it is
  large.** Ask what its contract is and who composes it, and whether it does its one job well.
- **Document the role, not the size.** A piece's `.justai` says what it does, its input and
  output, and which flows, nodes or CLI commands compose it.
- **Make a new piece when a step is one clear thing** that a flow, or more than one place,
  needs. A step that exists only inside one flow can stay a step of that flow.

## npm is one way, not the only one

A piece is published to npm today. When Atom is finished, a piece can be published into an Atom
and run from there, and some pieces will not need npm at all
(`publish-a-project-into-an-atom.md`).

## Related

- `what-is-a-node.md`
- `what-is-a-flow.md`
- `node-or-flow-which-one-do-i-make.md`
- `why-is-a-unit-of-software-built-as-a-flow-or-a-node.md`
