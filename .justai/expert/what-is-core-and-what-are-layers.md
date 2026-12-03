---
tags:
  - flownet
  - core
  - layers
  - concept

summary: |
  Core is what you write: a function, a flow, a short project file. Layers are what surrounds
  it: entry points, build, package, delivery. Flownet generates the Layers; you never write
  them.

queries:
  # Questions
  - "What is Core vs Layers?"
  - "What is the Core in Flownet?"
  - "What are the Layers in Flownet?"
  - "What do I write and what does Flownet generate?"

  # Noun/keyword phrases
  - "Core and Layers explained"
  - "Core vs Layers"
  - "Core and Layers definition"
  - "Which part of a project is generated"
  - "Layers: entry points, build, package, delivery"

  # Imperative/task forms
  - "Explain Core and Layers"
  - "Understand what I write and what is generated"
  - "Learn the idea of Core and Layers"
---

# What is Core and what are Layers?

**Core** is what you write:

- the function (`src/index.js`), or the flow (`fnet/flows.yaml`) and the functions it calls
- a short project file (`fnode.yml` or `fnet.yml`)

**Layers** are everything around the Core:

- the entry points: library, command line, app
- the build
- the package: name, exports, dependencies
- the delivery: publishing, binaries, services

Flownet generates the Layers from the Core on every build. You change them by changing the
project file, never by editing the generated files.

## Related

- `which-files-of-a-flownet-project-do-i-write.md`
- `what-is-the-workspace-folder.md`
- `why-does-flownet-exist.md`
