<img src="https://raw.githubusercontent.com/fnetai/cli/main/assets/flownet-mark.svg" alt="Flownet" width="96" height="96">

# Flownet

**Write the Core. Flownet computes the rest.**

A unit of software has a part that holds a decision of yours, and a part that is the same for
everyone: the build, the entry points, the package, the server, the delivery. Flownet calls
the first the **Core** and the second the **Layers**. You write the Core; the Layers are
generated from templates on every build. One step is yours, the other nine are taken off you.

For a node of three lines the CLI writes about a thousand lines of entry points and
configuration, and none of them says anything the three lines and the project file did not
already say. When the templates get better, every project gets better at its next build.

<p>
  <a href="https://www.npmjs.com/package/@fnet/cli"><img src="https://img.shields.io/npm/v/@fnet/cli.svg" alt="npm version"></a>
  <a href="https://github.com/fnetai/cli/actions/workflows/regression.yml"><img src="https://github.com/fnetai/cli/actions/workflows/regression.yml/badge.svg" alt="regression"></a>
  <a href="https://www.npmjs.com/package/@fnet/cli"><img src="https://img.shields.io/npm/l/@fnet/cli.svg" alt="license"></a>
</p>

## What one function becomes

```js
// src/index.js
export default async ({ name = "world" } = {}) => ({ message: `Hello, ${name}!` });
```

After `fnode build` the same function is:

| What | How it is reached |
| --- | --- |
| a library (ESM and CommonJS) | `import hello from "hello"` |
| a command line program | `fnode cli --name Ada` |
| an HTTP endpoint | `POST /hello` with `{"name":"Ada"}` |
| an MCP tool | an AI assistant sees a tool named `hello` and calls it |
| a single native binary | `fnode compile` |

The library and the command line program are there by default; each of the others is one
line in the project file. You wrote none of them.

## Nodes and flows

**A node** is one function with its input and output schemas: the smallest unit, in
JavaScript (Bun or Node.js) or Rust.

**A flow** is a list of steps, written in YAML, that calls functions, nodes and other flows
in an order, branches, loops, waits, and shows forms to a person. It is built into the same
outputs a node has, and a flow project can also be an A2A agent whose skills are its flows.

```yaml
# src/index.yml
main:
  params:
    - name: world
  steps:
    - greet:
        call: greet              # src/greet.js
        args: { name: v::name }
        result: greeting
    - done:
        return: v::greeting
```

A flow is the index of a unit of software: someone who reads it, a developer or an agent,
sees the whole at once and knows where each part lives. Fast understanding, right operation.

**Every flow is also a diagram.** `fnet build --bpmn` writes it as BPMN 2.0, the notation
processes are already drawn in: an arrow is `next`, a gateway is a condition, a user task is
a form. Every construct of a flow has its counterpart there, so that the other way, a flow
from a diagram, can follow: a process someone drew is then a flow that runs.

## A flow can meet a person

A `form:` step shows a screen and waits for its answer; what happens next is written in the
flow. The same project builds the page (`dist/app`), with a way back, progress, transitions
between screens, and forms mounted inside forms. In a terminal the same questions are asked
with `prompt:`. The one who answers can be a person or an agent.

## Local first

Everything here runs on your own machine. The CLI builds, runs and plays a unit of software
with nothing behind it; a cloud is an option, never a condition. What is made, and what it
is made from, never has to leave.

This matters more as the Core is written by models. A model that has to write a whole
project has to be large; a model that writes one function, and is given the rest by
templates, can be small, and can be your own. Every part of the work that Flownet turns from
judgment into computation is a part a smaller model no longer has to be good at.

## Built to be relied on

Flownet is a foundation other things are built on, so it is held to that:

- **A project that builds today keeps building.** New behaviour is added; old behaviour is
  not taken away.
- **Every change is played.** On every pull request the examples of
  [`fnet-reference`](fnet-reference) (about 180 flows, each with a play list that says what
  it does) run with the changed CLI, and the code every example generates is compared with
  `main`, so a change to the compiler shows what it changes everywhere. `main` takes nothing
  that has not passed.
- **The same files build to the same bytes.**

## Knowledge that follows the code

Every Flownet repository carries what it knows about itself in `.justai/`: documents written
for people and for agents, each with the questions it answers. They are published on every
commit, so an answer describes the code as it is today. Start at
[`.justai/expert.md`](.justai/expert.md).

## Atom, optionally

[Atom](https://github.com/fnetai/atom) is a small home cloud: it keeps, runs and serves what
Flownet builds. A deploy target (`type: atom`) publishes a version into an Atom's registry,
lets it run, and writes the address that serves its page or runs its flows; a flow there is
started by a request, by a time or by a change of an atom.

Atom is a partner, never a requirement. A project that never meets an Atom builds, runs and
ships exactly as it would otherwise: to npm, as a program, as a server, as a binary.

## Installation

### Homebrew (macOS, Linux)

```bash
brew tap fnetai/tap
brew trust fnetai/tap
brew install fnet
```

Native binaries of the five tools, with their templates; no Node.js needed. A Homebrew older
than `brew trust` does not need that line.

### npm or bun

```bash
npm install -g @fnet/cli
bun install -g @fnet/cli
```

Native binaries for your platform are fetched on install; if that fails, the JavaScript
versions work.

## Quick start

```bash
fnode create --name hello              # a node (Bun by default; --runtime rust for Rust)
fnet create --name my-flow             # a flow project

cd hello
fnode build                            # build every output
fnode cli --name Ada                   # run it
fnode cli --cli-mode mcp               # serve it as an MCP tool
```

## The five tools

| Tool | Does |
| --- | --- |
| `fnode` | creates, builds, runs and deploys nodes (`fnode.yml`) |
| `fnet` | the same for flow projects (`fnet.yml`), and `fnet play` to play a flow as written |
| `frun` | runs the command groups of a project (`frun build`, `frun test`), with tags (`--ftag`) |
| `fbin` | compiles to native binaries and installs them in `~/.fnet/bin` |
| `fservice` | registers a project as a system service (launchd, systemd, Windows) |

The `.workspace/` folder of a project is the Layers: generated, safe to delete, never yours
to edit. `fnode bun …` runs Bun inside it (`fnode npm`, `fnode node` and `fnode npx` were removed: Flownet runs on Bun alone).

## License

MIT
