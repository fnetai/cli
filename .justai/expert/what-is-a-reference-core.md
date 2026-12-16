---
tags:
  - flownet
  - core
  - runtimes
  - portability
  - concept

summary: |
  A reference core is a Core on its own, without Layers: the function or the flow, and
  nothing else. Because it is small and holds only the logic, it can be rewritten in another
  language in one sitting. The Layers for that language are not translated; they come from
  that language's templates.

queries:
  # Questions
  - "What is a reference core?"
  - "What is a reference kernel?"
  - "How do I move a Flownet node to another language?"
  - "Why is a Core easy to port to another language?"
  - "Do I have to translate the whole project to switch language?"
  - "Can the same node exist in JavaScript and in Python?"
  - "Does Flownet support Rust?"
  - "Can a flow be built as Python?"
  - "Can a Bun flow use a Rust node?"

  # Noun/keyword phrases
  - "Reference core"
  - "Reference kernel"
  - "Language portability"
  - "Port a node to Python"
  - "Core without Layers"
  - "Switch framework"
  - "Rust runtime"

  # Imperative/task forms
  - "Explain what a reference core is"
  - "Move a node from JavaScript to Python"
  - "Understand why Core and Layers make a language switch cheap"
  - "Check which languages a node can be written in"

  # Symptoms
  - "I would have to rewrite the server, the packaging and the build to change language"
---

# What is a reference core?

A reference core is the Core on its own: the function, or the flow, without any Layers.

## Why it matters

Take a tool whose idea is one line and whose project is 500 lines: the other 499 are entry
points, a server, packaging and delivery. To move that project to another language, all 500
lines are translated.

In Flownet the 499 lines are not in the project. They are generated. So to move a node to
another language:

1. rewrite the Core in that language, a function,
2. switch the runtime in the project file,
3. build. The Layers come from the templates of that language.

The Core is small and has no framework in it. A person or a model translates it in one
sitting, with the original beside it as the reference.

## What exists today

| Project | Can be written in |
| --- | --- |
| node (`fnode`) | JavaScript (runtime `bun`, or the deprecated `node`), Python (runtime `python`), Rust (runtime `rust`, since 1.47.0) |
| flow (`fnet`) | YAML, built to JavaScript (runtime `bun`, or the deprecated `node`); `rust` is refused |

A language becomes available to nodes when its templates exist in the CLI. The Layers each
runtime generates today are not the same yet: a Rust node has the command line program
(flags from `input:`, pipeline mode) but not the HTTP or MCP modes; see `reference/rust.md`.

One node can hold a JavaScript Core and a Python Core side by side; see
`keep-a-javascript-and-a-python-core-in-one-node.md`.

## Runtimes do not mix

Each runtime is a space of its own. A Bun flow cannot import a Rust or a Python node, and a
Rust node cannot import a Bun one. The only bridge is a process: the node is built into a
binary (beforehand, or by the build) and the other side runs that binary. Without that, a
Core is used only inside its own runtime.

## Related

- `what-is-core-and-what-are-layers.md`
- `why-is-flownet-built-on-templates.md`
- `which-runtimes-does-flownet-support.md`
