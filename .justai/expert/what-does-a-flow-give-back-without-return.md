---
tags:
  - flownet
  - flow
  - steps
  - return

summary: |
  `return` is not required. A flow without it runs every step and gives nothing back: the
  command line prints no result, a program that calls `run()` gets `undefined`, and a calling
  flow gets `undefined` as the result of the call.

queries:
  # Questions
  - "Is return required in a flow?"
  - "What does a flow give back without a return?"
  - "What does a flow return when no step returns?"
  - "Why does my flow print nothing?"
  - "Is a return in a module or a parallel branch the result of the flow?"

  # Noun/keyword phrases
  - "Flow without return"
  - "No return step"
  - "Flow returns undefined"
  - "Empty result of a flow"

  # Imperative/task forms
  - "Write a flow that returns nothing"
  - "Make a flow print its result"

  # Symptoms
  - "fnet cli prints nothing"
  - "My flow runs but there is no output"
  - "run() of my flow gives undefined"
---

# What does a flow give back without `return`?

Nothing. `return` is not required: the flow runs every step and ends after the last one.

```yaml
main:
  steps:
    - first-step:
        assign:
          - message: Hello World!

    - last-step:
        assign:
          - done: true
```

| The flow is used | It gives |
| --- | --- |
| from the command line, `fnet cli` | no printed result |
| as a library | `undefined` from `run()` |
| from another flow | `undefined` as the `result` of the call |

A `return` inside a module or a branch of `parallel` does not count. It ends only that
module or branch, and its value is not the result of the flow.

If `fnet cli` prints nothing, look for the step that should return: a variable set with
`assign` is not a result until a step returns it.

```yaml
    - last-step:
        return: v::message
```

## Related

- `what-does-return-do-in-a-flow.md`
- `does-return-end-the-whole-flow.md`
- `read-the-value-a-called-flow-returned.md`
