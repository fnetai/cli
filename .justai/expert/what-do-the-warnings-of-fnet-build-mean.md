---
tags:
  - flownet
  - flow
  - build
  - warning

summary: |
  A line of `fnet build` that starts with `Warning:` means the flow was built, but a part of
  what is written in it is not read. The build does not stop. Each warning names the step and
  says what was left out; the table here gives what to change for each one.

queries:
  # Questions
  - "What do the warnings of fnet build mean?"
  - "Which mistakes in a flow does the build warn about?"
  - "Does a warning stop fnet build?"
  - "Is my flow built when fnet build prints a warning?"
  - "What is the difference between a warning and an error of fnet build?"

  # Noun/keyword phrases
  - "fnet build warnings"
  - "Warning: lines of fnet build"
  - "build warnings of a flow"
  - "Note: created src/"

  # Imperative/task forms
  - "Understand a warning of fnet build"
  - "Fix a warning of fnet build"
  - "Find what the build left out of my flow"

  # Symptoms
  - "Warning: step has more than one action"
  - "Building workflow failed! undefined"
  - "could not be written as JavaScript"
  - "Warning: a list item holds more than one step"
  - "Warning: no flows file found; building an empty main flow"
  - "Warning: flows: in fnet.yml is the text, which is not read as a file"
  - "Warning: step has an assign that is not a list"
  - "Warning: step has next, but no step with that name can be reached"
  - "Warning: the page of this project (dist/app) was not built"
  - "Browser build cannot require() Node.js builtin"
  - "Warning: step has next: \"end\". That ends the path at this step"
  - "Warning: form shows src/x.js, which holds an empty function and not a form"
  - "Note: created src/x.js for form: x, as no form has that name"
  - "Warning: sourcemap: is not read; it is true, false, none, linked, external or inline"
  - "Warning: sourcemap: is read by the bun runtime"
  - "Warning: icon: app.icon is ..., and no file is there"
  - "Warning: icon: app.icon is ..., which is not read"
  - "Warning: icon: ... a file of that name beside the page is the build's own"
  - "fnet build succeeded but my step did not run"
---

# What do the warnings of `fnet build` mean?

A warning means: the flow was built, and a part of what you wrote is not in it. The build
goes on, so a project that built before still builds. The line starts with `Warning:`, goes
to standard error, and names the step by its path: `/main/load/read`.

```text
Warning: step /main/price has more than one action (call, steps); it is built as 'call',
and 'steps' is ignored. A step does one thing: write the other as a step of its own.
```

