---
tags:
  - flownet
  - flow
  - steps
  - return
  - control-flow

summary: |
  A `return` ends the flow it is written in, however deep it is: inside a group of steps, a
  `for` loop, a branch of `if` or `switch`, `try` or `except`. Three places are different: in
  a flow called by another flow, in a branch of `parallel` and in a module, `return` ends only
  that flow, branch or module, and the rest goes on.

queries:
  # Questions
  - "Does return end the whole flow?"
  - "Does return in nested steps end only that level?"
  - "Can I return from inside a for loop?"
  - "Does return in a loop end the loop or the flow?"
  - "Can I return from an if branch?"
  - "Can I return from try or except?"
  - "Does return in a sub-flow end the calling flow?"
  - "Does return in a parallel branch end the flow?"
  - "What does return do inside a module?"

  # Noun/keyword phrases
  - "return in nested steps"
  - "return in a for loop"
  - "return in if else"
  - "return in try except"
  - "return in a sub-flow"
  - "return in parallel"
  - "return in a module"
  - "Early exit from a loop"

  # Imperative/task forms
  - "Stop a loop when the item is found"
  - "Leave a flow early"
  - "Return a different value in each branch"
  - "Return a fallback value when a step fails"

  # Symptoms
  - "The steps after my loop do not run"
  - "My flow continues after a return in a parallel branch"
  - "My flow continues after a return in a sub-flow"
---

# Does `return` end the whole flow?

Yes, with three exceptions.

| The `return` is in | It ends |
| --- | --- |
| a step of the flow | the flow |
| a group of steps (`steps`) | the flow |
| a `for` loop | the loop and the flow |
| a branch of `if` or `switch` | the flow |
| `try` or `except` | the flow |
| a flow called by another flow | the called flow only |
| a branch of `parallel` | that branch only |
| a module | the module only |

## Leave a loop early

```yaml
main:
  steps:
    - find-first-large:
        for:
          in: e::[3, 8, 12, 20]
          as: number
          steps:
            - check:
                if::e::for::number > 10:
                  return: for::number   # 20 is never checked

    - not-found:     # runs only when the loop ends without a return
        return: none
```

The flow returns `12`.

## The three exceptions

- **A called flow.** The calling flow goes on and reads the value from `result.value`.
- **A branch of `parallel`.** The other branches keep running. With the
  default strategy `all`, and with `allsettled`, the step after `parallel` runs when all are done.
  With `race` or `any` it runs as soon as one branch has won, while the others still run; with
  `cancel: true` they are stopped first. A branch that fails settles `all` and `race` at once.
- **A module.** The value goes to whoever called the module, as with a function.

## Related

- `what-does-return-do-in-a-flow.md`
- `read-the-value-a-called-flow-returned.md`
