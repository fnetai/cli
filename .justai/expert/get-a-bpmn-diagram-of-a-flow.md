---
tags:
  - flownet
  - flow
  - bpmn
  - diagram

summary: |
  `fnet build --bpmn` writes `flows.bpmn`, a BPMN 2.0 diagram generated from the flows, and
  prints where it went: `.workspace/`, the `fnet/` folder of a project that has one, or the
  folder named by `features.bpmn.dir`. The YAML stays the source.

queries:
  - "How is next: end drawn in BPMN?"
  - "How are wait and signal drawn in BPMN?"
  - "What does each step become in the diagram?"
  - "How is a receive with ask drawn in BPMN?"
  # Questions
  - "How do I get a BPMN diagram of my flow?"
  - "Does Flownet generate BPMN?"
  - "Where is the BPMN file of a flow?"
  - "How do I choose the folder of the BPMN diagram?"
  - "How do I get one BPMN file per flow?"
  - "How do I visualise a Flownet flow?"

  # Noun/keyword phrases
  - "fnet build --bpmn"
  - "BPMN"
  - "flows.bpmn"
  - "--bpmn"
  - "BPMN 2.0"
  - "features.bpmn.dir"
  - "features.bpmn.per_flow"
  - "bpmn: true in features"

  # Imperative/task forms
  - "Generate a diagram of a flow"
  - "Visualise a flow"
  - "Make a BPMN file from flows.yaml"

  # Symptoms
  - "fnet build did not create a bpmn file"
  - "fnet build --bpmn writes nothing in a project without an fnet folder"
  - "The BPMN file is gone after fnet build"
---

# Get a BPMN diagram of a flow

```bash
fnet build --bpmn
```

builds the project and writes `flows.bpmn`, a BPMN 2.0 diagram of all the flows of the
project. The build prints where it went:

```text
BPMN diagram written to .workspace/<name>/flows.bpmn
```

Open it with any BPMN viewer.

## Where the diagram goes

| The project has | The diagram goes to |
| --- | --- |
| `features.bpmn.dir` in `fnet.yml` | that folder; it is created when missing |
| an `fnet/` folder | `fnet/flows.bpmn` |
| neither | `.workspace/<name>/flows.bpmn` |

```yaml
# fnet.yml
features:
  bpmn:
    dir: docs/diagrams   # relative to the project
    per_flow: true       # also one file per flow: docs/diagrams/bpmn/<flow>.bpmn
```

`.workspace/<name>/` is the generated folder: every build clears it, and a plain `fnet build` does
not write the diagram. So `.workspace/<name>/flows.bpmn` is there after `fnet build --bpmn` and gone
after the next plain build. To keep the diagram with your files, set `features.bpmn.dir`.

`features.bpmn` is a map. `bpmn: true` and `bpmn: false` are read too and change nothing
here: the diagram is written when the build is run with `--bpmn`, and only then.

The YAML is the source. The diagram is generated from it, so it is made again with the same
command whenever the flow changes; it is not edited by hand.

BPMN describes the built (resolved) flow, not the tagged source: `t::` and `s::` tags from
`@fnet/yaml` are already resolved by build time and comments are not kept. Turning the BPMN
back into YAML therefore restores the flow as built for that tag.

## Step and flow payloads

Every flow element keeps its own definition under `<bpmn:extensionElements>` in the
`http://flownet.ai/bpmn` namespace, with child containers (`steps`, `try`, `except`, `switch`,
`parallel`, `for.steps`, `modules`) stripped so BPMN remains the source of truth for control
flow and nesting:

- `<flownet:step key="<stepKey>" [sugar="onerror"|"onerror-next"]>` holds the step's own keys as
  YAML in the same key order as the built step (empty self-closing tag when all keys are child
  containers). `sugar="onerror"` marks a `try`/`except` block rewritten from an object `onerror:`
  handler; `sugar="onerror-next"` marks the string shorthand (`onerror: <step-name>`).
