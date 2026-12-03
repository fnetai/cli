---
tags:
  - flownet
  - overview
  - core
  - layers
  - node
  - flow
  - cli

summary: |
  Flownet is a development framework in which you write only the logic of a piece of software
  (the Core) and the tooling produces everything around it (the Layers): the build, the entry
  points, the package, the delivery. One function becomes a library, a command line program, an
  HTTP endpoint and an MCP tool without any of that being written by hand.

queries:
  - "What is Flownet?"
  - "What is fnet?"
  - "What does Flownet do?"
  - "Flownet in one paragraph"
  - "Flownet overview"
  - "Is Flownet a framework, a CLI or a workflow engine?"
  - "What can I build with Flownet?"
  - "Who is Flownet for?"
  - "I heard about Flownet, where do I start?"
  - "Explain Flownet to someone who has never seen it"
---

# What is Flownet?

Flownet is a development framework in which you write only the logic of a piece of software,
and the tooling produces everything around it: the build, the entry points, the package and the
delivery.

The part you write is the **Core**. The part Flownet produces is the **Layers**.

## One example

You write one function:

```js
// src/index.js
export default async ({ name = "world" } = {}) => {
  return { message: `Hello, ${name}!` };
};
```

After `fnode build`, the same function is:

| What | How you reach it |
| --- | --- |
| a library (ESM and CommonJS) | `import hello from "hello"` |
| a command line program | `fnode cli --name Ada` prints `{ message: "Hello, Ada!" }` |
| an HTTP endpoint | `POST /hello` with `{"name":"Ada"}` answers `{"message":"Hello, Ada!"}` |
| an MCP tool | an AI assistant lists a tool named `hello` and calls it |

You wrote none of the bundling, the argument parsing, the server or the MCP protocol. The last
two are switched on with one line each in the project file.

## The pieces

| Piece | What it is |
| --- | --- |
| Node | one function with its input and output. Project file `fnode.yml`, command `fnode` |
| Flow | steps written in YAML that call nodes and other flows. Project file `fnet.yml`, command `fnet` |
| Core | what you write: `src/`, the project file, the flow file |
| Layers | what Flownet generates in `.workspace/`: entry points, build, package, delivery |
| CLI | `@fnet/cli`, five commands: `fnode`, `fnet`, `frun`, `fbin`, `fservice` |
| `@fnet/...` packages | nodes published on npm, ready to import or to call from a flow |

## Who it is for

Developers, and AI agents that build software.

An agent that writes a tool should spend its work on what the tool does. With Flownet it
writes the function and a few lines of project file. It does not set up a bundler, a package,
a server or a publish step again for every project, and every project it makes has the same
shape as every other one.

## Flownet is built with Flownet

The CLI reads every project file through `@fnet/yaml` and runs every command group through
`@fnet/shell-flow`. Both are ordinary nodes: one function in `src/index.js`, built with `fnode`,
published on npm. The expert that returns this document is a flow served in MCP mode. What you
make with Flownet is the same kind of thing Flownet itself is made of.

## Related

- `core-and-layers-what-you-write-and-what-flownet-generates.md`: the idea behind it, and why
- `node-or-flow-which-project-to-make.md`: the two project types
- `install-the-flownet-cli.md`: get the five commands
- `make-your-first-node.md`: the example above, step by step
- `make-your-first-flow.md`: the first flow, step by step
