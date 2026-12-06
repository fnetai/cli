---
tags:
  - flownet
  - node
  - python
  - runtimes
  - tags

summary: |
  A node can hold `src/index.js` and `src/index.py` side by side. A tag in the project file
  switches the runtime: `fnode build` builds the JavaScript variant, `fnode build --ftag py`
  the Python variant. Each variant gets the Layers of its own language.

queries:
  # Questions
  - "How do I write a Flownet node in Python?"
  - "How do I keep a JavaScript and a Python version of one node?"
  - "How do I build the Python variant of a node?"
  - "What does a Python node look like in Flownet?"
  - "What does fnode generate for a Python node?"
  - "Does a Python node have HTTP and MCP modes?"

  # Noun/keyword phrases
  - "src/index.py"
  - "def default"
  - "t::py::s::runtime.type: python"
  - "fnode build --ftag py"
  - "fnode create --runtime python"
  - "Python node"
  - "Node with two cores"
  - ".workspace/.conda"

  # Imperative/task forms
  - "Create a Python node"
  - "Add a Python Core to a JavaScript node"
  - "Build one node for JavaScript and for Python"
  - "Run the Python variant of a node"

  # Symptoms
  - "TypeError: default() got an unexpected keyword argument 'ftag'"
  - "My Python node receives numbers as text from the command line"
  - "fnode cli runs the wrong variant of my node"
---

# Keep a JavaScript and a Python Core in one node

## A Python node

```bash
fnode create --name hello-py --runtime python
```

The Core is a function named `default` in `src/index.py`:

```python
def default(name="world"):
    return {"message": f"Hello, {name}!"}
```

## Both in one project

```text
src/index.js     export default async ({ count = 1 } = {}) => { ... }
src/index.py     def default(count=1): ...
```

```yaml
# fnode.yml
name: free-port
features:
  t::py::s::runtime.type: python
```

```bash
fnode build              # the JavaScript variant
fnode build --ftag py    # the Python variant
fnode cli                # runs the variant of the last build
```

The two functions take the same arguments and return the same result. Neither is generated
from the other; each is written by hand, one with the other as reference.

## What the Python build writes

`.workspace/` then holds `pyproject.toml`, `setup.py`, a command line entry
`src/cli/index.py`, and a conda environment in `.conda/` with the packages the function
imports.

The Python Layers are thinner than the JavaScript ones today:

- There is a command line entry, and no HTTP or MCP mode.
- Every `--key value` reaches the function as a keyword argument, as text. `--count 2`
  arrives as `"2"`; convert it in the function.
- For the same reason do not give `--ftag` to `fnode cli` in the Python variant: it is passed
  on and the function fails with `unexpected keyword argument 'ftag'`.

## Related

- `what-is-a-reference-core.md`
- `which-runtimes-does-flownet-support.md`
- `what-is-the-workspace-folder.md`
