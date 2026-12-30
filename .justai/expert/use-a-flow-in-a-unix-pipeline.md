---
tags:
  - flownet
  - flow
  - node
  - cli-mode
  - pipeline
  - unix

summary: |
  Switch `features.cli.pipeline.enabled` on, build, and put `fnet cli --cli-mode pipeline`
  between two programs: every line of its standard input is JSON, the params of one run, and
  every result is printed as one line of JSON. `--pipeline-mode full` reads the whole input as
  one value. A node (`fnode cli`) does the same with its function.

queries:
  # Questions
  - "How do I use a flow in a Unix pipeline?"
  - "How do I run a flow for every line of a file?"
  - "Can a Flownet program read from standard input?"
  - "What is --cli-mode pipeline?"
  - "How do I pipe JSON lines through a node?"
  - "Why does the pipeline mode print nothing?"

  # Noun/keyword phrases
  - "--cli-mode pipeline"
  - "--pipeline-mode full"
  - "--pipeline-format text"
  - "features.cli.pipeline.enabled"
  - "stdin to stdout"
  - "JSON lines, jsonl, ndjson"

  # Imperative/task forms
  - "Pipe a file through a flow"
  - "Process JSON lines with a flow"
  - "Put a flow between cat and jq"

  # Symptoms
  - "Unknown CLI mode: pipeline"
  - "The pipeline prints nothing for a file"
  - "Error processing line"
  - "The step names are printed among the results"
---

# Use a flow in a Unix pipeline

Switch the mode on in the project file on Bun (Rust builds include `--cli-mode pipeline` by default with no switch required; opt out on Rust with `features.cli.pipeline: false` or `enabled: false`):

```yaml
# fnet.yml (fnode.yml for a node)
features:
  cli:
    pipeline:
      enabled: true
```

Build, and put the program between two others:

```bash
fnet build
cat orders.jsonl | fnet cli --cli-mode pipeline | jq .price
```

```text
# orders.jsonl                      # what the flow prints
{"drink":"latte","count":2}         {"drink":"latte","price":9}
{"drink":"tea"}                     {"drink":"tea","price":2.5}
```

Every line is one run: the line is JSON, the params of the flow, and the result is one line
of JSON.

- A line that is not JSON, or whose run fails or panics, is said on the standard error
  (`Error processing line: ...`), and the other lines go on.
- Blank lines (empty or ASCII space/tab only after stripping `\r\n`/`\n`) are skipped in JSON
  `lines` mode; every other line is parsed as-is (so BOM-only or NBSP-prefixed lines error on
  both Bun and Rust). `\n` is the only line delimiter (a lone `\r` stays part of the line, while
  `\r\n` strips `\r` before `\n`).
- Runs go side by side up to `--pipeline-concurrency` (default `256`, strict positive decimal
  integer `1..=65536`, with stdin backpressure), and results are printed in **input order** by
  default (`--pipeline-order input`). Pass `--pipeline-order completion` to print each result as
  soon as its run finishes (the previous Bun default, kept and not deprecated). With concurrency
  > 1, the order of side effects inside Cores is not deterministic; pass `--pipeline-concurrency 1`
  for fully deterministic side effects.
- Bare `--pipeline-mode`, `--pipeline-format`, `--pipeline-order`, or `--pipeline-concurrency`
  without a value exit `1` with `--<flag>: needs a value` on both Bun and Rust (see
  `reference/flags.md`).
- `--pipeline-mode full` reads the whole input as one JSON value and runs once.
- `--pipeline-format text` takes a line as it is, as the param `data`. In a pipe, text, numbers, and booleans print the same on Bun and Rust; objects use each runtime's human display (`Bun.inspect` on Bun, pretty JSON on Rust). Any script parsing structured output should use the default JSON format (`--pipeline-format json`).
- Standard output carries only pipeline results. Flow `print:` steps, `print_steps`, Core logs (`console.log`, `process.stdout.write`, Rust `println!`), and inherited child-process stdout are diverted to standard error on Bun and Rust so downstream pipes (`jq`, etc.) never see log noise.
- Standard input given to steps (`shell:` commands and child processes spawned by your own code) is diverted to empty input (`/dev/null` on Unix, `null`/`NUL` on Windows) in `pipeline` mode (`lines` and `full`) so a step cannot swallow lines meant for later runs. On Windows under Bun, diversion wraps `Bun.spawn` and `Bun.spawnSync` (covering `node:child_process`); `Bun.$` and references captured via `import { spawn } from "bun"` or `const { spawn } = Bun` before CLI mode starts still see the parent stdin.

Up to the Flownet CLI 1.37.0 the program ended as soon as its input ended, and a run that
was still going then printed nothing: always for a flow that takes time, now and then for one
that does not, when the input was a file or a short pipe. It now ends when the last run is
done.

## Related

- `reference/program.md`, "In a pipeline"
- `program/02.yml`
- `serve-a-node-over-http.md`