- `<flownet:flow>` on `<bpmn:process>` holds flow-level keys (`params`, `tool`, `resource`,
  `prompt-template`, `skill`, `agent`, `changes`, `features`, etc.) as YAML when present.

Because BPMN is generated from the built tree, a BPMN → flow reader sees the build's normalisations:

- **Synthetic keys** created for unnamed or wrapped children: `then`, `default`, `case-N`,
  `elseif-N` (with `condition:`), `*_retryable`, `*_scheduled`, `*_step`, and `props_*`.
- **Filled-in defaults** on normalized `retry:` and `schedule:` objects.
- **Expanded npm shorthand** (e.g. `prompt:` becomes `call: npm:@fnet/prompt` with `args:`).
- **`if::` branches** come back as `switch` children (`then` / `elseif-N` with `condition:`, and
  `default`).

## What a step becomes

| In the flow | In the diagram |
| --- | --- |
| a step that calls a function | a service task (`flownet:call="bin:<name>"` for `call: bin:<name>`); a call to a flow of the file is a call activity |
| a `form:` step | a user task |
| `return:` | an end event |
| a step that contains steps (`steps`, `if`, `switch`, `try`, `for`, `parallel`) | a sub-process, with gateways for `if`/`switch` and `parallel`, a loop marker for `for`, and an error boundary event on `try` leading to `except`. A single-step `try:` or `except:` (including `onerror:`) is a sub-process containing its one task or event (keeping its real BPMN type, `name`, `calledElement`, and `flownet:call`). A `cancel: true` on `parallel:` is kept in the `flownet:step` body of the sub-process; in BPMN words it is a terminate end event in that sub-process. |
| `next: <step>` out of a group | an end event in the group named with the path it goes to |
| `next: end` (`stop`, `none`) | an end event after the step, named by what it ends: `end: flow`, `end: round` (a `for` loop goes on), `end: branch` (a `parallel` branch). Ending the flow from inside a group is a terminate end event |
| `raise:` | the event of the step, and after it an end event named `ERROR` with an error event definition (a `try` that is one raise: an intermediate throw event with it). A raise that names its error (`raise: { name: drink.unknown, code: NOT_ON_MENU }`, written as it is, not as an expression) refers to an error of the diagram: `<bpmn:error id="error_drink.unknown" name="drink.unknown" errorCode="NOT_ON_MENU" />`, one root element for each name (since 1.38.0); two raises of one name are one error, with the code of the first |
| `schedule:` | a sub-process that starts with a timer start event; the timer has the cron of the step as its time cycle when it is written as it is, not as an expression (since 1.38.0; before, the timer was empty) |
| `signal: <name>` | an intermediate throw event after the step, with a signal of that name |
| `wait: <name>` | an intermediate catch event after the step (after its signal, when it has one), with a signal of that name |
| `receive:` | a receive task named by its message (`paid, cancelled`), with a message element where it is one name written as it is; `until:` is a timer boundary event on the task (its time date where it is written as it is), whose way out goes to the same step as the task's; a receive that is the last step goes to an end event, with its timer (since 1.49.0, `receive-a-message-at-a-step-of-a-run.md`) |
| `receive:` with `ask:` | a user task (a person does it), named by `say` where it is written as it is (else as a receive task is named), with no message element; `until:` is the same timer boundary event (since 1.51.0, `ask-a-person-at-a-step-of-a-run.md`) |

The signals of a diagram are root elements of it, one for each name (`next` is one too), so
a throw and a catch of one name are one signal to an editor.

Up to 1.28.0 `next: end`, `signal:` and `wait:` were not drawn: the path of a step with
`next: end` stopped with no element, and inside a group the diagram went on to the next
step (fnetai/cli#89).

## Before 1.28.0

The diagram was written only into an existing `fnet/` folder. In a project without one,
`fnet build --bpmn` wrote no diagram and said nothing (fnetai/cli#10). `bpmn: true` under
`features` stopped the build with `Attempted to assign to readonly property`
(fnetai/cli#43).

## Related

- `what-is-a-flow.md`
- `create-your-first-flow.md`
