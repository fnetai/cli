---
tags:
  - flownet
  - testing
  - bun
  - workspace
  - commands

summary: |
  Run project tests with `fnode bun test ../../tests` (or `fnet bun test ../../tests`).
  Two steps up (`../../`) reaches the project root from `.workspace/<name>/`. Pass a folder
  path rather than a glob like `*.test.mjs`, because the shell expands globs from the project
  root while `bun test` treats an unmatched pattern as a filter string.

queries:
  # Questions
  - "How do I run the tests of my project?"
  - "Why does fnode bun test ../../tests/*.test.mjs find no matches?"
  - "What replaced fnode node --test ../tests/*.test.mjs?"
  - "Why do I write ../../tests instead of ../tests?"

  # Noun/keyword phrases
  - "fnode bun test ../../tests"
  - "Test filter had no matches"
  - "Run tests in a Flownet project"

  # Imperative/task forms
  - "Run tests on a built Flownet node"
  - "Update test command in fnode.yml"

  # Symptoms
  - "Test filter \"../../tests/*.test.mjs\" had no matches"
  - "Unknown command: node"
---

# How do I run the tests of my project?

Use `bun test` through `fnode` (or `fnet`) and pass the **folder**, not a glob pattern:

```bash
fnode bun test ../../tests
```

In `fnode.yml`:

```yaml
commands:
  test:
    description: Run the tests on the built package (build first)
    usage: frun test
    steps:
      - fnode bun test ../../tests
```

## Why `../../tests`

`fnode bun` runs inside the project's active workspace, `.workspace/<name>/` (for example
`.workspace/bun/`). That folder is **two levels** below the project root:

- `../` is `.workspace/`
- `../../` is the project root, where `tests/` lives

## Why no `*.test.mjs` pattern

When you run `fnode bun test ../../tests/*.test.mjs` from the project root, your shell tries
to expand `../../tests/*.test.mjs` from the **project root** (not from `.workspace/bun/`).
Nothing matches there, so the literal text `"../../tests/*.test.mjs"` is handed to `bun test`.

Unlike the removed `node --test`, `bun test` does **not** expand glob patterns itself — it
treats `"../../tests/*.test.mjs"` as a substring filter and reports:

```text
Test filter "../../tests/*.test.mjs" had no matches
```

Passing the directory `../../tests` lets Bun discover and run every test file in that folder
(including `node:test` suites).

## Replacing `fnode node --test`

`fnode node`, `fnode npm`, and `fnode npx` were removed with the Node.js runtime
(`which-runtimes-does-flownet-support.md`). Replace:

| Before | Now |
| --- | --- |
| `fnode node --test ../tests/*.test.mjs` | `fnode bun test ../../tests` |
| `fnode bun test ../tests/*.test.mjs` | `fnode bun test ../../tests` |

`fnode migrate` / `fnet migrate` list these old test commands and print the new form
(without editing `commands:` for you).

## Related

- `run-npm-node-or-bun-inside-a-project.md`
- `what-is-the-workspace-folder-for.md`
- `from-which-folder-are-the-paths-of-a-project-file-read.md`
