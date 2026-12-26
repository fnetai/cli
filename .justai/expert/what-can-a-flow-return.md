---
tags:
  - flownet
  - flow
  - steps
  - return
  - expressions

summary: |
  A flow can return any value: a text, a number, true or false, null, an object, a list, a
  variable (`v::`), the value of an expression (`e::`), even a function. In a step that calls
  something, `e::result` is the value of the call; `e::input` is what the step before passed on.

queries:
  # Questions
  - "What can a flow return?"
  - "Can a flow return an object?"
  - "Can a flow return a list?"
  - "Can a flow return null?"
  - "What does a flow print when its result is null?"
  - "Can a flow return a function?"
  - "How do I return a variable from a flow?"
  - "How do I return a calculated value from a flow?"

  # Noun/keyword phrases
  - "return: v::"
  - "return: e::"
  - "Return an object"
  - "Return an array"
  - "Return null"
  - "e::result in return"
  - "e::input in return"

  # Imperative/task forms
  - "Return an object with several fields from a flow"
  - "Return a variable from a flow"
  - "Return the result of an expression"
  - "Return the result of a call"
  - "Return a function from a flow"
---

# What can a flow return?

Any value. What you write under `return:` is the value.

| You write | The flow returns |
| --- | --- |
| `return: Hello World!` | the text |
| `return: 42` | the number |
| `return: false` | the boolean |
| `return: null` | null |
| `return:` followed by a map | an object |
| `return:` followed by a list | a list |
| `return: v::message` | the variable `message` |
| `return: e::v::x + v::y` | the value of the expression |
| `return: e::(a, b) => a + b` | a function |
| `return: e::result` | the value of the call in the same step |
| `return: e::input` | what the step before passed on with `output` |

`v::` and `e::` also work inside an object or a list:

```yaml
main:
  steps:
    - calculate:
        assign:
          - x: 10
          - y: 20
        return:
          sum: e::v::x + v::y
          product: e::v::x * v::y
```

```text
{
  sum: 30,
  product: 200,
}
```

## What does a flow print when its result is null?

With the default CLI output (no `--stdout-format`), a flow that returns `null` (for example `return: null` or `return: v::empty` where `empty` is `null`) prints `null` on both Bun and Rust. A flow with no `return:` (or whose `return:` is omitted) prints nothing. This matches across both runtimes since `fnetai/cli#569` (before that fix, Rust printed nothing for both `null` and no return).

## Related

- `what-does-return-do-in-a-flow.md`
- `what-do-v-and-e-mean-in-a-flow.md`
- `return-in-the-same-step-as-another-action.md`
