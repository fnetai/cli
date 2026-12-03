---
tags:
  - flownet
  - node
  - fnode
  - getting-started
  - cli
  - http
  - mcp

summary: |
  The first node, step by step: `fnode create --name hello`, write one function in
  `src/index.js`, run it with `fnode cli:dev`, build it with `fnode build`, then reach the same
  function as a library, a command line program, an HTTP endpoint and an MCP tool.

queries:
  - "How do I create my first Flownet node?"
  - "How do I start a new Flownet project?"
  - "fnode create"
  - "Flownet hello world"
  - "What does fnode create generate?"
  - "How do I run a Flownet node from the command line?"
  - "How do I pass arguments to fnode cli?"
  - "How do I serve a Flownet node over HTTP?"
  - "How do I expose a Flownet node as an MCP tool?"
  - "How do I run a node without building it every time?"
  - "Unknown CLI mode"
---

# Make your first node

## 1. Create

```bash
fnode create --name hello
```

This writes the project, builds it once and initialises a git repository. Add
`--vscode false` if it should not open VS Code, `--runtime bun` or `--runtime python` for
another runtime.

```text
hello/
|- src/index.js
|- fnode.yml
|- fnet/targets.yaml
'- .workspace/        generated; do not edit, do not commit
```

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: node
```

## 2. Write the function

```js
// src/index.js
export default async ({ name = "world" } = {}) => {
  return { message: `Hello, ${name}!` };
};
```

One default export. It takes one object and returns a value.

## 3. Run it

```bash
fnode cli:dev --name Ada
```

```text
{
  message: "Hello, Ada!",
}
```

`--name Ada` arrives as `{ name: "Ada" }`. `fnode cli:dev` runs your source directly, so there
is no build step while you edit.

## 4. Build

```bash
fnode build
fnode cli --name Ada      # the built program, same output
```

The build output is in `.workspace/dist/`: a library (`default/esm`, `default/cjs`), the
command line program (`cli`) and an app entry (`app`). Another project imports the library as
a normal package:

```js
import hello from "hello";
await hello({ name: "Ada" });   // { message: "Hello, Ada!" }
```

## 5. Serve it over HTTP, or as an MCP tool

Switch the modes on in the project file and build again:

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: node
  cli:
    http:
      enabled: true
    mcp:
      enabled: true
```

```bash
fnode build
fnode cli --cli-mode http --cli-port 3000
```

```bash
curl -s -X POST localhost:3000/hello -H 'Content-Type: application/json' -d '{"name":"Ada"}'
# {"message":"Hello, Ada!"}
```

```bash
fnode cli --cli-mode mcp
```

An MCP client that starts this command sees one tool named `hello`.

A mode that is not switched on is refused with `Unknown CLI mode`. The function did not change
for any of this.

## 6. Publish

`fnet/targets.yaml` lists where the project is published. A new project has one npm target,
switched off. Set `enabled: true` and the package name, then `fnode deploy` builds and
publishes.

## Related

- `core-and-layers-what-you-write-and-what-flownet-generates.md`: what `.workspace/` is
- `make-your-first-flow.md`: call functions and nodes from a flow
- `the-five-commands-fnode-fnet-frun-fbin-fservice.md`
