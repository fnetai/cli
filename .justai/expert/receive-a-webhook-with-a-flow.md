---
tags:
  - flownet
  - flow
  - node
  - cli-mode
  - webhook
  - hmac
  - server

summary: |
  Switch `features.cli.webhook.enabled` on, build, and start
  `fnet cli --cli-mode webhook --cli-port 3000` with the secret in `WEBHOOK_SECRET`. The
  program takes `POST /webhook`, checks the signature of the body (HMAC-SHA256 in
  `x-hub-signature-256`, as GitHub signs), runs the flow with the JSON body as its params and
  answers with what it returned. A body that is not signed right gets 401 and does not run.

queries:
  # Questions
  - "How do I receive a webhook with a flow?"
  - "How do I handle a GitHub webhook with Flownet?"
  - "How does a flow check the signature of a webhook?"
  - "What is --cli-mode webhook?"
  - "Where do I put the secret of a webhook?"
  - "Can a node receive a webhook?"

  # Noun/keyword phrases
  - "--cli-mode webhook"
  - "--webhook-secret"
  - "WEBHOOK_SECRET"
  - "--webhook-path"
  - "--webhook-signature-header"
  - "x-hub-signature-256"
  - "features.cli.webhook.enabled"
  - "HMAC-SHA256 signature"

  # Imperative/task forms
  - "Run a flow when a webhook arrives"
  - "Verify a webhook signature"
  - "Start a webhook server"

  # Symptoms
  - "Unknown CLI mode: webhook"
  - "Invalid signature"
  - "Missing signature header: x-hub-signature-256"
  - "Signature verification: disabled (no secret provided)"
---

# Receive a webhook with a flow

Switch the mode on in the project file:

```yaml
# fnet.yml (fnode.yml for a node)
features:
  cli:
    webhook:
      enabled: true
```

Build and start, with the secret you gave the sender:

```bash
fnet build
WEBHOOK_SECRET=... fnet cli --cli-mode webhook --cli-port 3000
```

```text
Webhook server started on port 3000
Webhook endpoint: /webhook
Signature verification: enabled (header: x-hub-signature-256)
```

The sender posts JSON to `/webhook`. The body is the params of the flow (`main`, or `cli`
when the project has one), and the answer is what the flow returned.

## The signature

With a secret, every body must be signed: the header `x-hub-signature-256` holds `sha256=`
and the HMAC-SHA256 of the body with the secret, in hex. That is how GitHub signs its
webhooks.

| The request | Gets |
| --- | --- |
| signed right | `200` and what the flow returned |
| no header | `401`, `{ "error": "Missing signature header: x-hub-signature-256" }`; the flow does not run |
| another signature | `401`, `{ "error": "Invalid signature" }`; the flow does not run |
| a body that is not JSON | `400` |
| a run that fails | `500`, `{ "error": "<message>", "type": "processing_error" }` |

Without a secret nothing is checked, and the program says so when it starts.

| Flag | Is |
| --- | --- |
| `--webhook-secret` | the secret, when it is not in `WEBHOOK_SECRET` (an argument is seen by whoever lists the processes of the machine: prefer the environment) |
| `--webhook-path` | another path than `/webhook` |
| `--webhook-signature-header` | another header than `x-hub-signature-256` |
| `--cli-port` | the port (3000, or `cli.port` of the project file, or `<BIN>_PORT`: `reference/program.md`, since 1.47.0) |
| `--cli-host` | the address to listen on: `127.0.0.1` for this machine alone; every address when it is not said |

## Related

- `reference/program.md`, "As a webhook"
- `program/04.yml`
- `serve-a-node-over-http.md`
