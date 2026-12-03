---
tags:
  - flownet
  - templates
  - agents
  - why
  - concept

summary: |
  A model writes differently every time; a template writes the same every time. Flownet gives
  the model the part that needs judgment, the Core, and takes away the part that needs only
  correctness. The result is deterministic Layers, a small surface to verify, a short way to
  a running and deployed result, fewer tokens, and a task small enough for small and local
  models.

queries:
  # Questions
  - "Why do templates matter for AI agents?"
  - "Why is templating critical in Flownet?"
  - "Why is determinism important in Flownet?"
  - "Why does an agent use fewer tokens with Flownet?"
  - "Can a small model build software with Flownet?"
  - "Can a local AI model build a Flownet node?"
  - "How much of an agent's output has to be reviewed in a Flownet project?"
  - "How fast does an agent get a running result with Flownet?"

  # Noun/keyword phrases
  - "Deterministic Layers"
  - "Determinism"
  - "Token cost of boilerplate"
  - "Small models"
  - "Local AI models"
  - "Verification surface"
  - "Time to a deployed result"
  - "AI economy of Flownet"

  # Imperative/task forms
  - "Explain why templating is critical for agents"
  - "Understand what Flownet takes away from the model"
  - "Reduce the tokens an agent spends on a tool"
  - "Build a tool with a small or local model"

  # Symptoms
  - "An agent writes the same server differently every time"
  - "I have to review hundreds of generated lines for a small tool"
  - "My local model cannot produce a whole working project"
---

# Why do templates matter for AI agents?

A model is not deterministic. Asked for the same server ten times, it writes ten versions:
none tested, some wrong, all to be reviewed. It also starts every session without the last
one. A template is the opposite: the same output every time, tested once, for everyone.

Flownet divides the work along that line.

| Part | Needs | Done by |
| --- | --- | --- |
| the Core: what the function does | judgment | the model, or a person |
| the Layers: entries, build, package, delivery | correctness | templates |

## What follows

- **Deterministic Layers.** The command line entry, the HTTP server and the MCP server of a
  node are the same as in every other node. They do not vary with the model, the prompt or
  the day.
- **A small surface to verify.** What has to be read and checked is the Core: a function and
  a short project file. The bottleneck of work with agents is verifying, not producing.
- **A short way to a result.** One function and one build command give a running program;
  publishing is one more command. Nothing around the function has to be designed first.
- **Fewer tokens.** The model reads and writes the Core only. The lines of the Layers cost it
  nothing, at every build and in every project.
- **Room for small and local models.** The task left to the model is small and well defined:
  one function, one short file. A model that could not produce a correct package, server and
  build setup can produce that.

## Related

- `why-is-flownet-built-on-templates.md`
- `why-does-flownet-ask-me-to-write-only-the-core.md`
- `who-is-flownet-for.md`
