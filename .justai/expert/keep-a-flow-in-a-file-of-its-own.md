---
tags:
  - flownet
  - flow
  - call
  - src
  - file

summary: |
  A flow can stand in a file of its own: `src/<name>.yml` holds its `params` and `steps`, and
  a step runs it with `call: <name>`. The file is used when no flow of the flows file and no
  `src/<name>.js` has that name. The caller reads what it returned as `result.value`.

queries:
  # Questions
  - "Can I keep one flow in a file of its own?"
  - "Can a flow be kept in a file of its own?"
  - "How do I call a flow that is in another YAML file?"
  - "How do I split a flows file into several files?"
  - "What does call do when src has a .yml file with that name?"
  - "Can a flow call another flow by the name of its file?"

  # Noun/keyword phrases
  - "src/<name>.yml"
  - "a flow in a file of its own"
  - "call: <name> and src/<name>.yml"
  - "one flow per file"

  # Imperative/task forms
  - "Keep a flow in a file of its own"
  - "Call a flow by the name of its file"
  - "Replace a function in src with a flow"
  - "Move a flow out of the flows file"

  # Symptoms
  - "call runs an empty src/<name>.js and not my src/<name>.yml"
  - "call: <name> does not run src/<name>.yml"
  - "The build created src/<name>.js next to my src/<name>.yml"
---

# Keep a flow in a file of its own

Yes: a flow can stand in a file of its own in `src/`, and a step runs it by the name of the
file.

```yaml
# src/price-with-tax.yml
params:
  - price
  - rate: 0.2

steps:
  - compute:
      return: e::Math.round(v::price * (1 + v::rate) * 100) / 100
```

```yaml
# src/index.yml
main:
  steps:
    - total:
        call: price-with-tax        # runs src/price-with-tax.yml
        args:
          price: 50
        result: total

    - finish:
        return: e::v::total.value   # 60
```

The file holds one flow: `params` and `steps` at its top, with no name above them. The name
of the flow is the name of the file (`.yml` or `.yaml`).

## When the file is used

`call: <name>` looks for its target in this order:

1. a flow of that name in the flows file
2. the function in `src/<name>.js`
3. the flow in `src/<name>.yml`, then `src/<name>.yaml`
4. nothing found: the build creates `src/<name>.js` as an empty function

So the file is used only when nothing else has the name. The flow runs like any called
flow: `args` go to its `params`, it does not see the variables of the caller, and the caller
reads what it returned as `result.value`.

## When it is not run

| What you see | Why | What to do |
| --- | --- | --- |
| `call: <name> runs src/<name>.js, the empty function a build created` | an earlier build created the `.js` file, and a function wins over the flow file | delete `src/<name>.js` |
| `call: <name> does not run src/<name>.yml: the file has no steps: at its top` | the file is a data file or a flows file (it has `main:`) | put `params` and `steps` at the top of the file |
| `src/cli.yml is not run: 'cli' is the name of an entry of the package` | `main`, `cli`, `app` and `api` are the entries of the package | give the file another name |
| `The flow in src/<name>.yml has enabled: false` | the file is left out, as a flow with `enabled: false` is | remove `enabled: false` |

A file that cannot be read as YAML stops the build, with the name of the file.

## The other way: take the file into the flows file

A file from any folder can be given a name in the flows file. The path is read from the
folder of the flows file:

```yaml
# src/index.yml
with-tax: g::file://./price-with-tax.yml

main:
  steps:
    - total:
        call: with-tax
        args:
          price: 50
        result: total
```

## Before 1.28.0

The YAML file was not looked at: the build created an empty `src/<name>.js` next to it, and
the call gave nothing (fnetai/cli#10).

## Related

- `read-the-value-a-called-flow-returned.md`
- `call-a-function-from-a-flow.md`
- `reference/flows.md`, "How `call` finds its target"
- Examples: `fnet-reference/fnet/flow/03.yml`, `fnet-reference/fnet/flow/04.yml`
