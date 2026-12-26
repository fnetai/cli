---
tags:
  - flownet
  - flow
  - expressions
  - variables

summary: |
  In a flow, `v::name` reads the variable `name`, and `e::` introduces a JavaScript
  expression in which `v::name` (or `v.name`) reads a variable. Params and results become
  variables. An `e::` expression that builds an object must be quoted.

queries:
  # Questions
  - "What do v:: and e:: mean in a flow?"
  - "How do I read a variable in a flow?"
  - "How do I write an expression in a flow?"
  - "How do I set a variable in a flow?"
  - "How do I return an object from a flow?"
  - "Should I write v::name or v.name inside e::?"

  # Noun/keyword phrases
  - "v::"
  - "e::"
  - "assign step"
  - "return step"
  - "Flow variables"
  - "Flow expressions"

  # Imperative/task forms
  - "Return an object from a flow"
  - "Read a variable in a flow"
  - "Write an expression in a flow"
  - "Set a variable with assign"

  # Symptoms
  - "Nested mappings are not allowed in compact mappings"
  - "The project does not load after I added an e:: expression"
---

# What do `v::` and `e::` mean in a flow?

| Prefix | Meaning | Example |
| --- | --- | --- |
| `v::` | read a variable | `v::greeting` |
| `e::` | a JavaScript expression; `v::name` reads a variable in it too | `e::v::greeting.toUpperCase()` |

Params, the `result` of a call and everything set with `assign` are variables. After `v::` (or
`for::`), write a variable path: a name, then `.key`, `[0]`, or `['any key']` (single quotes,
double quotes, or plain backticks), each optionally with `?.` before it (for example
`v::user.name`, `v::items[0]`, `v::o?.b`, `v::o['x]y']`, `v::s[0]`).

- **Operators and calls after `v::` are Bun-only.** On Bun, anything after `v::` is emitted as
  JavaScript, so forms like `v::k == 'a'` or `v::n + 1` work there. On Rust, anything that is not
  a variable path is refused at build time — write an `e::` expression instead (which is Rust code
  on Rust).
- **Hyphenated names after `v::` are Rust-only.** On Rust, `v::first-name` and `v::o.my-key` read
  that variable or key (and `v::n-1` builds with a warning). On Bun, a dash is a subtraction.

Inside `e::`, `v::greeting` and `v.greeting` read the same variable on Bun; `v::` does not depend
on the name of the variable in the generated code. `v::` inside a string or a regular expression is
text: `e::'v::greeting'` is those characters (from 1.28.0).

```yaml
main:
  params:
    - name
  steps:
    - greet:
        call: make-greeting
        args:
          name: v::name
        result: greeting
    - shout:
        assign:
          - loud: e::v::greeting.toUpperCase()
    - done:
        return: "e::({ greeting: v::greeting, loud: v::loud })"
```

`fnet cli --name Ada` prints:

```text
{
  greeting: "Hello, Ada!",
  loud: "HELLO, ADA!",
}
```

Put an `e::` expression that builds an object in quotes. Without them YAML reads the braces
as a map and the project does not load:

```text
Nested mappings are not allowed in compact mappings
```

## Related

- `call-a-function-from-a-flow.md`
- `reference/flows.md`, Writing `e::` expressions
- `create-your-first-flow.md`
