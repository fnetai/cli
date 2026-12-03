---
tags:
  - flownet
  - core
  - layers
  - workspace
  - why

summary: |
  The idea behind Flownet. Core is what you write: the function, the flow, the project file.
  Layers are what surrounds it: entry points, build, package, delivery. Flownet generates the
  Layers into `.workspace/` on every build, so the work that repeats in every project is done
  once, in the CLI, and not again by each developer or agent.

queries:
  - "Why does Flownet exist?"
  - "What problem does Flownet solve?"
  - "What is Core vs Layers?"
  - "What do I write and what does Flownet generate?"
  - "What is the .workspace folder?"
  - "Can I edit files in .workspace?"
  - "Should I commit .workspace?"
  - "Which files of a Flownet project are mine?"
  - "Why should an AI agent use Flownet?"
  - "How do I get new build tooling into all my Flownet projects?"
  - "My change in .workspace disappeared after a build"
---

# Core and Layers: what you write and what Flownet generates

## The problem

Most of the work on a piece of software is not the problem it solves. It is the build
configuration, the bundling, the entry points, the packaging, the publish step. That work is
nearly the same in every project, and it is still done again in every project.

Flownet separates the two and takes the second one over.

- **Core**: your logic and its inputs and outputs.
- **Layers**: everything around it, generated and kept up to date by the CLI.

## What is yours, what is generated

A node project after `fnode create --name hello`:

```text
hello/
|- src/index.js          Core: your function
|- fnode.yml             Core: the project file
|- fnet/targets.yaml     Core: where it is published
'- .workspace/           Layers: generated, not committed
   |- src/default/       the library entry, re-exports your function
   |- src/cli/           the command line entry and its modes
   |- src/app/           the app entry
   |- package.json       name, exports, bin, scripts, dependencies
   |- rollup.config.mjs  the build
   |- dist/              the built output
   '- node_modules/
```

A flow project has `fnet.yml` and `fnet/flows.yaml` in place of `fnode.yml`, and `src/` holds
the functions the flow calls.

| You do | Flownet does |
| --- | --- |
| write the function or the flow | generate the entry points around it |
| name the project and switch features on | write `package.json` and the build configuration |
| import what you need | find the imports and add them as dependencies |
| say where to publish | build, version and publish |

## Rules that follow

- Do not edit `.workspace/`. It is written again by `fnode build` and `fnet build`; a change
  made there is lost.
- Do not commit `.workspace/`. A new project lists it in `.gitignore`.
- To change what is generated, change the project file (features, tags), not the output.
- New tooling arrives with the CLI. Update `@fnet/cli`, build again, and every project gets
  the new Layers. Nothing is copied from project to project.

## Why this matters more with AI agents

An agent can write a bundler configuration, a package file and a publish script. Doing so for
every tool it makes costs work each time and gives a slightly different result each time.

With Flownet the agent writes the Core and declares the rest. The repeated part is done by the
CLI, the same way in every project, so any project an agent opens has a shape it already knows:
the function is in `src/`, the project is described in one YAML file, the commands are listed
by `frun --list`.

## Related

- `what-is-flownet.md`: the short answer
- `make-your-first-node.md`: see the Layers appear for one function
- `node-or-flow-which-project-to-make.md`: the two kinds of Core
