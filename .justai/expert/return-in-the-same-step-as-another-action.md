---
tags:
  - flownet
  - flow
  - steps
  - return
  - assign
  - call

summary: |
  A step can do its action and return in one go: `assign` and `return`, or `call` and
  `return`. The order inside the step is fixed: the action, then `result`, then `assign`,
  then `return`. So the `return` of a step sees the variables that the same step set.

queries:
  # Questions
  - "Can a step assign and return?"
  - "Can I use assign with return?"
  - "Can I return in a call step?"
  - "In which order do assign and return run in one step?"
  - "Does return see the variables set in the same step?"
  - "Do I need a separate step to return?"

  # Noun/keyword phrases
  - "assign and return in one step"
  - "call and return in one step"
  - "Order of keys in a step"
  - "result, assign, return"

  # Imperative/task forms
  - "Assign a variable and return it in the same step"
  - "Call a function and return its result in the same step"
  - "Shorten a flow that ends with a return step"
---

# `return` in the same step as another action

A step can do its action and return in one go.

```yaml
main:
  steps:
    - hello-world:
        assign:
          - message: Hello World!
        return:
          message: v::message
```

With a call, `e::result` is the value the call gave:

```yaml
main:
  steps:
    - find-max:
        call: use:e::Math.max
        args:
          - 3
          - 42
        result: max
        assign:
          - doubled: e::v::max * 2
        return:
          max: v::max
          doubled: v::doubled
```

```text
{
  max: 42,
  doubled: 84,
}
```

## The order inside a step

1. the action (`call`, for example)
2. `result`
3. `assign`
4. `return`

The order in which you write the keys does not matter. `return` comes last, so it sees
every variable the step set.

## Related

- `what-does-return-do-in-a-flow.md`
- `what-can-a-flow-return.md`
