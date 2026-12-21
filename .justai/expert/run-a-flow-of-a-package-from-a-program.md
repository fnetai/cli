---
tags:
  - flownet
  - flow
  - library
  - import
  - engine
  - package

summary: |
  A built flow project is a package whose default export is Engine. new Engine().run(params)
  runs main; engine.flow(name).run(params) runs any other flow of the flows file by its name, and
  Engine.flows lists the names. So the flows of one project are tools for an agent (tool:) and
  functions for a program, from the same file. Since the Flownet CLI 1.37.0; before it a program
  could run only main.

queries:
  # Questions
  - "How does a program that imports a flow package run one of its flows?"
  - "Can I call a flow other than main from JavaScript?"
  - "What is engine.flow(name)?"
  - "Which flows does a flow package export?"
  - "How do I use a flow project as a library with several functions?"
  - "Should a project with several operations be a node or a flow project?"
  - "Does a flow need a key to be run from the library?"

  # Noun/keyword phrases
  - "engine.flow"
  - "Engine.flows"
  - "flows of a package by name"
  - "flow project as a library"
  - "new Engine().run"

  # Imperative/task forms
  - "Run a named flow from the library"
  - "Give the flows of a project to an agent as tools and to a program as functions"
  - "List the flows of a flow package"

  # Symptoms
  - "No flow named"
  - "engine.flow is not a function"
  - "engine.setActiveForm is not a function"
  - "only main runs when I import my flow package"
---

# Run a flow of a package from a program

A flow project often holds more than one thing to do: a counter that lists its menu and prices
an order, a client that publishes, reads and downloads. Each is a flow of the flows file. An
agent reaches them as tools when they say `tool:`. A program that imports the package reaches
them by name:

```js
import Engine from "cafe-counter";

const engine = new Engine();

await engine.run({});                                    // main, as always
await engine.flow("menu").run();                         // the flow named menu
await engine.flow("quote").run({ items: ["tea"], tip: 1 });

Engine.flows;                                            // ["main", "menu", "quote"]
```

## What `flow(name)` gives

`engine.flow(name)` gives an object with one function, `run(params)`. It resolves to what the
flow returns, and rejects with the error of the step that failed, as it was thrown: its `name`
and whatever else it carries reach the caller, so a program can decide by them.

The flow runs as a step of `main` that calls it would. It uses the same engine, so what the
engine was given holds for it too:

```js
const engine = new Engine({
  signal: controller.signal,          // no step starts once it is aborted
  step: (path) => console.log(path),  // each step as it starts: /quote/prices
  ask: async (question) => answer,    // who answers a prompt: step
});
```

A name that is no flow of the file fails at once, before anything runs:

```text
No flow named "order" in cafe-counter. Its flows: main, menu, quote.
```

## Which flows

Every flow of the build: those of the flows file, and those a `call:` brings in from a flows
file of `src/`. No key is written for it. A flow with `enabled: false` is not built, so it is
not there. `main` is among them (`engine.flow("main").run()` is `engine.run()`).

One kind of flow may not run this way: **a flow that shows forms, when `main` cannot**. The
engine of the library is the engine of `main`. When `main` says `features: server: true`, that
engine has no page to show a form in, and a flow with a form step fails with
`engine.setActiveForm is not a function`, as a step of `main` that called it would. Such a flow belongs to the page (`dist/app`, the `app` flow).

A flow name may hold what a JavaScript name may not (`can-publish`), which is why flows are
asked for by a text and are not named exports.

## What importing the package loads

When the package is run (by Node or bun): what `main` needs, and nothing more, the same as
before 1.37.0. Each other flow is loaded when it is first asked for. So a package whose `main`
is a server does not load React because another of its flows shows a form, and a package whose
`main` is a page does not load a terminal library because another flow asks in a terminal.

How that looks in `dist/default`:

| Build | The other flows are |
| --- | --- |
| bun runtime, ES module | files beside `index.js` (`chunk-*.js`) |
| bun runtime, CommonJS (`index.cjs`) | inside the one file, each set up on its first use |
| node runtime (rollup, removed), both formats | files beside `index.js` (`B_<n>_subworkflow-<hash>.js`, `.cjs`), and `index.js` passes on what `index-<hash>.js` holds |

A program that bundles the package into its own build takes every flow in: as parts loaded on
demand when its bundler splits the code, inside its one file when it does not.

The page (`dist/app`), the command line program (`dist/cli`) and an `iife` output are built as
before, without the other flows, and do not grow.

## One project, an agent and a program

This is what makes a flow project the right shape for a unit with several operations: write
each operation as a flow, keep its work in a function the flow calls, and the flows file is
the index of the unit. Then, without anything more:

| Who | Reaches a flow as | By |
| --- | --- | --- |
| an agent (MCP) | a tool | `tool:` on the flow (`give-a-flow-project-more-than-one-mcp-tool.md`) |
| another agent (A2A) | a skill | `skill:` on the flow (`publish-a-flow-as-an-a2a-agent.md`) |
| a program | a function | `engine.flow(name).run(params)` |
| a person at a terminal | the program | `fnet cli`, which runs `cli` or `main` |

A single capability with one input and one output is still a node
(`node-or-flow-which-one-do-i-make.md`).

## Check it without writing a program

In a play list with `entry: library`, `call:` runs a flow by its name:

```yaml
$play:
  entry: library
  steps:
    - call: quote
      with: { items: [tea, cookie], tip: 1 }
    - returns: { items: [tea, cookie], total: 5.5 }
    - call: quote
      with: { items: [soup] }
    - fails: The counter does not sell soup.
```

Working example: `fnet-reference/fnet/flow/07.yml` (`frun flow-07`).

## Before 1.37.0

The package exported `Engine` and `run()` ran `main`; no other flow could be reached from a
program (fnetai/cli#146). The way around was a `main` that took the name of an action and
called the flow for it. Projects written that way keep working; they can drop that `main` when
their callers use `flow(name)`.
