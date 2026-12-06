---
tags:
  - flownet
  - project
  - core
  - structure

summary: |
  In a node project you write `src/index.js`, `fnode.yml` and `fnet/targets.yaml`. In a flow
  project you write `src/index.yml`, the functions and flows it calls in `src/`, and
  `fnet.yml`. Everything in `.workspace/` is generated.

queries:
  # Questions
  - "Which files of a Flownet project are mine?"
  - "What is the structure of a Flownet project?"
  - "What does a Flownet project look like?"
  - "Where does my code go in a Flownet project?"
  - "What is the fnet folder in a project?"
  - "Which files do I commit in a Flownet project?"

  # Noun/keyword phrases
  - "Flownet project structure"
  - "Project layout"
  - "src/index.js, fnode.yml, fnet/targets.yaml"
  - ".workspace in .gitignore"

  # Imperative/task forms
  - "Show the files of a new project"
  - "Understand the layout of a Flownet project"
  - "Find where my code goes"
---

# Which files of a Flownet project do I write?

A node project:

```text
hello/
|- src/index.js          your function
|- fnode.yml             the project file
|- fnet/targets.yaml     where it is published
'- .workspace/           generated
```

A flow project:

```text
hello-flow/
|- src/index.yml         your flow
|- src/                  the functions and flows it calls (<name>.js, <name>.yml)
|- fnet.yml              the project file; its targets: say where it is published
'- .workspace/           generated
```

A flow project made before 1.28.0 has its flow in `fnet/flows.yaml` and its targets in
`fnet/targets.yaml`. That layout keeps working; nothing has to be moved.

Commit everything except `.workspace/`. A new project already lists it in `.gitignore`.

## Related

- `what-is-the-workspace-folder.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `what-is-core-and-what-are-layers.md`
