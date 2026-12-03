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
  - "How do I serve a Flownet node over HTTP?"
  - "How do I turn a Flownet node into an API?"
  - "fnode cli --cli-mode http"
  - "Unknown CLI mode: http"
  - "Which URL does a Flownet node answer on?"
  - "How do I set the port of a Flownet HTTP server?"
  - "HTTP mode"
  - "features.cli.http.enabled"
  - "--cli-port"
  - "POST /hello"
  - "Serve a node as an API"
  - "REST endpoint from a function"
---

# Serve a node over HTTP

Switch the mode on in the project file:

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: node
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

A mode that is not switched on is refused:

```text
Unknown CLI mode: http
Available modes: default
```

## Related

- `expose-a-node-as-an-mcp-tool.md`
- `build-a-node-and-run-the-built-program.md`
