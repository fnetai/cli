---
tags:
  - flownet
  - flow
  - steps
  - return
  - call
  - sub-flow

summary: |
  When a flow calls another flow of the same file, the result of the call is not the bare
  value but `{ type: 'return', value }`. Read the value with `result?.value`. A called flow
  that has no `return` gives `undefined`, which is why the `?.` is there. The branches of a
  `parallel` step give the same shape.

queries:
  # Questions
  - "How do I read the value a sub-flow returned?"
  - "What does a flow get when it calls another flow?"
  - "Why is the result of my sub-flow call an object with type and value?"
  - "Why do flows use result?.value?"
  - "How do I collect the values of parallel branches?"

  # Noun/keyword phrases
  - "result?.value"
  - "result.value"
  - "Result of a sub-flow call"
  - "type: return"
  - "Sub-flow return value"
  - "Result of a parallel step"

  # Imperative/task forms
  - "Read the result of a sub-flow"
  - "Call another flow and use its value"
  - "Return the value of a called flow"
  - "Read the values of parallel branches"

  # Symptoms
  - "The result of my sub-flow call is { type: 'return', value: ... }"
  - "My variable holds an object with type and value instead of the value"
  - "result.value fails when the called flow has no return"
---

# Read the value a called flow returned

A flow that calls another flow of the same file gets what `return` produced, not the bare
value:

```text
{ type: "return", value: 5 }
```

Read the value with `result?.value`.

```yaml
main:
  steps:
    - add-numbers:
        call: add          # the flow named add, below
        args:
          a: 2
          b: 3
        assign:
          - sum: e::result?.value

    - finish:
        return:
          sum: v::sum

add:
  params:
    - a
    - b
  steps:
    - calculate:
        return: e::v::a + v::b
```

```text
{
  sum: 5,
}
```

To hand the value straight on, return it in the same step:

```yaml
    - add-numbers:
        call: add
        args:
          a: 2
          b: 3
        return: e::result?.value
```

## Why `?.`

A called flow without a `return` gives `undefined`. `result.value` would then fail;
`result?.value` gives `undefined`.

## The branches of `parallel`

The result of a `parallel` step is a list with one item per branch, in the order the
branches are written. A branch that returned gives the same shape:

```yaml
    - load-all:
        parallel:
          - load-users:
              return: 2
          - load-products:
              return: 3
        result: counts

    - finish:
        return:
          users: e::v::counts[0].value
          products: e::v::counts[1].value
```

When a `parallel` step settles early — because a branch fails (`all`/`race`) or wins (`race`/`any`) — the remaining branches are fire-and-forget by default on both Bun and Rust: they keep running detached (may still mutate shared variables or perform side effects) and their own rejections are swallowed. Add `cancel: true` next to `parallel:` to opt into cancelling and awaiting losing branches before continuing. See `reference/flows.md` ("`parallel` ordering and sibling lifecycle").

## Related

- `does-return-end-the-whole-flow.md`
- `call-a-function-from-a-flow.md`
