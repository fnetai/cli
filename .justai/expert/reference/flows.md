---
tags:
  - flownet
  - flow
  - fnet
  - reference

summary: |
  The reference for Flownet flows. A flow is a program written in YAML that the Flownet CLI
  compiles to JavaScript. This document covers where the flows file lives and how it is read,
  the flows in it, params, steps with their actions and modifiers, expressions, variables, how a
  flow runs (order, next, return, wait and signal, errors), how it is built and used, what the
  build reports (warnings and errors), and the known limits.

queries:
  # Questions
  - "What is a flow in Flownet?"
  - "How is a Flownet flow written?"
  - "Where does the flows file of a flow project live?"
  - "Which flows can a flows file have?"
  - "Which actions can a step of a flow have?"
  - "In which order does a step do its parts?"
  - "Can a steps group, an if step or a try step have its own assign and output?"
  - "How does a flow decide which step runs next?"
  - "How do the steps of a flow share data?"
  - "Can a flow call another flow?"
  - "How do command line flags reach a flow?"
  - "How is a flow built, run and used as a library?"
  - "What exit code does fnet cli give when the flow fails?"
  - "How do I give a flow a param value with a space?"
  - "What do the warnings of fnet build mean?"
  - "Which mistakes in a flow does the build warn about?"
  - "Can a step have two actions, such as call and steps?"
  - "How do wait and signal work in a flow?"
  - "Can a steps group, an if step or a try step wait for a signal?"
  - "Can call: use:e:: take an arrow function?"
  - "How do I create an object from a class with new in a flow?"
  - "How do I ask several questions in one prompt: step?"
  - "Why does fnet build warn 'prompt: received 2 top-level list items'?"

  # Noun/keyword phrases
  - "flows file"
  - "fnet/flows.yaml"
  - "main flow"
  - "cli flow"
  - "flow params"
  - "$params"
  - "step actions"
  - "step modifiers"
  - "v:: e:: for:: m::"
  - "e:: expression limits"
  - "flow variables"
  - "output and input between steps"
  - "print_steps"
  - "fnet build --flow"
  - "build warnings"
  - "one action per step"
  - "wait: next and signal: next"
  - "wait: order-ready and signal: order-ready"
  - "How do I give a signal a name?"

  # Imperative/task forms
  - "Write a flow"
  - "Understand how a flow runs"
  - "Give a flow parameters with defaults"
  - "Call another flow from a flow"
  - "Keep the flow YAML in src/"
  - "Use a built flow as a library"

  # Symptoms
  - "Undefined step type."
  - "Warning: step has more than one action"
  - "Step has no action"
  - "Step is empty; check the indentation"
  - "The flows file has no main flow"
  - "no flows file found; building an empty main flow"
  - "created src/name.js for call"
  - "Invalid escape sequence \\d in a flows file"
  - "a shell or fetch step with next does not run"
  - "assign sets nothing"
  - "null is not an object (evaluating 'step[stepName].hasOwnProperty')"
  - "fnet cli prints nothing"
  - "v:: is undefined in a called flow"
  - "onerror is ignored inside a for loop"
  - "the flow hangs on wait: next"
  - "wait: next on a steps group does not run its steps"
  - "SyntaxError: Unexpected token in a call block with an arrow function"
  - "gt is not defined in a retry step"
  - "a step with enabled: false still runs"
  - "the assign of a steps group or an if step did not run"
  - "my step ignores one of its keys"
  - "call main from another flow returns undefined"
  - "an empty src/main.js appeared after fnet build"
  - "Unterminated string constant in a generated block"
  - "a regular expression in e:: does not match"
  - "It&#39;s in my param default"
  - "fetch() URL is invalid"
  - "fnet cli exits with 0 although the flow failed"
  - "a param value arrives with double quotes around it"
---

# Flows

A flow is a program written in YAML. It is a list of steps, and each step does one thing: it
sets variables, calls a function, a package or another flow, branches, loops, runs things in
parallel, catches an error, or returns a value. The Flownet CLI compiles the YAML to
JavaScript in `.workspace/`. The result is used like any built node: as a command line
program or as a library.

The YAML is the source; the generated JavaScript is never edited. A step can still call
JavaScript functions kept in `src/`, but expressions, branches, loops and called flows let the
YAML carry most of the logic itself. The direction of Flownet is a flow project with no step
code at all.

## A complete flow

```yaml
main:
  params:
    - items:
        - name: book
          price: 12
          qty: 2
        - name: pen
          price: 2
          qty: 5
    - currency: EUR
  steps:
    - start:
        assign:
          - total: 0

    - add-lines:
        for:
          in: v::items
          as: item
          steps:
            - add-line:
                assign:
                  - total: e::v::total + for::item.price * for::item.qty

    - apply-discount:
        call: discount          # the flow below, not a function in src/
        args:
          total: v::total       # becomes the param total of discount
        result: discounted

    - finish:
        return:
          total: e::v::discounted?.value.total
          note: e::v::discounted?.value.note
          currency: v::currency

discount:
  params:
    - total
  steps:
    - check:
        if::e::v::total > 30:
          return:
            total: e::v::total * 0.9
            note: 10% off
        else:
          return:
            total: v::total
            note: no discount
```

```bash
fnet build
fnet cli
```

```text
{
  total: 30.6,
  note: "10% off",
  currency: "EUR",
}
```

The file holds two flows. `main` runs: it adds up the order lines in a `for` loop, calls the
flow `discount` and returns what came back. `discount` branches with `if`/`else` and returns
from either branch. Each part is explained below. This flow is
`fnet-reference/fnet/flow/01.yml` in the CLI repository. The other reference flows mentioned
below are in the same place, in `fnet-reference/fnet/`.

## The flows file

### Where it is

A flow project has a project file, `fnet.yml`. The CLI takes its flows from the first of
these places that is set:

| Order | Where | Typical use |
| --- | --- | --- |
| 1 | `fnet build --flow <file>` | build one file, an example for instance |
| 2 | `flows:` in `fnet.yml` | `flows: g::file://./src/index.yml`, as `fnet create` writes it, or flows written inline |
| 3 | `main: <file>` in `fnet.yml` | a file name |
| 4 | `fnet/flows.yaml` | the layout of projects made before 1.28.0 |
| 5 | `flow.main.yaml` | the oldest name |
| 6 | `src/index.yml`, then `src/index.yaml` | a project without a `flows:` line |

- `flows:` has to be the flows themselves, which is what `g::file://` gives. A plain path
  (`flows: ./src/main.yml`) is not read as a file. The build warns, and names the form to
  write: `flows: g::file://./src/main.yml`.
- When none of the places gives a flow, the project builds an empty `main`, so `fnet cli`
  prints nothing. The build warns: `no flows file found (looked at: fnet/flows.yaml,
  flow.main.yaml, src/index.yml, src/index.yaml); building an empty main flow.` A misspelt file name in `main:` ends the same
  way, and the warning names that file.
- A build stops when the project cannot be read, and the reason is its message: a `--flow`
  file that does not exist (`Flows file not found: ...`), a folder without `fnet.yml`, or a
  YAML error, which names the file, the line and the column.
