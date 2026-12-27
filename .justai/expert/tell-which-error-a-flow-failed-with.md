---
tags:
  - flownet
  - flow
  - error-handling
  - raise
  - mcp
  - a2a
  - agents

summary: |
  Give the error a name. `raise` takes an object: `message`, and `name`, `code`, `status`. An
  `except` reads `error.name`; a program that runs the flow catches an error with that name;
  a client of the MCP server finds it in the `_meta` of the failed result
  (`ai.flownet/error`), and another agent in the `metadata.error` of the message of the failed
  task. The text of a failure stays the message. Since the Flownet CLI 1.38.0.

queries:
  # Questions
  - "How does a caller tell which error a flow failed with?"
  - "How do I give an error a name in a flow?"
  - "Can raise set a name or a code?"
  - "How does an MCP client know which error a tool failed with?"
  - "How does an agent tell failures of a tool apart without reading the message?"
  - "Does a failed MCP tool say the name of the error?"
  - "What is ai.flownet/error?"
  - "How do I raise the error I caught again?"

  # Noun/keyword phrases
  - "Error name"
  - "Error code"
  - "raise name code status"
  - "error.name in except"
  - "_meta of a failed tool result"
  - "metadata.error of a failed task"
  - "Named errors"

  # Imperative/task forms
  - "Name the errors of a flow"
  - "Tell failures apart in except"
  - "Raise a caught error again"
  - "Check the name of an error in a play list"

  # Symptoms
  - "A failed tool says only Error: and the message"
  - "The name of my error is lost in the MCP answer"
  - "My agent matches the text of the error message"
  - "raise e::error gives a plain Error"
---

# Tell which error a flow failed with

Give the error a name, and let the caller read the name, not the wording.

```yaml
order:
  tool: Takes an order for one drink.
  params:
    - drink: ""
  steps:
    - known:
        if::e::!['latte', 'tea'].includes(v.drink):
          raise:
            name: drink.unknown                       # what the error is called
            code: NOT_ON_MENU                         # what it carries besides
            status: 404
            message: e::'The counter has no ' + v.drink
    - done:
        return: e::'One ' + v.drink
```

`raise: <text>` stays what it was: a plain `Error` with that message.

## Who reads the name, and where

| Who | Reads |
| --- | --- |
| an `except` or `onerror` of a flow | `error.name`, `error.code`, `error.status` |
| a program that runs the flow (`engine.run`, `engine.flow(name).run`) | the error it catches: `error.name === "drink.unknown"` |
| a client of the MCP server (the flow as a tool) | `_meta["ai.flownet/error"]` of the failed result: `{ "name": "drink.unknown", "code": "NOT_ON_MENU", "status": 404 }` |
| another agent (the flow as an A2A skill) | `metadata.error` of the message in the status of the failed task, the same three keys |

The text of a failure is the message, as before: `Error: The counter has no matcha` for a
tool and a skill. Nothing that reads the text changes.

An error a function throws keeps what it has: the tool of a node, or a step that calls
`JSON.parse`, fails with the name its error was thrown with (`SyntaxError`, `input.invalid`).
A plain `Error` says nothing of itself, and nothing is added for it.

## In an except

```yaml
- try-it:
    try:
      call: order
      args:
        drink: v::drink
      return: e::result?.value
    except:
      if::e::error.name === 'drink.unknown':
        return: e::'No ' + v.drink + ' today; tea?'
      else:
        raise: e::error          # any other failure goes on, with its name
```

`raise: e::error` raises the error that was caught again, with its name, code and status (a
new error with these and the message; its stack and what else it carried are not kept).

## What keeps the name, and what has none

- **A `retry` that gives up** fails with `Retry failed after <N> attempts: <message>`, and
  that error is called and carries what the last try's error did. So a client still sees
  `drink.unknown` behind a retry.
