---
tags:
  - flownet
  - cli
  - flags
  - validation
  - errors

summary: |
  A Flownet program checks its flags against the `input:` schema before your code runs. A wrong
  value ends it with exit code 1 and one line on stderr for each fault: the flag, then what is
  expected (`--count: must be an integer`). The value itself is never printed, because it may be
  a secret. The lines are the same on Bun and Rust.

queries:
  # Questions
  - "What does a Flownet program print when a value of a flag is wrong?"
  - "What happens when I give a program a value that does not fit its input schema?"
  - "Which exit code does a program give for a wrong flag?"
  - "Why does the error not show the value I gave?"
  - "How do I read the error of a wrong value as JSON?"

  # Noun/keyword phrases
  - "Wrong flag value error"
  - "Input validation error line"
  - "ValidationError InputError"

  # Symptoms
  - "must be an integer"
  - "is required"
  - "must not be one of"
  - "must be >= 1"
  - "needs a value"
---

# What does a program print when a value is wrong?

One line on stderr for each fault: the flag, then what is expected. The exit code is 1 and your
code does not run. For a node `greet` with this input:

```yaml
# fnet/input.yaml
type: object
required: [name]
properties:
  name:
    type: string
    not: { enum: [admin, root] }
  count:
    type: integer
    minimum: 1
```

| Written | stderr |
| --- | --- |
| `greet --count 2` | `--name: is required` |
| `greet --name Ada --count two` | `--count: must be an integer` |
| `greet --name Ada --count 0` | `--count: must be >= 1` |
| `greet --name admin` | `--name: must not be one of: "admin", "root"` |
| `greet --name root --count 0` | both lines, one under the other |

The lines are the same on Bun and Rust. They name the values the schema forbids, never the
value that was given: it may be a secret, and logs often keep stderr.

For a program that reads the error, `--cli-error-format json` prints one JSON object:

```text
{"error":{"message":"--count: must be an integer","name":"ValidationError"}}
```

These lines came after the Flownet CLI 1.75.0. The other faults of a command line (a flag
without a value, a flag given twice) are in `reference/flags.md`, section 6.
