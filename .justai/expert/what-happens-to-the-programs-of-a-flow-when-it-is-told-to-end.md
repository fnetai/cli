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
  - "What happens when an exit: step runs while another process or signal is active?"
  - "What does leave() in @fnet/end-tree do?"
  - "What happens to background programs when the flow is done?"
  - "What happens to a fork: child when the step ends?"
  - "Does a shell: step wait for its fork:?"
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
  - "My fork: is stopped before it is done"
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

An `exit:` step uses the same shutdown door as signals (`leave(code)` in `@fnet/end-tree`): the
**first `exit:` wins** (concurrent branches park, no `ProcessManager disposed` race, and the
requested exit code stays across `fork:`, `parallel:`, `retry:`, `timeout:`, `pipeline:`, and
`call: bin:`). Once `exit:` has begun, the program leaves, and a **signal arriving during `exit:`
wins** (including during the `200 ms` output-flush window before exiting), listener or not. When a
host program installs its own `SIGINT`/`SIGTERM` listener (`leaves: false`), the signal comes
**first** so the program stays while its commands end, and then a step reaches `exit:`, `leave()`
rejects (`The run was ended by <signal>.`) instead of hanging. Flow code that starts no program
(`assign`, `print`, `e::`) is not held during an exit, and if it ends the program itself, its exit
code wins.

It is the same for `pipeline:`, `call: bin:` and `shell:`, and for flows built with Bun and with Rust. Under
`shell:` the five seconds can be another time: `gracefulTimeout`, a number of milliseconds.

A branch of `parallel:` that still runs when another one fails the flow is ended as the flow ends.
With `cancel: true` on `parallel:`, losing branches' programs are ended when the step decides and waited for before the flow continues; a program that a branch left behind before it was cancelled (for example in an inner uncancelled `race` that was already over) is told to stop, but `parallel:` does not wait for it.
A closed terminal (SIGHUP) counts as an end, unless the flow was started with `nohup`.

## When a `timeout:` is over

The step or group ends in the same way, with everything it started and left in the background (in
one `grace` period, including macOS `/bin/sleep` orphans); nothing further in it runs (no next
command and no next retry); and only then does it fail — with exit code `124` for `shell:` and error
code `TIMEOUT` for `pipeline:` and `call: bin:`. In `shell:`, bare-number `timeout:` means **seconds**
everywhere (reversing `#512`). Because nested `fork:` does not wait, `timeout:` on nested `fork:`
emits a warning. In-process `filemap:` is the one `G6` exception (it has no abort signal today).

## What happens to a `fork:` child when the `shell:` step ends

A `fork:` belongs to the `shell:` step it is written in, for flows built with Bun and with Rust:

| Written as | When the step ends |
| --- | --- |
| one entry of a list (`shell: [{ fork: … }, …]`) | the other commands of the list are done, and the forked programs are **ended** with everything they started |
| all there is (`shell: { fork: … }`) | the step **waits** until the forked programs are done |

```yaml
- test:
    shell:
      - fork:
          - bun server.js       # runs while the commands below run, ended when the step ends
      - sleep: 1
      - curl -s http://localhost:8080/health
```

To keep a program for the later steps of the flow too, start it with `&` in a command
(`bun server.js &`): it ends with the flow. Under `frun` a `fork:` is not cut off: `frun` stays
until its forks are done.

## What lives on

- What you started beside the flow, in the same terminal or script.
- A program started with `detached: true` or a session of its own (`setsid`). A program that your
  code starts and leaves behind ends with yours; give it `detached: true` if it is to stay.
- On macOS, a program of the system (`sleep 60 &`, `ssh -N … &`) whose shell ends in the moment in which it starts
  it, when the flow itself runs inside a script: a **Rust flow has no such gap** (it tracks inherited unit pipe
  descriptors via `FNET_RUN_FDS`); a **Bun flow** keeps this gap until `@fnet/end-tree` `0.4.0` is in the CLI.
  Typed in a terminal or run by a service, the flow ends it.
