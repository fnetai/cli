---
tags:
  - flownet
  - index
  - cli
  - getting-started
  - core
  - layers

summary: |
  The index for the Flownet CLI repo (`fnetai/cli`, package `@fnet/cli`) and the place where
  the first questions about Flownet are answered: what it is, why it exists, how to install it,
  how to make a first node and a first flow. Each line below names one document and the
  question it answers.

queries:
  - "What is the fnetai/cli repo?"
  - "Where do I start with Flownet?"
  - "Where is the Flownet getting started guide?"
  - "Which documents introduce Flownet?"
  - "Index of the Flownet CLI documents"
  - "Which version of the Flownet CLI do these documents describe?"
---

# Flownet CLI

`fnetai/cli` is the home of `@fnet/cli`: the five commands (`fnode`, `fnet`, `frun`, `fbin`,
`fservice`) that create, build, run and publish Flownet projects. It is also where Flownet
introduces itself.

Every example in these documents was run with the Flownet CLI 1.26.1, in projects made with
`fnode create` and `fnet create`.

## The first questions

| Document | Answers |
| --- | --- |
| `what-is-flownet.md` | what Flownet is, in one example |
| `core-and-layers-what-you-write-and-what-flownet-generates.md` | why it exists, what is yours and what is generated |
| `node-or-flow-which-project-to-make.md` | the two project types and when to use each |

## Getting started

| Document | Answers |
| --- | --- |
| `install-the-flownet-cli.md` | Homebrew, npm, Bun; what gets installed |
| `make-your-first-node.md` | one function as a library, a CLI, an HTTP endpoint, an MCP tool |
| `make-your-first-flow.md` | steps in YAML that call a function and a published node |
| `the-five-commands-fnode-fnet-frun-fbin-fservice.md` | which command to reach for |

## Elsewhere

- The syntax of project files (`s::`, `t::`, `g::`): the documents of `fnetai/yaml`.
- The `commands:` section and `frun`: the documents of `fnetai/shell-flow`.
