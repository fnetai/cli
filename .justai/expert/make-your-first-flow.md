---
tags:
  - flownet
  - flow
  - fnet
  - getting-started
  - flows-yaml
  - call

summary: |
  The first flow, step by step: `fnet create --name hello-flow`, write steps in
  `fnet/flows.yaml`, let `fnet build` create the function files the flow calls, fill them in,
  and run the flow with `fnet cli`. Shows a local function call, a call to a published node
  from npm, an assignment and a return.

queries:
  - "How do I create my first Flownet flow?"
  - "fnet create"
  - "What does fnet create generate?"
  - "How do I write a flow in Flownet?"
  - "What goes in fnet/flows.yaml?"
  - "How does a flow call a JavaScript function?"
  - "How does a flow call an npm package?"
  - "How do I pass input to a flow?"
  - "How do I run a Flownet flow?"
  - "What do v:: and e:: mean in a flow?"
  - "Nested mappings are not allowed in compact mappings"
  - "How do I get a BPMN diagram of my flow?"
---

# Make your first flow

## 1. Create

```bash
fnet create --name hello-flow
```

```text
hello-flow/
|- fnet.yml
|- fnet/flows.yaml
|- fnet/targets.yaml
'- .workspace/        generated; do not edit, do not commit
```

```yaml
# fnet.yml
name: hello-flow

flows: g::file://./fnet/flows.yaml

features:
  s::runtime.type: node
```

```yaml
# fnet/flows.yaml
main:
  steps:
    - hello-world:
        return: Hello World!
```

`fnet cli` prints `Hello World!`. `main` is the flow that runs.

## 2. Write the steps

```yaml
# fnet/flows.yaml
main:
  params:
    - name
  steps:
    - greet:
        call: make-greeting
        args:
          name: v::name
        result: greeting
    - shout:
        assign:
          - loud: e::v.greeting.toUpperCase()
    - done:
        return: "e::({ greeting: v.greeting, loud: v.loud })"
```

| Part | Meaning |
| --- | --- |
| `params` | the inputs of the flow; `--name Ada` on the command line fills `name` |
| `greet`, `shout`, `done` | step names, yours to choose |
| `call: make-greeting` | run the function in `src/make-greeting.js` |
| `args` | the object passed to the function |
| `result: greeting` | keep what the function returns as the variable `greeting` |
| `assign` | set variables |
| `return` | end the flow with this value |
| `v::name` | read the variable `name` |
| `e::...` | a JavaScript expression; variables are on `v` |

Put an `e::` expression that builds an object in quotes. Without them YAML reads the braces
as a map and the project does not load (`Nested mappings are not allowed in compact mappings`).

## 3. Build once, fill in the function

```bash
fnet build
```

The build finds `call: make-greeting` and creates the file for you:

```js
// src/make-greeting.js
export default async (input)=>{
}
```

Write it:

```js
// src/make-greeting.js
export default async ({ name = "world" } = {}) => {
  return `Hello, ${name}!`;
};
```

## 4. Run

```bash
fnet build
fnet cli --name Ada
```

```text
{
  greeting: "Hello, Ada!",
  loud: "HELLO, ADA!",
}
```

`fnet cli:dev --name Ada` runs the generated source without bundling it.

## 5. Call a published node

A step can call a node from npm. No install step: the build adds the dependency.

```yaml
    - settings:
        call: npm:@fnet/yaml
        args:
          content: "s::reply.lang: en"
        result: doc
    - done:
        return: "e::({ greeting: v.greeting, settings: v.doc.parsed })"
```

```text
{
  greeting: "Hello, Ada!",
  settings: {
    reply: {
      lang: "en",
    },
  },
}
```

## 6. A diagram of the flow

```bash
fnet build --bpmn
```

writes `fnet/flows.bpmn`, a BPMN 2.0 diagram generated from the flow.

## What a flow shares with a node

The built flow is a library, a command line program with the same modes (HTTP, MCP and
others), and it is published through `fnet/targets.yaml` with `fnet deploy`. See
`make-your-first-node.md`; the commands are the same with `fnet` in place of `fnode`.

## Related

- `node-or-flow-which-project-to-make.md`
- `make-your-first-node.md`
- `core-and-layers-what-you-write-and-what-flownet-generates.md`
