---
tags:
  - flownet
  - core
  - layers
  - why
  - agents

summary: |
  Because the Core is the only part that holds a decision of yours. For a node of three lines
  the CLI writes about a thousand lines of entry points and configuration, and none of them
  says anything the three lines and the project file did not already say. You take one step,
  Flownet takes the other nine.

queries:
  # Questions
  - "Why does Flownet ask me to write only the Core?"
  - "Why does the developer take one step and Flownet nine?"
  - "Why should I focus only on the Core?"
  - "How much of a Flownet project do I write myself?"
  - "How much code does Flownet generate for one function?"
  - "Why is writing only the Core better for an AI agent?"
  - "Why does Flownet say it handles the rest?"

  # Noun/keyword phrases
  - "Focus on the Core"
  - "Focus on the kernel"
  - "One step and nine steps"
  - "Written lines vs generated lines"
  - "Core outlives the Layers"
  - "Tokens and context of an agent"

  # Imperative/task forms
  - "Explain why I write only the Core"
  - "Understand what Flownet takes over from the developer"
  - "Compare what I write with what Flownet generates"

  # Symptoms
  - "Most of my time goes into setup and not into the logic"
  - "An agent spends its context on boilerplate"
---

# Why does Flownet ask me to write only the Core?

Because the Core is the only part that holds a decision of yours.

## One step and nine

A node that says hello, with the HTTP and MCP modes switched on, after a build:

| You write | The CLI writes |
| --- | --- |
| `src/index.js`, 3 lines | the library entry |
| `fnode.yml`, a few lines | the command line entry with its HTTP and MCP modes, about 300 lines |
| | the argument parser and the input validation |
| | `package.json` with exports, bin and scripts |
| | the bundler configuration |
| | the app entry and its page |
| | in all about 1,000 lines, before any dependency |

A flow of 9 lines of YAML comes out the same way.

## Why the nine are not yours

- **They hold no decision.** Each of those lines follows from the function and the project
  file. Writing them by hand adds nothing; it only adds places to be wrong.
- **Attention is the scarce thing.** For a person it is time. For an agent it is tokens and
  context: it reads and writes the Core, and the whole project fits in its view.
- **What you do not write, you do not maintain.** There is no build configuration of your own
  to repair when the tooling moves.
- **The Core lasts longer than the Layers.** How software is bundled, packaged and reached
  changes faster than what a function does. The function stays; the Layers are generated
  again with the tooling of the day.

## Related

- `why-templates-matter-for-ai-agents.md`
- `why-is-flownet-built-on-templates.md`
- `what-one-function-becomes-after-a-build.md`
- `who-is-flownet-for.md`
