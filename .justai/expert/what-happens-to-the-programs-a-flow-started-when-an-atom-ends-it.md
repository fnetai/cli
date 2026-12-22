---
tags:
  - flownet
  - atom
  - host
  - process
  - signals
  - shell
  - pipeline

summary: |
  When an Atom ends the process of a flow, it sends SIGTERM to that process, waits up to ten
  seconds, and then ends the whole process group with SIGKILL (from Atom 0.1.0-beta.9; before,
  SIGKILL at once). In that time a flow built by the bun runtime ends the programs its
  `shell:` and `pipeline:` steps started, also with `isolate: true`: within half a second, or
  after two to five seconds when a program ignores SIGTERM. A `gracefulTimeout` of a `shell:`
  step longer than about nine seconds does not fit. Measured on macOS on 2026-12-22.

queries:
  # Questions
  - "What happens to the programs a flow started when an Atom ends it?"
  - "How does an Atom stop a flow?"
  - "Does an Atom send SIGTERM or SIGKILL to a flow?"
  - "How long does an Atom wait for a flow to end?"
  - "Are child processes left behind when an Atom ends a flow?"
  - "Does the host file end its children on SIGTERM?"
  - "Does a program in an isolate: true step end with the flow in an Atom?"
  - "How much time does my program have to put its work in order in an Atom?"
  - "When does an Atom end the process of a flow?"

  # Noun/keyword phrases
  - "flow process end in an Atom"
  - "SIGTERM ten seconds SIGKILL"
  - "grace period of a flow in an Atom"
  - "gracefulTimeout in an Atom"
  - "child processes of dist/host/esm/index.js"

  # Imperative/task forms
  - "End the programs of a flow cleanly in an Atom"
  - "Give a program time to finish when an Atom stops"

  # Symptoms
  - "A program my flow started is still running after the Atom ended the flow"
  - "My program is killed before it finished when the Atom stops"
---

# What happens to the programs a flow started when an Atom ends it?

They end with it. The Atom tells the flow to end and gives it up to ten seconds; the flow ends
the programs its steps started; then the Atom ends whatever is left in the flow's process
group.

| Step by step | Who |
| --- | --- |
| 1. `SIGTERM` to the process of the flow, and to it alone | the Atom |
| 2. `SIGTERM` to the programs of the running steps, and `SIGKILL` to those that do not end in time | the flow |
| 3. The flow ends by the same signal | the flow |
| 4. `SIGKILL` to the process group, when the flow has ended or after ten seconds | the Atom |

You write nothing for this. The file an Atom runs (`dist/host/esm/index.js`,
`build-the-one-file-an-atom-runs.md`) handles the signal as the command line program of the
project does.

This is so from Atom 0.1.0-beta.9. An Atom before that sends `SIGKILL` to the group at once: the
flow has no time to do anything, and a program in a group of its own (`isolate: true`) stays.

## When an Atom ends a flow's process

When no run was asked of it for five minutes, when a run took longer than it may, when the
version may no longer run, and when the Atom itself stops.

## How long it takes

Measured with a real build and the code of the Atom, macOS, one run each:

| Step | The program ends on `SIGTERM` | It ignores `SIGTERM` | Left behind |
| --- | --- | --- | --- |
| `pipeline:` | 0.08 s | 5.0 s | nothing |
| `pipeline:` with `isolate: true` | 0.06 s | 5.0 s | nothing |
| `shell:` | 0.4 s | 2.0 s | nothing |

A program that needs a second to put its work in order has it, also when a flow runs it inside
another flow.

## What to look out for

- **The time you can give a program.** Under `pipeline:` it has five seconds, always. Under
  `shell:` it has 1.5 seconds, or the `gracefulTimeout` of the step in milliseconds. The Atom's
  ten seconds are the limit of all of it, so stay under nine.
- **A program that goes on in the background after its step ended** is not followed by the flow.
  It ends in an Atom only if it stayed in the flow's process group. A flow cannot rely on
  leaving a program behind, and should not.
- **Installed binaries (`call: bin:`)** are not found in an Atom: the home folder of a flow's
  process is a new, empty one. Read from the code, not tried.

## Related

- `build-the-one-file-an-atom-runs.md`: the file, and running it in an Atom
- `call-a-node-binary-from-a-flow.md`: what `call: bin:` does with signals outside an Atom
- `contract/the-flows-atom-runs.md` in `fnetai/atom`, rule F6: the Atom's side
