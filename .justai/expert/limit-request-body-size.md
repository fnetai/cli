---
tags:
  - flownet
  - http
  - webhook
  - websocket
  - mcp
  - a2a
  - security
  - cli
  - configuration

summary: |
  How to limit request and message body sizes across Flownet server modes (`http`, `webhook`,
  `websocket`, `mcp`, `a2a`) on both Bun and Rust using `features.cli.max_body` and
  `--cli-max-body <size>`, including defaults, upgrade notes, error responses (`413` / WebSocket
  `1009`), check ordering, answer-before-close behavior, and measured peak memory usage.

queries:
  # Questions
  - "How do I limit the size of a request?"
  - "How do I raise or lower the request body limit?"
  - "Why did my server return 413 Payload Too Large?"
  - "What is the default request body size limit in Flownet?"
  - "Does cli.max_body affect WebSocket or MCP stdio?"

  # Noun/keyword phrases
  - "features.cli.max_body"
  - "--cli-max-body"
  - "413 Payload Too Large"
  - "WebSocket close code 1009"
  - "JSON-RPC -32000 payload too large"
  - "request body size limit"

  # Imperative/task forms
  - "Configure features.cli.max_body in fnet.yml"
  - "Override request body limit with --cli-max-body"
---

# Limit request and message body sizes

Every Flownet network server mode enforces a byte limit on incoming request bodies and WebSocket messages on both the Bun and Rust runtimes. A payload of **exact** length `N` bytes is accepted; `N + 1` bytes is refused before the full payload is buffered.

## Default limits

| Mode / endpoint | Previous default | Current default |
| --- | --- | --- |
| `http` (`--cli-mode http`) | Unbounded | **128 MiB** |
| `webhook` (`--cli-mode webhook`) | Unbounded | **128 MiB** |
| `mcp` HTTP `/mcp` and `/mcp/input` (Bun SDK v2) | 128 MiB | **128 MiB** |
| `mcp` HTTP `/mcp` and `/mcp/input` (Bun SDK v1) | 100 KiB (`express.json`) | **128 MiB** |
| `mcp` HTTP `/mcp` and `/mcp/input` (Rust) | 4 MiB (`/mcp`), 128 MiB (`/mcp/input`) | **128 MiB** |
| `a2a` (`--cli-mode a2a`, Bun) | 128 MiB | **128 MiB** |
| `a2a` (`--cli-mode a2a`, Rust) | Unbounded | **128 MiB** |
| `websocket` (`--cli-mode websocket`) | 100 MiB | **100 MiB** |
| `mcp` WebSocket `/mcp/ws` | 16 MiB | **16 MiB** |
| `mcp` stdio (`--mcp-transport stdio`) | 16 MiB | **16 MiB** (not affected by `max_body`) |

> **Upgrade note:** `http`, `webhook`, and Rust `a2a` previously had no built-in byte limit and now refuse bodies larger than **128 MiB** with `413 Payload Too Large`. Bun MCP SDK v1 moved up from `100 KiB` to `128 MiB`, and Rust MCP `/mcp` moved up from `4 MiB` to `128 MiB`. If a service genuinely needs larger requests, raise the limit with `features.cli.max_body` or `--cli-max-body` (for example `max_body: 256mb` or `--cli-max-body 256mb`).

## Configure in `fnode.yml` / `fnet.yml`

Set `features.cli.max_body` to a positive integer number of bytes or a binary-unit string (`1 kb = 1024`, case-insensitive: `b`, `kb`, `kib`, `mb`, `mib`, `gb`, `gib`):

```yaml
features:
  cli:
    http:
      enabled: true
    max_body: 16mb
```

Invalid values (`0`, negative numbers, fractions like `1.5mb`, unknown units like `10k` or `1tb`, or overflow) stop the build with an error naming `cli.max_body`.

When `features.cli.max_body` or `--cli-max-body` is set, it applies to **all** network server modes enabled on that binary — including `websocket` and `/mcp/ws` — while **MCP stdio stays fixed at 16 MiB**.

## Override at runtime with `--cli-max-body`

Pass `--cli-max-body <size>` when starting any serving mode:

```bash
my-server --cli-mode http --cli-max-body 1mb
```

- **Precedence:** `--cli-max-body` > `features.cli.max_body` > mode default.
- A bad value (or empty `--cli-max-body=`) prints an error naming `--cli-max-body` to stderr and exits `1` before listening.
- `--help` on serving modes lists `--cli-max-body`.

## Client responses and check ordering

| Mode / endpoint | Status / close code | Response body |
| --- | --- | --- |
| `http`, `webhook`, `/mcp/input` | HTTP `413` + `Connection: close` | `{"error":"Payload Too Large: Request body must not exceed <N> bytes"}` |
| `/mcp`, `a2a` | HTTP `413` + `Connection: close` | `{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Payload Too Large: Request body must not exceed <N> bytes"}}` |
| `websocket`, `/mcp/ws` | WebSocket close **`1009`** | Message Too Big close frame |

Check ordering and safety:

- **`Host` / `Origin` checks run before body limits** — disallowed callers receive `403` before body size is inspected. (Exception: on legacy Bun MCP `sdk: 1`, body size is checked before `Host` and `Origin`, so a disallowed caller sending an oversized body receives `413` rather than `403`.)
- **Webhook HMAC verification runs after body limits** — an oversized webhook request receives `413` rather than `401`, so the server never buffers or hashes an oversized payload.
- **Fixed-length and streaming bodies** are both enforced (`Content-Length` pre-check plus streaming byte counter during read).
- **Answer-before-close:** When rejecting an oversized HTTP request, the server sends the `413` response with `Connection: close` and briefly drains/lingers on the socket (up to 2 seconds) so both streaming clients and write-first clients (such as Python's `http.client`) reliably receive the `413` response instead of an abrupt TCP reset. Note: legacy Bun MCP `sdk: 1` (`express.json`) enforces fixed `Content-Length` immediately via the same write-then-drain handler, while an endless chunked stream without `Content-Length` only receives `413` after the stream ends (default `sdk: 2` and Rust cap endless chunked streams after 2 seconds).
- Request body bytes are never logged in error messages.

## Memory usage (measured)

Each accepted request buffers and parses its JSON body in memory for the duration of the call. Measured peak RSS for a single `POST` request to a compiled `http` server on macOS (`arm64`, returning a small JSON response, sampled via `ps -o rss=`):

| Scenario | Bun `http` (RSS) | Rust `http` (RSS) |
| --- | --- | --- |
| Idle baseline | 46.5 MiB | 2.9 MiB |
| One `1 MiB` body accepted (`200`) | 57.2 MiB peak (+10.7 MiB) | 8.4 MiB peak (+5.5 MiB) |
| One `128 MiB` body accepted (`200`) | 571.5 MiB peak | 648.7 MiB peak |
| `200 MiB` stream vs `1 MiB` limit (`413`) | 45.2 MiB idle → 46.8 MiB peak → 46.9 MiB (+1s) | 2.9 MiB idle → 3.2 MiB peak → 3.2 MiB (+1s) |

> **Warning (concurrency):** Memory scales per concurrent request. JSON parsing and runtime buffers multiply a single body several times over (4–5x for a `128 MiB` JSON body above idle in the measurement above), so **20 concurrent full-size requests consume roughly 20x that memory**. On an open or untrusted network, set a smaller `features.cli.max_body` or `--cli-max-body` (for example `1mb` or `16mb`) to match the largest payload your service actually accepts.
