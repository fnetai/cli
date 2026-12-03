---
tags:
  - flownet
  - flow
  - call
  - npm
  - node

summary: |
  A step with `call: npm:<package>` calls a node published on npm. There is no install
  step: the build sees the call and adds the package as a dependency.

queries:
  # Questions
  - "How does a flow call an npm package?"
  - "How do I use a published node in a flow?"
  - "Do I need to install a package before a flow calls it?"
  - "How do I reuse a Flownet node in a flow?"

  # Noun/keyword phrases
  - "call: npm:"
  - "call: npm:@fnet/yaml"
  - "npm: protocol"

  # Imperative/task forms
  - "Use an npm package in a flow"
  - "Call a node from a flow"
  - "Reuse a published node in a flow"
  - "Understand the npm: call"

  # Symptoms
  - "The dependency was added without an install"
---

# Call a published node from a flow

```yaml
# fnet/flows.yaml
main:
  steps:
    - settings:
        call: npm:@fnet/yaml
        args:
          content: "s::reply.lang: en"
        result: doc
    - done:
        return: v::doc.parsed
```

```bash
fnet build
fnet cli
```

```text
{
  reply: {
    lang: "en",
  },
}
```

`call: npm:@fnet/yaml` calls the default export of that package with `args` as its input. You
do not install anything: the build sees the call and adds `@fnet/yaml` to the dependencies.

Any package that exports one function taking one object can be called this way; Flownet
nodes are built to that shape.

## Related

- `call-a-function-from-a-flow.md`
- `what-is-a-node.md`
