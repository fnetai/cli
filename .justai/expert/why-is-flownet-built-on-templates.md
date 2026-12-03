---
tags:
  - flownet
  - templates
  - layers
  - why
  - concept

summary: |
  Everything around a function (entry points, build, package, delivery) follows from the
  function and a few declared choices. What follows from something else can be computed
  instead of written. Flownet's templates are that computation: the know-how of the
  surrounding work, written once in the CLI and applied to every project on every build.

queries:
  # Questions
  - "Why is Flownet built on templates?"
  - "Why is Flownet built on templating?"
  - "Why does Flownet generate code from templates?"
  - "What is the idea behind the templating system of Flownet?"
  - "What is the critical idea of Flownet?"
  - "Where does the generated code of a Flownet project come from?"
  - "Why do all Flownet nodes have the same shape?"

  # Noun/keyword phrases
  - "Templating system"
  - "Flownet templates"
  - "Template-based generation"
  - "Know-how written once"
  - "Layers as a function of the Core"
  - "Same shape for every node"

  # Imperative/task forms
  - "Explain why Flownet is built on templates"
  - "Understand the templating idea of Flownet"
  - "Learn what the templates of the CLI are for"

  # Symptoms
  - "Every project of mine solves packaging and delivery in a different way"
---

# Why is Flownet built on templates?

Because the work around a function is know-how, not a decision, and know-how can be written
once.

## What is yours and what follows

| Yours: a decision | Follows from it |
| --- | --- |
| what the function does | the library entry that exports it |
| what it takes as input | the argument parser, the validation, the HTTP body, the MCP tool schema |
| which features are on | the command line entry, the server, the app page |
| the name and where it is published | `package.json`, the bundler configuration, the publish step |

Nothing in the right column tells anyone something new. It can be computed from the left
column. A template is that computation, written down.

## A template is know-how, written once

How to bundle a library, how to parse arguments from a schema, how to serve a function over
HTTP, how to speak MCP: this is the same in every project. The CLI holds it as templates and
fills them in for each project on every build.

So:

- **You need to know only your problem.** The rest is known by the templates.
- **Every project gets the best current answer**, not the one its author had time for.
- **Every node has the same shape.** Any flow can call any node, any node can be served or
  compiled the same way, and what you learn in one project holds in all of them.
- **An improvement is made in one place** and reaches every project at its next build.

## A flow goes one step further

In a flow project even the Core is not code. You describe the steps in `fnet/flows.yaml`, and
the JavaScript that runs them is generated from templates too.

## Related

- `why-templates-matter-for-ai-agents.md`
- `why-does-flownet-ask-me-to-write-only-the-core.md`
- `is-flownet-a-scaffolding-tool.md`
- `what-is-core-and-what-are-layers.md`
- `why-does-flownet-exist.md`
