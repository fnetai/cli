---
tags:
  - flownet
  - flow
  - steps
  - return

summary: |
  `return` ends a flow and names its result, as `return` does in a function. The value is
  what `fnet cli` prints, what `run()` gives a program that uses the flow as a library, and
  what a calling flow reads from `result.value`. Steps after a `return` do not run.

queries:
  # Questions
  - "What does return do in a flow?"
  - "What is the return step?"
  - "How does a flow give back a result?"
  - "Where does the value of return go?"
  - "What does fnet cli print?"
  - "Do the steps after a return run?"

  # Noun/keyword phrases
  - "return step"
  - "return block"
  - "Result of a flow"
  - "Output of a flow"
  - "Flow return value"
  - "--stdout-format json"

  # Imperative/task forms
  - "Return a value from a flow"
  - "End a flow with a result"
  - "Print the result of a flow as JSON"
  - "Use the result of a flow in a program"

  # Symptoms
  - "A step after return never runs"
  - "My flow stops at the first return"
---

# What does `return` do in a flow?

`return` ends the flow and names its result. It is to a flow what `return` is to a function.

```yaml
main:
  steps:
    - hello-world:
        return:
          message: Hello World!
```

## Where the value goes

| The flow is used | The value |
| --- | --- |
| from the command line, `fnet cli` | is printed |
| as a library | is what `run()` resolves to |
| from another flow | is in `result.value` of the call |

```bash
fnet cli --stdout-format json
```

```text
{
  "message": "Hello World!"
}
```

```js
import Engine from "my-flow";

const value = await new Engine().run();   // { message: "Hello World!" }
```

## It ends the flow

The steps after a `return` do not run.

```yaml
main:
  steps:
    - first-step:
        return: First!
    - second-step:     # never runs
        return: Second!
```

## Related

- `what-can-a-flow-return.md`
- `does-return-end-the-whole-flow.md`
- `read-the-value-a-called-flow-returned.md`
- `what-does-a-flow-give-back-without-return.md`
