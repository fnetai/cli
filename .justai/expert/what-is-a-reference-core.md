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
  - "Can the same node exist in JavaScript and in Rust?"
  - "Does Flownet support Rust?"
  - "Can a Bun flow use a Rust node?"

  # Noun/keyword phrases
  - "Reference core"
  - "Reference kernel"
  - "Language portability"
  - "Port a node to Rust"
  - "Core without Layers"
  - "Switch framework"
  - "Rust runtime"

  # Imperative/task forms
  - "Explain what a reference core is"
  - "Move a node from JavaScript to Rust"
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
| node (`fnode`) | JavaScript (runtime `bun`, or the deprecated `node`), Rust (runtime `rust`, since 1.47.0) |
| flow (`fnet`) | YAML, built to JavaScript (runtime `bun`, or the deprecated `node`) or Rust (runtime `rust`) |

A language becomes available to nodes and flows when its templates exist in the CLI; see
`reference/rust.md` and `reference/runtime-feature-matrix.md` for what each runtime supports.

## Runtimes do not mix

Each runtime is a space of its own. A Bun flow cannot import a Rust node, and a
Rust node cannot import a Bun one. The only bridge is a process: the node is built into a
binary (beforehand, or by the build) and the other side runs that binary. Without that, a
Core is used only inside its own runtime.

## Related

- `what-is-core-and-what-are-layers.md`
- `why-is-flownet-built-on-templates.md`
- `which-runtimes-does-flownet-support.md`
