---
tags:
  - flownet
  - flow
  - call
  - params

summary: |
  A step with `call: make-greeting` runs the function in `src/make-greeting.js`. `args` is
  the object passed to it, `result` names the variable that keeps what it returns. `fnet build`
  creates the function file if it does not exist yet.

queries:
  # Questions
  - "How does a flow call a JavaScript function?"
  - "What is the call step in a flow?"
  - "How do I pass input to a flow?"
  - "What are params in a flow?"
  - "What do args and result mean in a call step?"
  - "Where do I write the function a flow calls?"

  # Noun/keyword phrases
  - "call step"
  - "call, args, result"
  - "params"
  - "src/make-greeting.js"

  # Imperative/task forms
  - "Call a local function from a flow"
  - "Pass input to a flow"
  - "Write the function a flow calls"
  - "Understand args and result in a call step"

  # Symptoms
  - "fnet build created an empty file in src"
---

# Call a function from a flow

```yaml
# fnet/flows.yaml
main:
  params:
    - name
  steps:
    - greet:
        call: make-greeting
        args:
          name: v::name
        result: greeting
    - done:
        return: v::greeting
```

| Part | Meaning |
| --- | --- |
| `params` | the inputs of the flow; `--name Ada` on the command line fills `name` |
| `call: make-greeting` | run the function in `src/make-greeting.js` |
| `args` | the object passed to the function |
| `result: greeting` | keep what the function returns as the variable `greeting` |

Run `fnet build` once. It finds the call and creates the file:

```js
// src/make-greeting.js
export default async (input)=>{
}
```

The build says so: `Note: created src/make-greeting.js for call: make-greeting, as no flow
and no function has that name.` When the name was meant to be another flow of the file and is
misspelt, the line is a warning and asks `Did you mean the flow '...'?`

Fill it in:

```js
// src/make-greeting.js
export default async ({ name = "world" } = {}) => {
  return `Hello, ${name}!`;
};
```

```bash
fnet build
fnet cli --name Ada
# Hello, Ada!
```

## Related

- `what-do-v-and-e-mean-in-a-flow.md`
- `call-a-published-node-from-a-flow.md`
- `create-your-first-flow.md`