- Before 1.28.0 (fnetai/cli#18) the plain path and the missing file gave no warning, and a
  build that could not read the project went on and ended with an unrelated message:
  `fetch() URL is invalid`, or `Failed to parse URL from undefined/v1/atom/get?id=undefined`.

Two layouts are in use, and both stay valid:

- `src/index.yml`, with `flows: g::file://./src/index.yml`. The flow YAML sits in `src/`,
  next to the functions it calls: the YAML is the source of a flow project. This is what
  `fnet create` writes, and the file can have any name (`src/<name>.yml`).
- `fnet/flows.yaml`, with `flows: g::file://./fnet/flows.yaml`. This is what `fnet create`
  wrote before 1.28.0 (fnetai/cli#10). Nothing has to be moved.

`src/` can hold more than the flows file: a flow kept in a file of its own, which steps
call by the name of the file (see How `call` finds its target).

### How it is read

The file is read through `@fnet/yaml` before it is compiled, so the `@fnet/yaml` prefixes work
in it:

- `t::<tag>::<key>` keeps the key only when that tag is on. A build turns on the tags given
  with `--ftag`, and always the platform (`darwin`, `linux`, `win32`) and the architecture
  (`arm64`, `x64`).
- `g::file://<path>` takes content from another file.
- `s::a.b` sets a nested key.

These are resolved when the file is read. The flow prefixes (`v::`, `e::` and the others, see
Expressions) are compiled into the program and work when it runs.

### What is in it

Every top-level key is a flow, except seven: `$meta`, `$play`, `$project`, `$features`,
`$input`, `$output` and `$commands`. The compiler skips these. `$meta` describes the file
(subject, tags, queries), and the Flownet expert reads it; `$play` holds the play lists
(`reference/play.md`).

| Flow | Role |
| --- | --- |
| `main` | required. The flow that runs: the library entry, and the command line program and the app unless they have their own flow |
| `cli` | if present, the command line program runs it instead of `main` |
| `app` | if present, the app entry runs it instead of `main` |
| any other name | a flow that other flows call with `call: <name>` |

`main` itself cannot be called from another flow. When `main` and `cli` need the same work,
both call a third flow. Reference: `flow/02.yml`.

So one project can meet its user in the terminal with its `cli` flow and in a page with its
`app` flow, and be a library with `main`. `reference/forms.md` covers this, the form step and
what `features:` on a flow can say (`server: true`; for the screens of a flow `progress`
(`true` or a kind: `steps`, `dots`, `count`, `ring`), `back: true` and `transition`). Reference: `flow/05.yml`, `flow/06.yml`.

A flows file without `main` stops the build: `The flows file has no 'main' flow; main is
required (cli and app are optional).` Before 1.28.0 the bundler failed instead, with
`ModuleNotFound resolving "./src/default/index.js"`.

A flow has `params` (its inputs) and `steps`. With `enabled: false` the flow is left out of the
build. With `tool:` it is a tool of the MCP server of the project, named after
the flow, its params the input schema of the tool (`reference/mcp.md`, `mcp/02.yml`). With
`skill:` it is a skill of the A2A agent of the project (`reference/a2a.md`, `a2a/01.yml`); with
`agent:`, the front desk of that agent, which takes the messages that name no skill
(`a2a/06.yml`). With `resource:` it is a resource of the MCP server, read by its URI
(`mcp/10.yml`), and with `prompt-template:` a prompt of it, a ready-made request whose
arguments are the params (`mcp/11.yml`). A tool can say which resources a call of it changes
(`changes:`, `mcp/14.yml`), and a resource that it changes by itself (`updates:` with `every:`
or `watch:`, `mcp/15.yml`): the server then tells the clients that subscribed
(`tell-mcp-clients-when-a-resource-changes.md`).

## Params

```yaml
main:
  params:
    - name              # no default
    - greeting: Hello   # a default
    - times: 2
    - tags: [flow, params]
```

- One param per list item. A param without a default is `undefined` unless the caller gives
  it. An item with two keys (`greeting: Hello` and `times: 3` under one `-`) declares only the
  first; the build warns and names both.
- A default is any YAML value: text, number, boolean, list, map. It reaches the flow as
  written: quotes, `&`, `<`, `>`, a backslash, several lines (`params/02.yml`). Before 1.28.0 a
  text default was HTML-escaped (`It's me` gave `It&#39;s me`, fnetai/cli#14), a backslash in
  it began a JavaScript escape, and a default of several lines broke the build.
- Param keys are dot-prop paths (the same path syntax as `assign:`): `.` nests into objects,
  `\.` gives a literal dot, `\\` gives a literal backslash, and `\[` / `\]` give literal
  brackets. Writing `\` before any other character (such as `a\b`) unescapes to that character
  (`ab`); the build warns and suggests `a\\b` when a literal backslash is intended. On input
  lookup, a param **with a default** reads its key raw on the input object (`a.b` reads flat
  `input["a.b"]`), whereas a param **without a default** reads its input as a dot-prop path
  (`a.b` reads `input.a.b`; `x\.y` reads flat `input["x.y"]`).
- A flow takes params only when it declares `params:`. A flow without them gets nothing, from
  the command line or from a caller.
- `v::$params` holds everything the caller gave, declared or not, without the defaults.
- The caller gives the params in one of three ways:
  - **As command line flags:** `fnet cli --name Ada --times 5`. The program parses the flags
    (against the `input:` schema of `fnet.yml` when there is one) and passes them to the flow
    as its params. What a flag becomes:
    - a number becomes a number;
    - a repeated flag (`--tag a --tag b`) becomes a list;
    - a bare flag (`--force`) becomes `true`;
    - anything else, a JSON list or map included, stays text.
  - **As the object passed to `run()`,** when the flow is used as a library.
  - **As `args` of the step that calls the flow.**

Reference: `params/01.yml`.

## Steps

```yaml
steps:
  - <name>:
      <action>: ...
      <modifier>: ...
```

`steps` is a list, and each item is a map with one key: the name of the step. The name is what
`next:` jumps to, and it appears in the step path that `print_steps` prints.

- The keys of a step stand under its name, one level in. Keys at the level of the name leave
  the step empty, and the build stops: `Step 'start' in /main is empty; check the indentation
  of the keys under it.`
- An item with two names holds two steps where one was meant. Only the first is read, and the
  build warns: `a list item in /main holds more than one step (first, second)`. Each step
  starts with `- `.

In a list of
steps, a step with `enabled: false` is left out: it is not built, so it does not run and
nothing can jump to it. That holds for the steps of a flow, of a `steps` group and of a `for`
body, and for the branches of `parallel` (`enabled/02.yml`). `enabled` is read when the flow is
built, and only the value `false` switches a step off; for a decision made while the flow
runs, use `if`. Before 1.28.0, `enabled: false` was ignored in a `for` body and in a `parallel`
branch (fnetai/cli#16).

### Actions

The action is the key that says what the step is. A step has one action.

| Action | Does | Reference |
| --- | --- | --- |
| `assign` | sets variables | `assign/` |
| `output` | passes a value to the next step, which reads it as `input` | `output/` |
| `return` | ends the flow with a value | `return/` |
| `call` | calls a function or binary and keeps its value. Targets: a function in `src/` (`call: name`), an npm package (`npm:`), a Node.js module (`node:`), an `fbin`-installed Flownet binary (`bin:<name>`, Bun runtime, `call/1` protocol; see `call-a-node-binary-from-a-flow.md`), a JavaScript expression (`use:e::...`), or another flow of the file | `call/` |
| `new` | creates an object from a class; with `call` next to it, calls a method of the new object | `call/08.yml` |
| `config`, `yaml`, `shell`, `fetch`, `ai` and others | shorthand for calling a Flownet package: `yaml: <file>` is `call: npm:@fnet/yaml` | |
| `http` | makes an HTTP request | |
| `pipeline` | runs a static literal executable (`~` expanded), writes `input` to stdin, and reads stdout as JSON (default) or `format: text`. Supports `args`, `env` (`null`/`undefined` values omitted), `cwd`, and opt-in `timeout` (ms or `"500ms"` / `"30s"` / `"2m"` / `"1h"`), `stderr: forward` (live `[<step>] ` stderr forwarding; default discards on success and includes full stderr on failure), and `isolate: true` (the program leads a process group of its own: it does not hear the terminal's Ctrl+C, and the flow tells it). Ctrl+C, SIGTERM and `timeout:` end the program with everything below it: `what-happens-to-the-programs-of-a-flow-when-it-is-told-to-end.md`. Throws `PipelineError` (`code`: exit code, signal name, `TIMEOUT`, `CANCELLED`, `INVALID_OUTPUT`, `SPAWN_ERROR`, `INVALID_BINARY`; plus `stderrTail`). Under default JSON format, if the binary exits `0` with empty stdout and non-empty stderr, `PipelineError` (`code: INVALID_OUTPUT`) reports `Pipeline '<binary>' printed no output: <stderr tail>` (redacted 4096-byte tail). Under `format: text`, empty stdout stays a valid result even when stderr has warnings — set `stderr: forward` to surface stderr live. | `pipeline/01.yml` |
| `if`, `elseif`, `else` | runs the first branch whose condition holds | `if/` |
| `switch` | the same, as a list of `condition:` branches with an optional `default` | `switch/` |
| `for` | runs its steps once for each item of `in`. `as` names the item, which the steps read as `for::<name>`; it is required, and the build stops with `requires 'as'` without it | `for/` |
| `steps` | a group of steps | `steps/` |
| `parallel` | runs its branches on one deterministic FIFO queue per run on both Bun and Rust (one leaf step per turn, written order at start; `all`, `race`, `any`, `allsettled` — any other name runs as `all` unless `cancel: true` is set, which stops the build). Use `unordered: true` to take branches out of the queue (on Rust, this also lets them run across cores) and `cancel: true` to opt into cancelling and awaiting losing branches. See "`parallel` ordering and sibling lifecycle" below | `parallel/` |
| `next` | jumps to another step | `next/` |
| `try`, `except` | runs `except` when a step in `try` fails (both Bun and Rust refuse `except: null` at build time with `has no except child`) | `try/` |
| `raise` | throws an error: a text is its message; an object gives `message` and what the error is called and carries (`name`, `code`, `status`) | `try/`, `try/11.yml` |
| `retry` | runs the rest of the step again when it fails | `retry/` |
| `schedule` | makes the rest of the step a task that runs by a cron; the flow goes on at once | `schedule/01.yml` |
| `wait`, `signal` | `wait: next` holds a step until another step gives `signal: next` | `wait/` |
| `receive` | the run waits for a message or a time in a host that keeps runs (an Atom), and goes on at the step after it in the next leg; only a step of the flow itself, and alone on its step; see `receive-a-message-at-a-step-of-a-run.md` (since 1.49.0); with `ask:` a person answers it (a User Task), see `ask-a-person-at-a-step-of-a-run.md` (since 1.51.0) | `host/04.yml`, `host/06.yml` |
| `form` | shows a form in the app and waits for it; see `reference/forms.md` | `form/` |
| `modules` | defines small functions written as steps; the other steps call one through `m::<name>` when it has `export` | `modules/` |

The shorthand keys are `config`, `yaml`, `prompt`, `html-link`, `html-script`, `http-server`,
`shell`, `list-files`, `up-list-files`, `ollama-chat`, `ai`, `invoke`,
`fetch` and `filemap`.

**How `call` finds its target.**

1. It first looks for a flow of that name in the flows file.
2. If there is none, it calls the default export of `src/<name>.js`.
3. When that file does not exist, it runs the flow in `src/<name>.yml` (or `.yaml`).
4. When that does not exist either, the build creates `src/<name>.js` as an empty function,
   ready to be filled in.

A flow in a file of its own (`flow/03.yml`):

- The file holds one flow: `params` and `steps` at its top, with no name above them. The
  name is the name of the file. A flows file (one with `main:`) is not run this way; the
  build warns and goes on to step 4.
- It is a called flow like any other: `args` go to its `params`, it does not see the
  variables of the caller, and the caller reads what it returned as `result.value`. So a
  function replaced by a flow of the same name gives its value one level deeper.
- The name is a plain file name in `src/`, without a folder. `main`, `cli`, `app` and `api`
  are not taken from a file: flows of those names are the entries of the package, and a
  file does not become one because a step calls it. The call goes on to step 4, and the
  build says why: `src/cli.yml is not run: 'cli' is the name of an entry of the package`.
- Only a `call` step that is built asks for the file. A `call` key in data (in `args`, in
  what a step returns), in a step with `enabled: false`, or next to an action that wins
  over it does not.
- A file that cannot be read as YAML stops the build, with the name of the file. A file
  with `enabled: false` at its top is left out, as a flow of the flows file is, and the call
  goes on to step 4.
- An empty `src/<name>.js` that an earlier build created (step 4) still wins over the YAML
  file (step 2). The build warns: `call: <name> runs src/<name>.js, the empty function a
  build created, and not the flow in src/<name>.yml`. Delete the `.js` file to run the flow.
- The same file can be taken into the flows file under any name, from any folder:
  `with-tax: g::file://./price-with-tax.yml` (`flow/04.yml`). The path is read from the
  folder of the flows file.
- Before 1.28.0 (fnetai/cli#10) step 3 did not exist: the build created an empty
  `src/<name>.js` next to the YAML file.

So a misspelt flow name becomes an empty function that returns `undefined`. `call: main`
goes the same way, because `main` is not a callable flow. The build says what it created:
`created src/discont.js for call: discont, as no flow and no function has that name.` When a
flow of the file has a name close to it, the message asks: `Did you mean the flow
'discount'?` Before 1.28.0 the file appeared without a word.

**`schedule`.**

- `schedule: "*/5 * * * *"` is a cron of five fields (minute, hour, day, month, weekday), or
  of six with the seconds first; `schedule: { cron, timezone, enabled }` is the long form
  (`enabled: false` sets nothing, and the flow goes on).
- The rest of the step is the task. The step is over when the task is set, not when it has
  run: the flow goes on to its next step at once. The task runs in the same flow and reads
  and sets its variables. A run of the task that fails is written on the standard error, and
  the next run comes.
- `next:` of the step is followed when the task is set. `return:` on the step is given by the
  flow when the task is set (the flow ends there and its task stays), and what a run of the
  task returns goes nowhere. `sleep:` on the step waits twice, once when the task is set and
  once in each run, as before.
- `print:` and `assert:` are the task's, said each time it runs. Up to 1.37.0 they were also
  written into the step itself as they stood, not read as expressions: with `e::` or `v::`
  the build failed, a plain text (`print: hello`) failed the run when the task was set, and
  only a value that is JavaScript as it stands (`print: 1`) ran, once more when the task was
  set. That extra time is gone.
- The task lives as long as the program that runs the flow: a command line program with a
  schedule does not end by itself. A run that is stopped (the `signal` the engine was given: a
  cancelled call of a tool, a cancelled task) stops its tasks (since 1.38.0; before, each run
  of the task then failed with `RUN_STOPPED`). A flow has no step that stops a task it set.
  In a tool of the MCP server, a call of a 2026-07-28 client ends its signal when it
  returns, so a task set in the call stops then; a 2025 client's does not. A schedule belongs
  to a program that stays, not to a call.
- The build adds the package `node-cron` to the project.

Reference: `schedule/01.yml`.

**`call: use:e::` and `new`.**

- Next to `import: npm:<package>` (or `from: npm:<package>` alone), `call: use:e::<member>`
  calls a part of the package (with `from:` and `import: <name>` it is a part of that named
  export): a member of what the package gives by default (`import: npm:chalk` with
  `call: use:e::bold`), or one of its named exports (`import: npm:dot-prop` with
  `call: use:e::getProperty`). The step looks in both, in every library of a build
  (since 1.38.1, `call/11.yml`). Before, the ES module library read the default alone and
  failed for a package without one (`does not provide an export named 'default'`), and the
  CommonJS library of bun read what `require()` gives and failed for a member of the default
  (fnetai/cli#157). A named export can also be taken by its name alone
  (`import: npm:dot-prop` with `call: getProperty`). With a non-empty `import:`,
  `call:` names something in that module (never a flow of the same name). With `from:` alone
  (no `import:`, and not `call: use:e::<member>`, `new:`, or a `form:` step), the Bun build
  ignores the name in `call:`, calls the module's default export, and prints a warning
  advising `import: <module>` with `call: <name>`; the Rust build refuses that form. An empty
  `from:` (null) or `import: ''` counts as not written, so `call:` still calls the flow.

- What follows `use:e::` is a JavaScript expression that gives a function: a name
  (`use:e::Math.max`, `call/01.yml`) or a function written in place
  (`use:e::(ms => new Promise(done => setTimeout(done, ms)))`, `call/07.yml`).
- `new` makes an object from the class that `import` names. The value of `new` goes to the
  constructor. With `call` in the same step, `call` names a method of the new object
  (`call/08.yml`). `import` names:
  - a class that JavaScript knows by name: `import: use:e::Set`;
  - the class a package gives by default: `import: npm:yocto-queue`;
  - the class a file of `src/` gives by default: `import: tally` (`src/tally.js`);
  - a named class of a package: `from: npm:<package>` with `import: <name>`.

  The second and the third since 1.38.1 (`call/10.yml`); before, the build wrote an import
  of no name, or of the name of the method, and stopped. `call: npm:<package>` next to `new:`
  is no form (`call:` is a method there): the build stops and names the form that is meant.
- A class of a package: `from: npm:<package>` with `import: <name>`, or `import: default` for
  the class the package gives by default, and `new:` (`call/09.yml`, which also plays the
  three ways of calling a package in the CommonJS library of a project).
- The numbers of `retry` (`attempts`, `delay`, `maxDelay`) and of `sleep` can be `e::`
  expressions (`retry/03.yml`). Without them, `retry` tries 3 times and waits 1000 ms before
  the second try. `delay: 0` tries again at once; `attempts: 0` stops the build.
- Before 1.28.0 (fnetai/cli#37) these expressions were written into the program as HTML:
  with `=>`, `<`, `>`, `&` or a quote in them, a `call` or a `sleep` stopped the build with a
  `SyntaxError`, and a `retry` built and then failed with `gt is not defined`.

**Modules.**

- A `modules` step defines functions written as steps: each key is a name, and under it stands
  one step, or `steps` with several (`modules/01.yml`, `modules/03.yml`).
- With `export: true` the other steps reach the module as `m::<name>`; with `export: <name>`,
  under that name. Without `export` no other step can call it.
- `input` is the first argument, `args` holds all of them. `return` gives the value to the
  caller, and the flow goes on.
- A module runs in the flow that defines it: it reads the variables of the flow, and a
  variable it sets is a variable of the flow.
- Call it with `call: use:m::<name>` and `args`, or inside an expression. A module runs steps,
  so the call gives a promise: `e::await m::double(21)`,
  `e::await Promise.all(v::prices.map(p => m::double(p)))` (`modules/02.yml`). Before 1.28.0
  the call inside an expression did not work: `await m::double(21)` gave the promise itself.
- A key written `m::<name>` inside the values of a step makes a module on the spot: the value
  under that key is a function that runs what is written there (`return/23.yml`).

**One action per step.**

- A step with none of the action keys stops the build: `Step /main/just-print has no action
  (it has: print). Give it one, such as call, assign, steps, if, for or return.` `print`,
  `assert`, `sleep`, `args` and `result` are added to an action; they are not steps of their
  own. `try` and `except` are written together.
- A step with two actions, `call` and `steps` for instance, builds as one of them and does not
  run the other. The build warns and names both: `step /main/both has more than one action
  (call, steps); it is built as 'call', and 'steps' is ignored.` Write the other as a step of
  its own; to keep them together, make a group and put the call in it (`steps/08.yml`).
- `receive` is read before all of them, and is alone on its step: what else the step has that
  does work is refused by name (since 1.49.0).
- The one that is built is the first in this order: `try`, `switch`, `if`, `for`, `retry`,
  `schedule`, `parallel`, `pipeline`, `http`, `call`, `new`, `raise`, `form`, `steps`, the
  shorthand keys. Then come the keys that are steps of their own only when no action is there:
  `signal`, `wait`, `next`, `modules`, `assign`, `output`, `return`.
- Some keys share a step on purpose:
  - `retry` and `schedule` take the rest of the step as what they repeat or schedule, so
    `retry: 3` next to a `call` is right. Next to `try`, `switch`, `if` or `for` they are not
    read, and the build warns;
  - `new` next to `call` makes an object from the class first, and `call` names the method of
    it to call;
  - `signal`, `wait` and `next` work next to any action: a `steps` group or a shorthand key
    such as `fetch` does its work, then signals, waits or jumps (`steps/07.yml`,
    `wait/02.yml`, `next/07.yml`);
  - `modules` can sit on a step with another action, also next to `try`, `for`, `switch`
    and `if` (since 1.38.1, `modules/04.yml`; before, the build of such a step stopped
    without naming it), but not next to `steps`, `parallel`, `pipeline` or `raise`: there
    the modules are not read, and the build warns. A step inside calls the modules of the
    steps around it as well as its own, its own first (since 1.38.1; before, a step with
    modules of its own did not see those around it).
- Before 1.28.0 (fnetai/cli#18):
  - the step without an action failed with `Undefined step type.`, which did not name it;
  - the second action was dropped without a warning;
  - a shorthand key next to `next`, `signal`, `wait` or `modules` was itself dropped: a step
    with `fetch` and `next` only jumped. A `steps` group next to `signal` was dropped the same
    way.

### Modifiers

`assign`, `output`, `return` and `next` are actions when a step has nothing else. Next to
another action they are modifiers. These keys can be added to an action:

| Key | Does |
| --- | --- |
| `result: <name>` | keeps the value of the action as a variable (`call`, `new`, `http`, `pipeline`, `parallel`) |
| `assign` | sets variables after the action |
| `output` | passes a value to the next step as `input` |
| `return` | ends the flow with a value after the action |
| `next: <name>` | goes on with that step instead of the following one |
| `onerror` | short form of `try`/`except` for this one step |
| `print` | prints a value when the step is done |
| `assert` | `[condition, message]`: fails the step when the condition is false |
| `sleep` | waits so many milliseconds before the step; a number or an `e::` expression (`retry/03.yml`) |
| `page: { title: <text> }` | sets the title of the browser page when the step starts (`form/41.yml`; see "The title of the page" in `forms.md`) |
| `enabled: false` | leaves the step out |

The parts of a step run in this order, whatever order the keys have in the YAML:

1. `sleep`
2. `page`
3. the action
4. `result`
5. `assign`
6. `signal`
7. `print`, then `assert`
8. `wait`: the step is held here until a signal comes
9. `return`; without it, `next` or the following step

So `return` sees every variable that the step set.

This holds for steps that contain steps too: a `steps` group, `if`/`switch` and
`try`/`except`. Their action is to run their steps, and their own `assign`, `output`,
`signal`, `print`, `assert` and `wait` come when those are done:

- on a `steps` group, after its last step (`steps/04.yml`, `steps/05.yml`);
- on `if`/`switch`, after the branch that ran, or after none when no condition holds
  (`if/06.yml`, `switch/04.yml`); also when the step is the last of its list, in a `for` body
  for instance (`if/07.yml`);
- on `try`/`except`, after `try` when nothing failed and after `except` when it caught an
  error (`try/10.yml`).

Then the step follows its own `next`, or the flow goes on with the following step.

- The `output` of such a step is what the next step reads as `input`. Without it, the
  `output` of the last step inside goes on to the next step, as it does when the step has no
  modifiers (`output/06.yml`).
- A step inside that leaves early, with `next` to a step outside or with `return`, does not
  come back to them (`steps/06.yml`).
- When a step inside ends the path with `next: end`, they still run before the path ends.

`raise` takes no modifiers.

Before 1.28.0 (fnetai/cli#17) these steps skipped their own `assign`, `output`, `print` and
`assert` when the flow went on: a `steps` group and `try`/`except` ran them only when no step
followed or when they had their own `return`, and `if`/`switch` only when no branch ran or
when they had their own `return`. So an `assign` on an `if` step never ran after a branch.

## Values and expressions

A value written plainly is that value: `name: Ada`, `count: 3`, a map or a list. A value with
one of these prefixes is computed when the step runs:

| Prefix | Means | Example |
| --- | --- | --- |
| `v::` | a variable | `v::total`, `v::user.name` |
| `e::` | a JavaScript expression | `e::v::total * 0.9` |
| `for::` | the item of the enclosing `for` | `for::item.price` |
| `m::` | an exported module | `call: use:m::double`, `e::await m::double(21)` |
| `f::` | a function the form on the screen gave to the flow | `call: use:f::setTitle` |

Inside `e::` the other prefixes are parts of the expression: `e::v::a + v::b` adds two
variables. These names are available too:

| Name | Is |
| --- | --- |
| `v` | the variables: `e::v::total` and `e::v.total` both read `total` |
| `input` | what the step before passed on with `output` |
| `result` | the value of the action of the same step, for `call`, `new`, `http`, `pipeline` and `parallel` |
| `error` | the caught error, inside `except` and in the steps after it on the same path |

**Writing `e::` expressions.** The text after `e::` is JavaScript, written as in a `.js` file.
YAML reads the value first, so:

- Quote the whole value when it contains a colon followed by a space, an object literal for
  instance. Unquoted, YAML reads it as a map (`expression/01.yml`):

  ```yaml
  return: "e::({ total: v.total, currency: v.currency })"
  ```

- Strings can be written with single quotes, double quotes or backticks
  (`expression/02.yml`).
- Inside an expression, `v::name` reads a variable, as it does on its own, and `for::`, `m::`
  and `f::` work the same way: `e::for::item.qty - v::reserved`. The compiler writes `v::name`
  as `v.name`; `v::name` is the form that does not depend on the name of the variable in the
  generated code. `v::` takes a name: for a name with a dash, write `v['next-total']`. A prefix
  inside a string, the text of a template literal or a regular expression is text and stays as
  it is: `'see v::total'` (`expression/07.yml`).
- A long expression can span lines in a `|` block, with any indentation, and a line can end
  with a `//` comment. `>-` works too: it folds the lines into one, so it cannot hold a `//`
  comment (`expression/03.yml`):

  ```yaml
  total: |
    e::v.items
      .map(i => i.price * i.qty)
      .reduce((a, b) => a + b, 0)
  ```

- A line break inside a template literal or a string stays a line break, so a `|` block can
  hold multi-line text (`expression/04.yml`):

  ```yaml
  message: |
    e::`Hello, ${v.name}.
    You ordered ${v.items.length} items.`
  ```

- Backslash escapes mean what they mean in JavaScript: `'\n'` is a line break, `/\d+/` matches
  digits (`expression/05.yml`, `expression/06.yml`). In a double-quoted YAML value, YAML reads
  the escapes first: `"e::v.items.join('\n')"` reaches JavaScript with a real line break inside
  the string, which gives the same value, and a regular expression needs `\\d` there for `\d`. A
  lone `\d` is not a YAML escape: the project does not load, and the build fails with
  `Failed to parse URL from undefined`. A plain, single-quoted or `|` value keeps the backslash
  as it is.

**Before 1.28.0**:

- the text reached JavaScript still JSON-escaped (fnetai/cli#13): a backslash was doubled, so
  `/\d/` matched nothing and `'\n'` was a backslash and an `n`;
- a double-quoted JavaScript string broke the build with `Unterminated string constant`;
- a line break between the parts of an expression broke the build, so only `>-` with every
  line at the same indentation could split one;
- a prefix (`v::`, `for::`, `m::`, `f::`) inside a string, the text of a template literal or a
  regular expression was replaced too: `'see v::total'` became `'see v.total'`;
- a minus sign straight after a name and before a prefix, `for::item.qty-v::reserved`, broke
  the build: `qty-v` was read as the prefix. A space before the minus sign avoided it.

The forms written around these limits still work and give the same values: `[0-9]` for `\d`,
`[ \t\r\n]` in a double-quoted value for `\s`, `'\n'` in a double-quoted value, single quotes.
Only a flow that relied on the doubled backslash, or on a prefix being replaced inside a string
or a regular expression, gives a different value.

## Variables

- **What they are.** The variables of a flow are its params, the `result` of its steps and
  everything set with `assign`. Every step of the flow sees them, inside loops, branches and
  parallel branches too.
- **`assign` keys are paths.** `user.address.city: London` sets one field and creates the
  objects on the way to it. The other fields stay as they are. Paths follow `dot-prop` escaping:
  `\.` gives a literal dot, `\\` gives a literal backslash, and `\[` / `\]` give literal
  brackets; `\` before any other character unescapes to that character and triggers a build
  warning suggesting `\\`. Reference: `assign/06.yml`.
- **A called flow has its own variables.** It sees only what the caller passes in `args`, as
  the params it declares. Nothing it assigns reaches the caller (reference: `call/06.yml`).
- **What a called flow gives back.** Its value comes back wrapped as `{ type: 'return', value }`.
  Read it with `e::v::<result>?.value`; the `?.` is there because a flow without `return`
  gives `undefined`. The `result` of `parallel` is a list with one item per branch, in the same
  wrapping: `undefined` for a branch that did not return.
- **`output` is not a variable.** It is a value handed along the path: the next step that runs
  reads it as `input`, also after a `next` jump. Reference: `output/`.

## How a flow runs

**Order.**

- The steps run one after the other, from top to bottom.
- A step that contains steps runs them, then its own modifiers, then the flow goes on with
  the step after it. This holds for a `steps` group, the branches of `if` and `switch`, a
  `for` body, `try`/`except` and `parallel`.

**`parallel` ordering and sibling lifecycle.**

> **Runtime status (`fnetai/cli#468`):** The single-FIFO-queue order below is implemented on
> both **Bun** and **Rust**.

- **One queue per run (default):** branches share a single FIFO queue for the run and start in
  the order you wrote them. Each turn runs **one leaf step**. Containers (`steps`, `for`,
  `switch`, `try`/`except`, `retry`, called flows) claim the turn before evaluating their own
  conditions/expressions and take zero extra turns of their own; nothing of a branch runs between
  its turns. The end work of a container is a step of its own in the order.
- **Called flows and modules share that queue:** a `parallel:` in a called flow, or in a function
  of `modules:`, uses the queue of the run it is in, also when it is not the first one there.
  So after a `race` or `any` without `cancel: true`, the next steps of the called flow take turns
  with the branches that lost and still run. Rust always did this; up to 1.75.0 Bun lost the
  queue after the first `parallel:` of a called flow (`fnetai/cli#601`).
- **Waiting and returning to the back:** a branch that waits (`sleep`, `wait`, `retry` delay, a
  pending HTTP request or `call: bin:`, or an inner `parallel`) leaves the queue and re-enters
  at the **back** when ready. A step that waited keeps its turn into the branch's next step
  (unless it emitted a non-parking `signal`).
- **Signals:** `signal` wakes every step waiting for that name in the flow line in **global wait
  order across all flows**, placed at the back of the queue ahead of the signaller's next step
  with no short way back.
- **Two-phase trap (`signal` then `wait`):** putting `signal` on one step and `wait` on the
  *next* step can miss an immediate reply. Put `wait` on the **same step** as `signal`.
- **Branch results:** the `result` list keeps the order you wrote.
- **Early settle (`all` error, `race`, `any`):** the step settles at once with the first error
  or winner. The remaining branches are neither cancelled nor awaited; they stay in the
  **same** queue until they finish, may still mutate shared flow variables (`assign`) and run
  side effects (`call`, `pipeline`, `call: bin:`, `print`), and their own subsequent rejections
  are swallowed. Do not rely on shared flow variables written by branches that can lose a
  `race`/`any` or run alongside a failing branch.
- **Uncaught `all` failure:** rejects immediately even if a sibling waits on a signal that never
  comes.
- **`unordered: true`:** optional boolean sibling key next to `parallel:` (accepts only `true`
  or `false`; any other value stops the build with the step path). Takes the branches out of
  the shared queue (an ordered `parallel:` inside an unordered branch gets its own isolated
  queue) and gives up deterministic interleaving order. On Bun a run is still one JavaScript
  thread, so `unordered: true` only removes the queue; on Rust it lets Tokio run branches across
  multiple CPU cores.
- **Process drain:** in `--cli-mode call`, still-running siblings drain before the process
  exits on both success and error (both Bun and Rust; see `call-a-node-binary-from-a-flow.md`).
  In default CLI mode, both Bun and Rust drain remaining siblings on success, and both exit
  immediately without draining on error.
  **`strategy:` values (all lower-case; any unknown name warns and runs as `all` unless `cancel: true`, which stops the build):**

  | `strategy` | Waits for | Returns | When a branch fails |
  | --- | --- | --- | --- |
  | `all` (default) | every branch to finish (or the first error) | array of branch results in written order | rejects with the first error |
  | `race` | the first branch to settle (win or fail) | the first branch's result | rejects if the first settling branch fails |
  | `any` | the first branch to succeed (or all to fail) | the first successful branch's result | keeps waiting; if all fail, rejects with `AggregateError` |
  | `allsettled` | every branch to settle (never cancels siblings) | array of `{ status: 'fulfilled', value }` / `{ status: 'rejected', reason }` objects | records the rejection in its entry and keeps waiting |

- **`cancel: true` (opt-in sibling cancellation, `fnetai/cli#439`):** optional boolean sibling key
  next to `parallel:` (accepts only `true` or `false`; any other value stops the build with the
  step path). The default (omitted or `cancel: false`) keeps the fire-and-forget behavior above.
  When `cancel: true`:
  - **When siblings are cancelled:** `race` cancels on the first win or error; `any` cancels on
    the first win (not when all fail with `AggregateError`); `all` cancels on the first error
    (not when all succeed). `allsettled` never cancels siblings and emits a
    build warning (only the lower-case `allsettled` is a strategy; with `cancel: true` an
    unknown strategy stops the build).
  - **Teardown wait:** `parallel:` waits for every cancelled branch (including nested plain
    `parallel:` blocks, `shell:`, `call: bin:`, `pipeline:`, in-flight `http:`, `prompt:`,
    `sleep:`, `wait:`, `retry:` backoff, and called flows) to finish unwinding before settling.
    A cancelled branch's `try:`/`except:` does not run `except:` when cancelled (it rethrows
    instead; external errors with `code: 'RUN_STOPPED'` on non-cancelled branches are still
    caught).
  - **Programs left behind before cancel:** a program that a branch left behind **before** it
    was cancelled (for example in an inner uncancelled `race` that was already over) is told to
    stop, but `parallel:` does not wait for it.
  - **Where to wait:** do long waits in a `call:`, `sleep:`, `http:`, or `for:` step. A plain
    `e::await <promise>` or direct `m::fn()` call inside an expression cannot be interrupted, so
    `parallel:` waits for it to settle.
  - **Async and sync functions in a losing branch:** on Rust, the future of an async function
    in a losing branch is dropped (so it stops at its next `.await` and its `Drop` runs); on
    Bun, the function keeps running in the background and its result is discarded unless it
    listens to the abort signal. Sync Rust functions cannot be preempted mid-call — they finish
    inline and stop at the next step.

**Common `parallel` questions.**

- *In which order do the branches of a `parallel` step run?* — On Bun, in written order on one
  FIFO queue per run, one leaf step per turn; a branch that waits leaves the queue and
  re-enters at the back, on both Bun and Rust.
- *How do I run branches without order (or across cores on Rust)?* — Add `unordered: true` next
  to `parallel:`. On Bun it takes the branches out of the queue (one JS thread, not extra
  cores); on Rust it lets Tokio run them across cores.
- *How do I cancel losing branches of a `parallel` step?* — Add `cancel: true` next to
  `parallel:`. It works with both ordered and `unordered: true` groups on both Bun and Rust,
  and waits for cancelled branches to tear down before continuing.
- *Can I rely on the order of a `parallel` step?* — Yes on both Bun and Rust with the default queue
  (deterministic step turns and global signal wait order); never with
  `unordered: true` or races between two external timers.

**`next`.**

- `next: <name>` jumps to a step of the same list or of an enclosing list. A step inside
  another branch or group cannot be reached.
- A name that cannot be reached gives a build warning that names the step. The path then
  ends at that step; on a step that contains steps, the flow goes on with the step after it.
- On a step that contains steps, `next` applies after them.
- `next: end` (also `stop` or `none`) ends the path at this step. What it ends is the
  innermost of these that contains the step:
  - a round of a `for` loop;
  - a `parallel` branch;
  - a called flow;
  - otherwise, the flow.
- `end`, `stop` and `none` are words of `next`, not names. A step may be named `end`; it
  is then reached by the order of the steps, never by `next`. Where `next: end` stands
  within reach of a step of that name, the path ends there (the flow, the round, the
  branch) and `next` does not go to that step; the build says which of the two it took
  (`next/08.yml`).

  Reference: `next/`.

**`return`.**

- `return` ends the flow with a value.
- Three places are exceptions: in a called flow, `return` ends only that flow; in a
  `parallel` branch, only that branch; in a module, it gives the value to the module's caller.
- A flow that ends without `return` gives nothing back.

Reference: `return/`.

**`wait` and `signal`.**

- `wait: next` holds a step when its work is done: the flow does not go on from it until a
  step gives `signal: next`. The signal comes from a path that runs at the same time, usually
  another branch of a `parallel` step (`wait/01.yml`).
- What is held is what the step hands on: its `return`, its `next`, or the step after it. A
  step with nothing after it and no `return` has nothing to hold and does not wait
  (`wait/05.yml`).
- A step that contains steps (`steps`, `if`/`switch`, `try`/`except`) runs them, then its own
  modifiers, then waits (`wait/02.yml`, `wait/03.yml`). Its wait starts with the step: a
  signal that comes while its steps still run counts, and the step goes on when they are
  done (`wait/04.yml`).
- A step inside that returns, or jumps to a step outside, leaves without waiting.
- `wait:` and `signal:` take a name: a step with `wait: food` waits for `signal: food` and
  no other. `next` is the name of a signal that names none (`wait/10.yml`). In BPMN they are
  signal events of that name. A name is letters, digits, `_`, `.`, `:` and `-`, written as
  it is: a value with `::` (`v::name`, `e::...`) is not a name. Any other value is not read,
  and the build says so.
- A signal is given to every step that waits for its name at that moment, as a signal is in
  BPMN: two steps that wait both go on (`wait/06.yml`).
- It reaches one line of flows: the flow that gives it, the flows that called it, and the
  flows it called, also a flow called from a piece shown inside a form. A signal in `main`
  releases a step that waits in a flow it called, and the other way round (`wait/07.yml`).
  A flow called twice at the same time is two lines: the signal of one does not reach the
  other (`wait/09.yml`). So are two requests of a server whose waiting steps are in a flow
  the handler calls; steps written inline in the handler are in the server's own flow, and
  a signal there reaches every request that waits in it.
- A form that waits is moved on by `signal: next` given in its own flow, as before (a time limit:
  a branch that sleeps, then signals); a signal from another flow of the line does not move
  it on. A step is not released by its own `signal:`; its `wait` comes after it.
- A step that waits keeps its flow, and what the flow holds, while a flow that could signal
  it still runs. A step left waiting for ever in a long-running program (a server) keeps
  that memory.
- A step that contains steps and waits counts a signal that comes while its steps run, also
  one that releases a step inside it that waits: one signal lets both go on.
- A step waits when its work is done. A signal that comes while the work still runs (a
  `call`, a `for`) is kept, and the step goes on when the work and its own modifiers are
  done (`wait/08.yml`).
- A signal with nobody waiting is not kept, as in BPMN: a step that begins to wait after it
  waits for the next one.
- Up to 1.28.0 a flow had one waiting place: a second step that waited took it from the
  first, which then never went on; each flow had its own place, so a signal did not cross a
  flow call; a signal that came while the work of a step ran let the flow go on at once; a
  step was released by its own signal; and a step
  that contained a waiting step needed a second signal; and only `next` was read, so a
  name built and did nothing (fnetai/cli#38, #39).
- Before 1.28.0 (fnetai/cli#34) a step that contains steps did not wait: next to `steps` the
  step was built as `wait` alone and its steps were not run; on `if`, `switch` and `try` the
  flow went on without waiting when a branch had run. Only an `if` or `switch` without
  `else` or `default` waited, when none of its branches ran.

Reference: `wait/`. The limits are under Known limits.

**`for`.**

- `for` runs its steps once for each item of `in`, one round after another. `as` names the
  item, and the steps read it as `for::<name>`. `as` is required.
- `in` is a list, or anything JavaScript can loop over. The loop waits for each item, so an
  async iterable works too: an async generator, a stream, a paged reader (`for/10.yml`).
- A body of one step can be written in the `for` itself, without `steps` (`for/03.yml`).
- For the position of an item, loop over `e::v::names.entries()`; for the keys and values of
  an object, over `e::Object.entries(v::stock)`. The item is then a pair: `for::entry[0]`,
  `for::entry[1]` (`for/09.yml`).
- The loop has no variables of its own: a variable set in a round is a variable of the flow
  and is there in the next round and after the loop. That is how a loop adds up or collects
  (`for/02.yml`). `for::<name>` exists only inside the loop.
- In a nested loop, the inner steps read the outer item too (`for/05.yml`). An inner `as` of
  the same name hides the outer one until the inner loop ends.
- `next: end` ends the round, and the loop goes on with the next item (`for/07.yml`).
  `next: <name>` to a step outside the loop leaves the loop (`for/08.yml`); an async generator
  is closed then. `return` ends the flow.
- An error in a round ends the flow, unless a `try`/`except` in the body catches it; the loop
  then goes on with the next item (`for/11.yml`). `onerror` on the step does the same in
  short (`try/06.yml`).
- A loop over an empty list runs no round, and the flow goes on with the step after it
  (`for/12.yml`).

Reference: `for/`.

**Errors.**

- An error in a step ends the flow with that error, unless a `try`/`except` or an `onerror`
  around the step catches it. The error can come from a call that fails, from `raise`, or from
  an `assert` that does not hold.
- **An error with a name.** `raise` takes a text, the message of a plain `Error`, or an object:

  ```yaml
  - known:
      raise:
        name: drink.unknown                       # what the error is called
        code: NOT_ON_MENU                         # what it carries besides
        status: 404
        message: e::'The counter has no ' + v.drink
  ```

  A caller tells failures apart by these and not by the wording: an `except` reads
  `error.name` and `error.code`; a program that runs the flow catches an error with that
  name; a client of the MCP server or the A2A agent of the project finds them beside the
  message (`reference/mcp.md`, "What a call gives"; `reference/a2a.md`). `raise: e::error` in
  an `except` raises the error that was caught again, with its name, code and status, and a
  `retry` that gives up (`Retry failed after <N> attempts: <message>`) keeps those of the last
  try. Only what is written under `raise:`, and an error, is read so: another value an
  expression gives (a record with a `name`) is read for its message alone. `RUN_STOPPED`, the
  code of a stopped run, is the engine's and is not taken from a `raise`.
  Since 1.38.0; before, `raise` read only the message, and `name:`, `code:` and `status:` in
  it were ignored, as was the name of an error raised again or given up on (`try/11.yml`).
- After `except` the flow goes on with the step after the `try` step.
- `onerror` is the short form for one step: the step is the `try`, and what stands under
  `onerror` is the `except` (`try/05.yml`). It works wherever a step can be written: in a
  flow, a `steps` group, a `for` body, a branch of `if`, `switch` or `parallel`, inside `try`
  or `except`, and in a module (`try/06.yml`, `try/07.yml`).
- `onerror: <name>` names the step to go to when the step fails; `error` holds the error
  there. Several steps can name the same step (`try/09.yml`).
- With `onerror`, the `return` of the step belongs to the work that can fail: it is given only
  when the step succeeds. The `next` of the step says where the flow goes when the step is
  done, so it is followed after a handled error too (`try/08.yml`).
- Before 1.28.0 (fnetai/cli#15), `onerror` worked only on the steps of a flow and of the
  `steps` groups under them, and was ignored elsewhere: the error was not caught. A step with
  `enabled: false` and `onerror` ran, and after a handled error the flow went on with the
  following step, not with `next`. `onerror: <name>` broke the build on a step of a flow
  (`Undefined step type.`).

Reference: `try/`.

**Seeing the path.** With `print_steps: true` under `features` in `fnet.yml`, the program prints
the name of the project and then the path of every step as it runs, each line after a date and
time. For the flow above:

```text
fnet-reference
/main
/main/start
/main/add-lines
/main/add-lines/add-line
/main/add-lines/add-line
/main/apply-discount
/discount
/discount/check
/discount/check/then
/main/finish
```

A branch is named by where it stands, not by its condition: under `if::` the branch that ran
is `then`, `elseif-1`, `elseif-2` and so on, and `default` for `else` (the same with the object
form, `if: { condition }`); under `switch` it is
`case-1`, `case-2` and so on, and `default`. The same path goes out in the progress of an MCP
tool and in the steps of an A2A task. A branch is not a step: `next: then` goes to a step named
`then`, never to a branch (up to 1.31.0, `next: default` from inside a branch could land on the
`default` branch and stop the run with `Unknown situation`). In the BPMN diagram the task of a
branch still shows its condition. Reference: `if/08.yml`, played with `frun if-08`.

Up to 1.31.0 a branch with a condition was named after it (`/discount/check/e::v::total > 30`,
fnetai/cli#113), and before 1.28.0 that path was printed HTML-escaped: `&gt;` for `>`
(fnetai/cli#14).

## Build, run and use

- **Build.** `fnet build` compiles the flows into `.workspace/<name>/src/default/`:
  - one file per flow, numbered by its place in the file: `B_0_workflow.js` is `main` when
    `main` comes first, and the other flows are `B_<n>_subworkflow.js`;
  - one file per step, under `blocks/`: `B_0_1_for.js` is the second step of the first flow;
  - `index.js`, the engine that runs `main`, and `cli.js` or `app.js` for the flows of those
    names.

  The same files build to the same bytes (since 1.38.0): the id a build gives each step and
  each flow (`Block.TypeId`, `Workflow.TypeId`) follows from the name of the project and the
  place of the step, where it was a new random one on every build before
  (`does-the-same-project-build-to-the-same-bytes.md`).
- **Run.** `fnet cli` runs the built program. `fnet cli --stdout-format json` prints the result
  as JSON, which suits a program or an agent that reads it.
  - A param is given as `--<name> <value>` or `--<name>=<value>`. A value with a space is
    quoted for the shell, as for any program: `fnet cli --name 'Ada Lovelace'`.
  - `fnet cli` ends with the exit code of the program: `0` when the flow ends, another code
    when it fails. So `fnet cli && next-step`, a `frun` command and a CI job stop at a failed
    run.
  - Before 1.28.0, `fnet cli` ended with `0` also when the flow failed (fnetai/cli#12), and a
    value with a space reached the flow inside double quotes: `"Ada Lovelace"`, with
    `--name='Ada Lovelace'` not read at all.
- **One file.** `fnet build --flow <file>` builds one flows file, whatever `fnet.yml` says. This
  is how the reference flows are run.
- **Diagram.** `fnet build --bpmn` also writes a BPMN diagram, `flows.bpmn`, and prints where:
  the folder named by `features.bpmn.dir`, else the `fnet/` folder of the project, else
  `.workspace/`. Before 1.28.0 a project without an `fnet/` folder got no diagram and no
  message.
- **Library.** A built flow is a package. `run()` runs `main` and resolves to the value of
  `return`; `flow(name).run()` runs any other flow of the file by its name (since 1.37.0):

  ```js
  import Engine from "my-flow";

  const engine = new Engine();
  const value = await engine.run({ currency: "USD" });                 // main
  const quote = await engine.flow("quote").run({ items: ["tea"] });    // the flow named quote
  Engine.flows;                                                          // ["main", "menu", "quote"]
  ```

  A flow run by its name runs as a step of `main` that calls it would: with the same engine, so
  with what the engine was given (`ask`, `signal`, `step`). A name that is no flow of the file
  fails at once: `No flow named "order" in my-flow. Its flows: main, menu, quote.` An error a
  step throws reaches the caller as it is, with its `name` and what else it carries. No key is
  written for it: every flow of the build can be run this way, but a flow that shows forms
  when `main` cannot (`features: server: true`): the engine is that of `main`. Running the
  package loads what `main` needs, as before; each other flow is loaded when it is first asked
  for (`run-a-flow-of-a-package-from-a-program.md`, `flow/07.yml`).

- **The file an Atom runs.** `features: host: true` (bun runtime, since 1.39.0) adds one more
  output, `dist/host/esm/index.js`: the library as one ES module for bun with every flow and
  every package inside it, which imports nothing but modules of Bun. An Atom loads it, makes
  `new Engine({ request, signal })` for each run and runs one flow by its name. The engine
  keeps the request it answers, `{ method, path, query }`, and a step reads it as
  `e::engine.request?.query?.currency`; run any other way, `engine.request` is `undefined`.
  A run an Atom fires by a time has no request and is given the trigger, `{ id, name, due }`:
  `engine.trigger` (since 1.40.0, `host/02.yml`).
  In a project with forms, `main` has to say `features: server: true`, or the file is not
  built (`build-the-one-file-an-atom-runs.md`, `host/01.yml`).

- **Binary.** `fnet cli:compile` turns the command line program into one binary, as for a
  node.

## Asking several questions in a prompt: step

A list directly under `prompt:` is the **argument list** passed to `@fnet/prompt`, not a list of
questions. To ask more than one question in one step, put the list of questions inside a list:

```yaml
main:
  steps:
    - ask:
        prompt:
          - - { type: input, name: who, message: Your name? }
            - { type: confirm, name: gift, message: A gift?, initial: false }
        result: extra
    - done:
        return: v::extra
```

On Bun, a two-item list whose second item is an options object without `message` and without both
`type` and `name` (such as `[question, { signal }]`) builds without a warning. A flat list of
questions (or two variables `[v::q1, v::q2]`, or three or more items) warns on Bun (`Only the
first question is asked.`) and is refused at build time on Rust (Rust also refuses
`[question, { signal }]`).

## What the build reports

A build ends in one of three ways: it succeeds, it succeeds with warnings, or it stops with an
error. A warning starts with `Warning:` and goes to standard error. It means the flow was
built, but a part of what is written in it is not read; the build does not stop, so a project
that built before keeps building. Messages name a step by its path, as `print_steps` prints
it: `/main/load/read`.

| The build says | What is written | What to do |
| --- | --- | --- |
| `step ... has more than one action (call, steps)` | two actions in one step; one is not run | make the second a step of its own |
| `a list item in ... holds more than one step` | two step names under one `- ` | start each step with `- ` |
| `flow 'main' has a params item with more than one key` | two params under one `- ` | one param per item |
| `step ... has an assign item with more than one key` | two variables under one `- ` | one variable per item |
| `step ... has an assign that is not a list` | `assign:` as a map | write `- name: value` items |
| `step ... has modules next to 'steps'` | modules on a step that does not read them | define them in a step of their own |
| `step ... has new: next to call: use:e::Map` | with `new:`, `call:` names a method of the new object, not the class; the step builds and fails when it runs | `import: use:e::Map` with `new:`, and `call: <method>` for a method of it |
| `step ... has next: "x", but no step with that name can be reached` | a `next` to a name outside its reach | name a step of the same list or of a containing one, or use `next: end` |
| `step ... has next: "end". That ends the path at this step; it does not go to the step named "end"` | `next: end` (or `stop`, `none`) where a step within reach has that name | give the step another name and name it in `next` (`next/08.yml`) |
| `Step ...: key "a\b" — in a path "\b" means "b"; write "a\\b" for a literal backslash.` | a `params`, `assign`, or `result` key contains `\` before a plain character (not `.`, `[`, `]`, or `\`), which `dot-prop` unescapes to that character | write `\\` for a literal backslash, `\.` for a literal dot, or drop the `\` |
| `created src/x.js for call: x` | a call to a name that is no flow and no function | fill in the function, or correct the flow name |
| `created src/x.js for form: x` | a form step that names a file which is not there; the file made is a React component with a `Next` button | write the form there |
| `form: x shows src/x.js, which holds an empty function and not a form` | a form step on a file an earlier build made for a call, or that a `call:` of the same name uses | write a React component there, or delete the file and build again; with a `call:` of the same name, rename one of the two |
| `no flows file found (looked at: ...)` | no flows anywhere the CLI looks | create the file, or point `flows:` at it |
| `flows: in fnet.yml is the text "..."` | a plain path in `flows:` | `flows: g::file://./<path>` |
| `Step ... has cancel: true with strategy: allsettled` | `cancel: true` combined with `allsettled`, which waits for every branch | remove `cancel: true`, or switch `strategy:` to `all`, `race`, or `any` |
| `Step ...: prompt: received N top-level list items ([q1, q2, ...])` | a flat list directly under `prompt:` (not `[question, { signal }]`); only the first question is asked on Bun | wrap the questions in a nested list: `prompt: [[q1, q2, ...]]` |

| The build stops with | Cause |
| --- | --- |
| `Step ... has invalid cancel value` | `cancel:` next to `parallel:` is not a boolean (`true` or `false`) |
| `Step ... has no action` | none of the action keys is in the step |
| `Step 'x' in ... is empty; check the indentation` | the keys of the step are at the level of its name |
| `The flows file has no 'main' flow` | `main` is missing; `cli` and `app` do not replace it |
| `<file>: <YAML error> at line N, column M` | the file is not valid YAML. `Invalid escape sequence \d`: in a double-quoted value write `\\d`, or use single quotes or no quotes |
| `Flows file not found: ...` | the `--flow` file does not exist |
| `Step ... has new: next to call: npm:<package>` | with `new:`, `call:` names a method of the new object, and `import:` names the class. Write `import: npm:<package>` (the class it gives by default), or `from: npm:<package>` with `import: <name>` |
| `Step /main/x (call) could not be written as JavaScript: <reason>` | the step has a form the build does not read, or the build wrote it wrongly: the code it wrote for the step is not JavaScript. The message names the step, what the parser said and the file under `.workspace/`; when the formatter found it, also the line and its text. Compare the step with the forms of its action in this reference; if it is one of them, report it (since 1.38.1; before, `Building workflow failed! undefined` or an error of the parser that named no step, fnetai/cli#160) |
| `fnet.yml file not found in current directory.` | the build was started outside a flow project |

`Building workflow failed! undefined` is how the error `Step ... could not be written as JavaScript` read up to 1.38.0: the build
could not write a step as JavaScript and did not say which
(`what-do-the-warnings-of-fnet-build-mean.md`).

Before 1.28.0 (fnetai/cli#18) none of the warnings existed except the one for `next`, and the
errors read `Undefined step type.`, `null is not an object`, `ModuleNotFound`, or `fetch() URL
is invalid`.

## Known limits

These are known in the CLI today. A flow written around them keeps working when they are
fixed, unless it relies on the wrong behaviour.

**Keys that are not read.** The build warns about each of these; the flow builds and runs
without the key.

- `assign` is read only as a list. Written as a map (`a: 1` under `assign:` without `- `) it
  sets nothing. An item of the list with two keys sets only the first.
- `retry` and `schedule` next to `try`, `switch`, `if` or `for` do nothing. Put the step that
  can fail inside, and `retry` on it.
- `modules` next to `steps`, `parallel`, `pipeline` or `raise` are not defined.

**`wait` and `signal`.**

- A signal is not kept for later. Given before the waiting step begins to wait, it is
  lost, and the step waits for a signal that does not come: the program does not end.

**The command line.**

- `fnet build --bpmn` writes the diagram into `.workspace/` when the project has no `fnet/`
  folder and no `features.bpmn.dir`; the next plain build clears it.

## Related

- The first steps: `create-your-first-flow.md`, `call-a-function-from-a-flow.md`,
  `call-a-node-binary-from-a-flow.md`
- Single questions: `what-do-v-and-e-mean-in-a-flow.md`, `does-return-end-the-whole-flow.md`,
  `read-the-value-a-called-flow-returned.md`
- Forms, and the `main`, `cli` and `app` flows of a project: `reference/forms.md`
- Runnable flows for every action: `fnet-reference/fnet/<action>/`