- **Only what is written under `raise:`, and an error, is read for a name.** Another value an
  expression gives, such as a record with a `name` and a `code` (`raise: v::account`), is read
  for its message alone, as before: nothing of it reaches a client but the message. To name
  an error from a value, write the map and give the value in it:
  `raise: { name: e::v.kind, message: e::v.text }`.
- **`RUN_STOPPED` is the engine's own code** (a run that was stopped; `retry` does not try it
  again). `raise` does not take it: `code: RUN_STOPPED` under `raise:` is left out.

## On the command line (`--cli-error-format json`)

In `default` and `pipeline` modes on both Bun and Rust, pass `--cli-error-format json` (or set `features.cli.error_format: json` in `fnode.yml` / `fnet.yml`) to write errors to **stderr** as a single JSON line with the same envelope as `call/1` (`message`, `name`, `code`, `status`, in that order; absent keys and `"Error"` are omitted):

```json
{"error":{"message":"The counter has no matcha","name":"drink.unknown","code":"NOT_ON_MENU","status":404}}
```

- `stdout` and exit codes stay unchanged; `pipeline` emits the pure JSON line with no text prefix.
- Errors before the flow starts (bad flags, invalid `--json`, failed input validation) also emit `{"error":{"message":"..."}}` in JSON mode. An invalid `--cli-error-format` value itself prints plain text and exits `1`.
- The default is `text` (unchanged from earlier versions). Using the `--cli-` prefix leaves any project parameter named `error_format` or `error-format` untouched.
- Servers (`http`, `webhook`, `websocket`, `mcp`, `a2a`) and `call` already answer in their own protocol and are unaffected.
- Other lines can appear on `stderr` too (step logs, diverted output, child programs). Pick Flownet's error lines by matching lines that start with `{"error":`.
- All declared secrets are redacted from `message`, `name`, and `code` before JSON encoding.
- Unexpected crashes (`uncaughtException` / `unhandledRejection` on Bun; panics on Rust) emit `{"error":{...}}` in JSON mode with the same exit code as text mode (`1` on Bun and Rust flows; `101` on Rust nodes). If a detached `parallel:` branch fails after the winning branch settles, Bun reports it via `unhandledRejection` (emitting a JSON error line and exiting `1`, even if stdout was already written), whereas Rust drains detached branches quietly without failing the run.
- Write `code` as text and `status` as a whole number (`0`–`65535`), then both runtimes give the same line.

Errors produced by Flownet before the flow runs (or when a crash occurs) use the same `name` values as `call/1`:

| `name` | When |
| --- | --- |
| `InputError` | Invalid `--json`, malformed JSON in `pipeline`, unknown CLI mode, or invalid CLI/pipeline flags |
| `ValidationError` | Input failed the project's `input:` schema (`default` and `pipeline` modes) |
| `Panic` | Uncaught panic in Rust (`default`, `pipeline`, and `call` modes) |

## In a play list

```yaml
- call: order
  with: { drink: matcha }
- fails: "Error: The counter has no matcha"                        # the text
- error: { name: drink.unknown, code: NOT_ON_MENU, status: 404 }   # what it says of itself
```

`error:` works with `entry: library`, `mcp` and `a2a`; `error: null` says that the error says
nothing of itself (`reference/play.md`).

## In the diagram

A raise that names its error as it is written (not as an expression) refers to an error of
the BPMN diagram, with the name and, as its error code, the code
(`get-a-bpmn-diagram-of-a-flow.md`).

## Before

Up to 1.37.0 `raise` read only the message: `name:`, `code:` and `status:` in it were ignored,
and an error raised again was a plain `Error`. A failed tool or skill said only the message,
so a client had the wording alone (fnetai/cli#147).

## Related

- `reference/flows.md`, "How a flow runs" (errors)
- `reference/mcp.md`, "What a call gives"
- `reference/a2a.md`
- `try/11.yml`, `mcp/16.yml`, `a2a/07.yml`
