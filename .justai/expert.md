---
tags:
  - flownet
  - index
  - cli
  - getting-started

summary: |
  The index for the Flownet CLI repo (`fnetai/cli`, package `@fnet/cli`) and the place where
  the first questions about Flownet are answered. Every document is short and answers one
  question. Each line below names one document and its question.

queries:
  - "What is the fnetai/cli repo?"
  - "Where do I start with Flownet?"
  - "Where is the Flownet getting started guide?"
  - "Which documents introduce Flownet?"
  - "Index of the Flownet CLI documents"
---

# Flownet CLI

`fnetai/cli` is the home of `@fnet/cli`, the tool Flownet is used through. It is also where
Flownet introduces itself.

Every document here is short and answers one question. The examples were run with the Flownet
CLI 1.26.1, in projects made with `fnode create` and `fnet create`.

## What Flownet is

| Document | Question |
| --- | --- |
| `what-is-flownet.md` | What is Flownet? |
| `what-is-core-and-what-are-layers.md` | What is Core, what are Layers? |
| `why-does-flownet-exist.md` | Why does it exist? |
| `who-is-flownet-for.md` | Who is it for? Why agents? |
| `what-one-function-becomes-after-a-build.md` | What do I get from one function? |
| `is-flownet-built-with-flownet.md` | Is Flownet built with Flownet? |
| `what-does-fnet-mean.md` | What does `fnet` mean? |

## Nodes and flows

| Document | Question |
| --- | --- |
| `what-is-a-node.md` | What is a node? |
| `what-is-a-flow.md` | What is a flow? |
| `node-or-flow-which-one-do-i-make.md` | Which one do I make? |
| `which-runtimes-does-flownet-support.md` | Which runtimes? |

## The CLI

| Document | Question |
| --- | --- |
| `what-is-the-flownet-cli.md` | What is the Flownet CLI? |
| `which-commands-does-the-flownet-cli-install.md` | Which commands does it install? |
| `what-is-fnode.md` | What is `fnode`? |
| `what-is-fnet.md` | What is `fnet`? |
| `what-is-frun.md` | What is `frun`? |
| `what-is-fbin.md` | What is `fbin`? |
| `what-is-fservice.md` | What is `fservice`? |
| `install-the-flownet-cli.md` | How do I install it? |
| `check-and-update-the-flownet-cli.md` | Which version do I have, how do I update? |

## A project

| Document | Question |
| --- | --- |
| `which-files-of-a-flownet-project-do-i-write.md` | Which files are mine? |
| `what-is-the-workspace-folder.md` | What is `.workspace`? |
| `what-is-the-project-file-fnode-yml-or-fnet-yml.md` | What is the project file? |
| `run-npm-node-or-bun-inside-a-project.md` | How do I run a tool in the workspace? |

## The first node

| Document | Question |
| --- | --- |
| `create-your-first-node.md` | How do I create and run a node? |
| `build-a-node-and-run-the-built-program.md` | How do I build it? |
| `serve-a-node-over-http.md` | How do I serve it over HTTP? |
| `expose-a-node-as-an-mcp-tool.md` | How do I make it an MCP tool? |
| `compile-a-project-to-a-single-binary.md` | How do I make it a binary? |

## The first flow

| Document | Question |
| --- | --- |
| `create-your-first-flow.md` | How do I create and run a flow? |
| `call-a-function-from-a-flow.md` | How does a flow call a function? |
| `call-a-published-node-from-a-flow.md` | How does a flow call a published node? |
| `what-do-v-and-e-mean-in-a-flow.md` | What do `v::` and `e::` mean? |
| `get-a-bpmn-diagram-of-a-flow.md` | How do I get a diagram? |

## Elsewhere

- The syntax of project files (`s::`, `t::`, `g::`): the documents of `fnetai/yaml`.
- The `commands:` section and `frun`: the documents of `fnetai/shell-flow`.