- In Bun, started with `Bun.spawn`, `Bun.$` or a sync call: ends with the program at every end but a
  signal that nobody hears. Outside the program, `frun` and the CLI above, a cgroup of systemd, a
  container, or an avioos takes care then.

How the flow tells its own from others: `how-does-flownet-know-which-processes-are-its-own.md` of
`@fnet/end-tree`. Every program of a step finds the variable `FNET_RUNS` in its environment for that.

## `isolate: true`

The program of a `pipeline:` step leads a process group of its own. It does not hear the terminal's
Ctrl+C, and cannot read from the terminal; the flow tells it to end at once. You need it for a program
that must not get the signal of the terminal itself.

## Windows

Both Bun and Rust flows put each followed child in its own Windows Job Object
(`KILL_ON_JOB_CLOSE | BREAKAWAY_OK`), never the root process itself. A program left behind by a
step (such as `cmd /c start /B worker`) stays alive while the flow runs, ends on a `timeout:` of
its enclosing scope (while steps outside that scope keep running), and ends when the flow ends —
even if the flow is terminated with `TerminateProcess`. Descendant capture compares
`GetProcessTimes` creation times (`child >= parent`) at every level so PID reuse never pulls an
unrelated process into the job. `taskkill /T /F` is used only as a fallback when `bun:ffi` is
unavailable (Node.js) or neither the child nor any verified descendant could be assigned.

- **`detached: true` limit:** On Windows, `detached: true` keeps a child alive for the
  **outermost** program only. Under `frun` or `fnet cli`, the flow itself runs inside its parent's
  Job Object, so a `detached: true` child ends when `frun` / `fnet cli` ends. To outlive `frun`,
  start it through the system (for a page: `explorer.exe <url>`) or with
  `CREATE_BREAKAWAY_FROM_JOB`.
- **Ctrl+C, `CTRL_BREAK`, `CTRL_CLOSE`:** Whenever the flow is attached to a console
  (`GetConsoleProcessList() > 0`, including a hidden `CREATE_NO_WINDOW` console as CI runners use),
  `pipeline:` and `call: bin:` share it so one Ctrl+C reaches everyone; `CREATE_NO_WINDOW` /
  `windowsHide: true` is applied only when there is no console (`DETACHED_PROCESS`). `CTRL_BREAK`
  after Ctrl+C (or a second Ctrl+C `>= 500 ms` later) terminates immediately; `CTRL_BREAK` alone
  acts as the first signal. Heard `CTRL_C` / `CTRL_BREAK` exits `130`; heard `CTRL_CLOSE` exits
  `129` (matching `SIGHUP`). `CTRL_CLOSE_EVENT` is capped at `4 s` because Windows kills the
  process around `5 s` (and delivers close in reverse attachment order).
- **Named limits:** `timeout:`, `exit:` / `leave(code)`, and normal ends call `TerminateJobObject`
  at once and poll until empty (max `1 s`, no polite signal on Windows); there is no unconditional
  `setsid`; and `cmd.exe` may still print `"Terminate batch job (Y/N)?"` briefly before two
  consecutive polls confirm only `cmd.exe` remains and terminate the job.

## Since when

1.72.0. Up to 1.71.0 `pipeline:` and `call: bin:` took any second signal, also one that came from the
program above, for "kill now"; a `timeout:` returned before a stubborn program was gone; and Ctrl+C left
what an earlier step had put into the background. A Rust flow gave a program no time to clean up after Ctrl+C,
and went on after a `timeout:` while the program was still ending. What a step had left in the background lived
on when the flow was done; now it has to detach itself for that, or be a service of the system. A program left
behind by a step used to outlive the flow on Windows and now ends with it. `exit:` now goes through
`leave(code)` in `@fnet/end-tree`, so it keeps its exit code across `fork:`, `parallel:`, `retry:`,
`timeout:`, `pipeline:`, and `call: bin:` while letting an arriving signal win.

## Related

- `what-does-flownet-guarantee-about-the-programs-it-starts.md`: the full `G1`–`G10` contract
- `what-is-frun.md`: the same for command groups
- `what-happens-to-the-programs-a-flow-started-when-an-atom-ends-it.md`
- `how-is-the-ending-of-processes-tested.md`
