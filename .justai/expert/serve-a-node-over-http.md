---
tags:
  - flownet
  - node
  - cli-mode
  - http

summary: |
  Switch `features.cli.http.enabled` on in the project file, build, and run
  `fnode cli --cli-mode http --cli-port 3000`. The function answers `POST /<project name>` with
  JSON in and JSON out.

queries:
  # Questions
  - "How do I serve a Flownet node over HTTP?"
  - "How do I turn a Flownet node into an API?"
  - "Which URL does a Flownet node answer on?"
  - "How do I set the port of a Flownet HTTP server?"

  # Noun/keyword phrases
  - "fnode cli --cli-mode http"
  - "HTTP mode"
  - "features.cli.http.enabled"
  - "--cli-port"
  - "POST /hello"
  - "REST endpoint from a function"

  # Imperative/task forms
  - "Serve a node as an API"
  - "Turn a function into an HTTP endpoint"
  - "Start a node as an HTTP server"
  - "Switch the HTTP mode on"

  # Symptoms
  - "Unknown CLI mode: http"
---

# Serve a node over HTTP

Switch the mode on in the project file:

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: bun
  cli:
    http:
      enabled: true
```

Build and start:

```bash
fnode build
fnode cli --cli-mode http --cli-port 3000
```

Call it:

```bash
curl -s -X POST localhost:3000/hello -H 'Content-Type: application/json' -d '{"name":"Ada"}'
# {"message":"Hello, Ada!"}
```

The path is the name of the project. The request body is the input object of your function;
the response is what it returns.

The server listens on every address of the machine. `--cli-host 127.0.0.1` makes it listen on
this machine alone (since 1.38.0). A project can give its own port and address with `cli.port`
and `cli.host` in the project file; the program then also reads `<BIN>_PORT` and `<BIN>_HOST`
(`my-node` reads `MY_NODE_PORT`), and a flag still wins (since 1.47.0;
`reference/program.md`). It has no sign-in and answers pages of every origin: it is
a plain endpoint, to stand behind something that guards it.

A flow project is served the same way (`fnet cli --cli-mode http`); so are the `webhook`,
`websocket` and `pipeline` modes of a node. Everything about the modes:
`reference/program.md`.

A mode that is not switched on is refused:

```text
Unknown CLI mode: http
Available modes: default
```

## Related

- `expose-a-node-as-an-mcp-tool.md`
- `build-a-node-and-run-the-built-program.md`
