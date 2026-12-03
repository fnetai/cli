---
tags:
  - flownet
  - flow
  - fnet
  - getting-started

summary: |
  `fnet create --name hello-flow` makes a flow project with a `main` flow in
  `fnet/flows.yaml` that returns `Hello World!`. `fnet build` builds it and `fnet cli` runs
  it.

queries:
  # Questions
  - "How do I create my first Flownet flow?"
  - "What does fnet create generate?"
  - "How do I run a Flownet flow?"
  - "What is the main flow?"

  # Noun/keyword phrases
  - "fnet create"
  - "Flownet flow hello world"
  - "fnet create --name hello-flow"
  - "fnet cli"
  - "fnet build"
  - "Getting started with a flow"

  # Imperative/task forms
  - "Create a flow project"
  - "Start a new flow project"
  - "Run a flow from the command line"
  - "Understand the main flow"
---

# Create your first flow

```bash
fnet create --name hello-flow
```

The new project has one flow:

```yaml
# fnet/flows.yaml
main:
  steps:
    - hello-world:
        return: Hello World!
```

```bash
fnet cli
# Hello World!
```

`main` is the flow that runs. `steps` is a list; each step has a name (`hello-world`) and one
action (`return`).

After a change to the flow, build and run:

```bash
fnet build
fnet cli
```

## Related

- `call-a-function-from-a-flow.md`
- `what-is-a-flow.md`
- `which-files-of-a-flownet-project-do-i-write.md`
