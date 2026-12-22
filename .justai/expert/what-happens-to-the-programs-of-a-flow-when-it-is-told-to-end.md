---
tags:
  - flownet
  - flow
  - process
  - signals
  - ctrl-c
  - timeout

summary: |
  A flow is the root of everything its steps started: when it ends, all of that ends, whether by Ctrl+C,
  SIGTERM, a closed terminal, `exit:`, an error or because it is done. Each program is told to end, has five
  seconds to do it in order, and is then killed. A `timeout:` does the same for one step. The rules are one
  for `pipeline:`, `call: bin:` and `shell:` since 1.72.0, for Bun and Rust flows.

queries:
  # Questions
  - "What happens to the programs of a flow at Ctrl+C?"
  - "What does a flow do with its child processes when it gets SIGTERM?"
  - "How long does a program of a pipeline: step have to shut down?"
  - "What happens to a program when the timeout of its step is over?"
  - "Does the flow wait until a timed out program is gone?"
  - "Does except: run after Ctrl+C?"
  - "What exit code does a flow give after Ctrl+C?"
  - "What does a second Ctrl+C do in a flow?"
  - "Does a program that a step put into the background end with the flow?"
  - "What happens to background programs when the flow is done?"
  - "What happens to a flow when the terminal window is closed?"
  - "What does isolate: true of a pipeline: step change?"
  - "How do I start a service from a flow that lives on?"
  - "Do Rust flows end their programs like Bun flows?"

  # Noun/keyword phrases
  - "Ctrl+C in a flow"
  - "SIGTERM and a flow"
  - "isolate: true"
  - "Exit code 130 143 of a flow"
  - "Process tree of a flow"
  - "timeout: and child processes"
  - "FNET_RUNS"
  - "A flow is the root process"
  - "SIGHUP and nohup"

  # Imperative/task forms
  - "End a flow and everything it started"
  - "Give a program of a flow time to clean up"
  - "Leave a service running after a flow"

  # Symptoms
  - "A process is still running after I stopped the flow"
  - "My program was cut off when I pressed Ctrl+C"
  - "The flow takes five seconds to stop"
  - "A step with a timeout takes longer than its timeout"
---

# What happens to the programs of a flow when it is told to end?

They end with it: every program that a step started, and everything below it. The flow is the root
process of what it orchestrates, so this holds however it ends:

- Ctrl+C, SIGTERM, a closed terminal
- `exit:`, or an error that nobody caught
- its last step is done, while a step before it left something in the background

Only `kill -9` of the flow itself cannot be handled by any program. How it goes after a signal:

| When | What |
| --- | --- |
| Ctrl+C in a terminal | the terminal has told everybody; the flow tells only who did not hear it |
| SIGTERM to the flow | the flow tells the programs of its steps |
| after 5 seconds | what is still there is killed |
| a second Ctrl+C, half a second later or more | everything is killed now |
| then | the flow ends by the same signal: exit code 130 or 143 |

A flow that ends by itself does the same in the same order, and keeps its own exit code. It costs nothing
when no program is left.

No `except:` and no further step runs. A command that a program starts to clean up is not cut off, and
a flow inside a flow ends its own programs, so one Ctrl+C is one for all of them.

It is the same for `pipeline:`, `call: bin:` and `shell:`, and for flows built with Bun and with Rust. Under
`shell:` the five seconds can be another time: `gracefulTimeout`, a number of milliseconds.

A branch of `parallel:` that still runs when another one fails the flow is ended as the flow ends.
A closed terminal (SIGHUP) counts as an end, unless the flow was started with `nohup`.

## When a `timeout:` is over

The program of that step ends in the same way, with what it left in the background; the rest of the flow
goes on. The step fails with the code `TIMEOUT` when nothing of its program is left. So a program that
ignores SIGTERM makes the step up to five seconds longer than its `timeout:`.

## What lives on

- What you started beside the flow, in the same terminal or script.
- A service that detaches itself, with a session of its own.
- On macOS, a program of the system (`sleep 60 &`, `ssh -N … &`) whose shell ends in the moment in which it starts
  it, when the flow itself runs inside a script. Typed in a terminal or run by a service, the flow ends it.

How the flow tells its own from others: `how-does-flownet-know-which-processes-are-its-own.md` of
`@fnet/end-tree`. Every program of a step finds the variable `FNET_RUNS` in its environment for that.

## `isolate: true`

The program of a `pipeline:` step leads a process group of its own. It does not hear the terminal's
Ctrl+C, and cannot read from the terminal; the flow tells it to end at once. You need it for a program
that must not get the signal of the terminal itself.

## Windows

Programs cannot be asked to end there: the tree is ended at once. That is so at Ctrl+C, too: the console
has told the programs, but they are cut off while they clean up (fnetai/cli#527).

## Since when

1.72.0. Up to 1.71.0 `pipeline:` and `call: bin:` took any second signal, also one that came from the
program above, for "kill now"; a `timeout:` returned before a stubborn program was gone; and Ctrl+C left
what an earlier step had put into the background. A Rust flow gave a program no time to clean up after Ctrl+C,
and went on after a `timeout:` while the program was still ending. What a step had left in the background lived
on when the flow was done; now it has to detach itself for that, or be a service of the system.

## Related

- `what-is-frun.md`: the same for command groups
- `what-happens-to-the-programs-a-flow-started-when-an-atom-ends-it.md`
- `how-is-the-ending-of-processes-tested.md`
