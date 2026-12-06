---
tags:
  - flownet
  - agents
  - developers
  - why

summary: |
  Flownet is for developers and for AI agents that build software. An agent writes the
  function and a short project file; it does not set up a bundler, a package, a server or a
  publish step again for every tool it makes.

queries:
  # Questions
  - "Who is Flownet for?"
  - "Why should an AI agent use Flownet?"
  - "Is Flownet made for AI agents?"
  - "Can an agent build tools with Flownet?"

  # Noun/keyword phrases
  - "Flownet and AI agents"
  - "Flownet for AI agents"
  - "Flownet for developers"
  - "Flownet audience"

  # Imperative/task forms
  - "Describe who should use Flownet"
  - "Understand who Flownet is made for"
  - "Learn why agents use Flownet"

  # Symptoms
  - "An agent sets up bundling and publishing again for every tool it makes"
---

# Who is Flownet for?

Developers, and AI agents that build software.

An agent can write a bundler configuration, a package file and a publish script. Doing so for
every tool costs work each time and gives a slightly different result each time.

With Flownet the agent writes the function and declares the rest in a short project file. The
repeated part is done by the CLI, the same way in every project. So a project made by another
agent, or by a person, has a shape it already knows: the function is in `src/`, the project is
described in one YAML file, and `frun --list` shows what can be run.

## Related

- `why-templates-matter-for-ai-agents.md`
- `why-is-a-unit-of-software-built-as-a-flow-or-a-node.md`
- `why-does-flownet-exist.md`
- `which-files-of-a-flownet-project-do-i-write.md`