| The build says | What is written | What to change |
| --- | --- | --- |
| `step ... has more than one action (call, steps)` | two actions in one step; the second is not run | make the second a step of its own |
| `a list item in ... holds more than one step` | two step names under one `- ` | start each step with `- ` |
| `flow 'main' has a params item with more than one key` | two params under one `- ` | one param per item |
| `step ... has an assign item with more than one key` | two variables under one `- ` | one variable per item |
| `step ... has an assign that is not a list` | `assign:` written as a map | write `- name: value` items |
| `step ... has modules next to 'steps'` | modules on a step that does not read them | define them in a step of their own |
| `step ... has new: next to call: use:e::Map` | with `new:`, `call:` names a method of the new object; the step builds and fails when it runs | `import: use:e::Map` with `new:`; `call: <method>` for a method of it |
| `step ... has next: "x", but no step with that name can be reached` | a `next` to a step outside its reach | name a step of the same list or of a containing one |
| `step ... has next: "end". That ends the path at this step; it does not go to the step named "end"` | `next: end` (or `stop`, `none`) where a step within reach has that name: the word ends the path (the flow, a round of a loop, a branch) and does not go to that step | give the step another name and name it in `next` |
| `step ... has wait: true, which is not the name of a signal` (or `signal:`) | a value that is not a name; it is not read, and the step does not wait (or signal) | `wait: next`, or a name such as `wait: order-ready` |
| `the page of this project (dist/app) was not built: ...` | bun runtime: the page could not be built because the code needs what only Node.js has (`Browser build cannot require() Node.js builtin` or `Browser polyfill for module "node:os" doesn't have ...`, as a flow that asks in a terminal does) and nothing in the project asks for a page; the library and the program are built | nothing, or `app: false` to leave the page out without the line. With `app: true`, a page of the project's own or a form step, the build stops instead |
| `no flows file found (looked at: ...)` | no flows where the CLI looks; an empty `main` is built | create the file, or point `flows:` at it |
| `flows: in fnet.yml is the text "..."` | a plain path in `flows:` | `flows: g::file://./<path>` |
| `sourcemap: "x" is not read; it is true, false, none, linked, external or inline` | bun runtime: a word for `features.sourcemap` the build does not know; the maps are written as when nothing is said (since 1.42.0) | one of those words (`say-whether-a-build-writes-source-maps.md`) |
| `icon: app.icon is ./x.svg, and no file is there` | `features.app.icon` names a path where no file is, read from the folder of the project file; the page has Flownet's icon (since 1.42.0) | the path of the file from the folder of `fnet.yml` (`give-the-page-of-a-project-an-icon.md`) |
| `icon: app.icon is 42, which is not read` | `features.app.icon` is not a path, an address, `false` or `none`; the page has Flownet's icon (since 1.42.0) | a file, `https://...`, `/favicon.ico`, `data:...`, `false` or `none` |
| `icon: app.icon is ./src/index.js, and a file of that name beside the page is the build's own` | the icon would be copied over an output of the build (`index.html`, `index.js`, `index.css`, `sw.js`, their maps); the page has Flownet's icon (since 1.42.0) | another name for the file of the icon |
| `features.<key> has no effect on the Rust runtime` | a setting that tunes something a Rust program does not have (`symlinks`, `app.extend`, `cli.node_options`); the program is complete without it | nothing, or say the setting for the Bun build only (`what-does-a-rust-build-do-with-a-setting-it-does-not-support.md`) |
| `form: x shows src/x.js, which holds an empty function and not a form` | a form step names a file that an earlier build created for a call, or that a `call:` of the same name uses | write a React component there, or delete the file and build again; when a `call:` names the same file, give the form or the function another name |

One line starts with `Note:` instead. `Note: created src/x.js for call: x` says that the
build made an empty function, because no flow and no function has that name. That is how a
new function starts, so it is not a warning. It becomes one when the name is close to a flow
of the file (`Did you mean the flow '...'?`), is `main`, or is a flow with `enabled: false`.

For a form step the note is `Note: created src/x.js for form: x, as no form has that name`.
The file it made is not an empty function but a small React component: it shows its own
path, the names of the props the step gave it, and a `Next` button that lets the step go on.
So a flow of forms can be walked through before any form is written.

An error is different: the build stops, and nothing is built. `Step /main/x has no action`
and `The flows file has no 'main' flow` are errors.

## `Building workflow failed! undefined`

`Building workflow failed! undefined` is what the Flownet CLI up to 1.38.0 said when it could
not write a step as JavaScript: the code it wrote for the step did not parse, and the build
ended without saying which step. Update the CLI: since 1.38.1 the build names the step,

```text
Building workflow failed! Step /main/make (new) could not be written as JavaScript: Unexpected token, expected ",", at line 39 of .workspace/bun/src/default/blocks/B_0_0_new.js.
    import {  as LIBRARY } from "yocto-queue";
```

with the file under `.workspace/` and, when the formatter found the fault, the line and its
text. The step has a form the build does not read, or the build wrote it wrongly: compare it
with the forms of its action in `reference/flows.md`, and report it when it is one of them.
The forms that ended this way and build since 1.38.1: `import: <package or file>` with
`new:`, and `modules:` next to `try`, `for`, `switch` or `if` (fnetai/cli#160).

The warnings exist from 1.28.0 on. Before it, only the `next` warning was printed, and the
other cases built without a word.

## Related

- `reference/flows.md`, section "What the build reports": the errors as well, and the rule
  behind each warning
- `call-a-function-from-a-flow.md`
- `create-your-first-flow.md`
- `say-whether-a-build-writes-source-maps.md`
- `give-the-page-of-a-project-an-icon.md`
