---
tags:
  - flownet
  - testing
  - process
  - signals
  - contributing

summary: |
  With the process corpus of fnetai/cli: `bun scripts/process-corpus/run.mjs --runtime both`. It
  builds small flows and nodes, runs each in a real terminal and without one, presses Ctrl+C, sends
  SIGTERM or lets a `timeout:` pass, and then looks for processes that are still alive. Bun and Rust
  get the same cases. What is known to be wrong is listed in `known-failures.yml` and still runs: an
  entry that passes fails the run, so a fix has to take its entry out. For macOS and Linux.

queries:
  # Questions
  - "How is the ending of processes tested in Flownet?"
  - "How do I test that Ctrl+C leaves no process behind?"
  - "How do I check that a timeout ends the whole process tree?"
  - "What is the process corpus?"
  - "Which process leaks of Flownet are known?"
  - "How do I prove that a change to signals is right?"
  - "Why does a terminal test need a shell that owns the terminal?"
  - "Do Bun and Rust flows end their programs in the same way?"

  # Noun/keyword phrases
  - "Process corpus"
  - "scripts/process-corpus"
  - "known-failures.yml"
  - "Process tree test"
  - "Leftover processes after a run"
  - "STALE_KNOWN"

  # Imperative/task forms
  - "Run the process corpus"
  - "Test Ctrl+C in a real terminal"
  - "Add a case for a process leak"
  - "Find processes a flow left behind"

  # Symptoms
  - "The corpus says stale_known"
  - "A process test passes although a process is left"
  - "The case ends with exit code 1 before Ctrl+C"
---

# How is the ending of processes tested?

By running real programs and counting what is left. The process corpus of fnetai/cli does it:

```bash
bun scripts/process-corpus/run.mjs --runtime both                 # every case, Bun and Rust
bun scripts/process-corpus/run.mjs --runtime bun --case nested-shell-flow-ctrlc --mode terminal
bun scripts/process-corpus/run.mjs --runtime both --repeats 3     # races fewer times than the 20 it does by itself
```

It needs `python3` (for the terminal) and, for Rust, Cargo. It works in a temporary folder with a home
of its own, and ends only processes that carry the mark of the case. It runs on macOS and Linux, by
hand: no CI job runs it.

Run it before and after every change to how a program is started, told to end or killed.

## What a case does

1. It builds a small project whose step starts a worker. The worker writes a heartbeat.
2. It runs the project in one of the modes below and waits until the worker is ready.
3. It presses Ctrl+C (once or twice), sends SIGTERM, lets a `timeout:` pass, or does nothing.
4. It checks the exit code, the time, whether the worker could clean up, and what is still alive.

| Mode | What it is |
| --- | --- |
| `terminal` | an interactive `bash` owns the terminal, the program is its foreground job |
| `no-tty` | pipes and a session of its own, as under a service manager or in CI |
| `pty-hangup` | the program owns the terminal itself: only for the hangup when a terminal closes |

The shell in `terminal` matters. When the program under test owns the terminal, the system sends a
hangup to everything in it as the program ends, and a leak looks like a clean end.

## What the results mean

| Status | Meaning |
| --- | --- |
| `PASS` | nothing left, and the end was as agreed |
| `KNOWN_FAIL` | wrong, and written down in `known-failures.yml` with its issue |
| `OS_LIMIT` | cannot be done on this system; the case says why |
| `FAIL` | wrong and new: the run ends with 1 |
| `STALE_KNOWN` | an entry of `known-failures.yml` that passes now: take it out; the run ends with 1 |

`sometimes: true` in an entry marks a race that one run may miss.

First come cases that must fail on purpose, to show that the corpus sees a leak at all.

## When you add a case

- Look at what it prints before you believe it. A case whose project was never built, or whose step
  failed before the signal, also ends with "exit code 1", and says nothing about signals.
- A second Ctrl+C counts as the second one only half a second after the first.
- A program that detached itself (`setsid`) is meant to live on: the case `shell-grandchild-setsid` fails when it does not.
- A leak that shows once in hundreds of runs is not for the corpus. `test/flow-ends-its-programs.test.js` repeats such
  moments for both runtimes, as often as you say: `FNET_TEST_ROUNDS=600 bun test test/flow-ends-its-programs.test.js`.
- Give it to both runtimes. When only one kind of step is wrong, a twin with the other kind shows it.

## Related

- `what-does-flownet-guarantee-about-the-programs-it-starts.md`
- `develop-flownet-together-with-the-flownet-expert.md`
- `what-is-frun.md`
- `what-happens-to-the-programs-a-flow-started-when-an-atom-ends-it.md`
- `what-happens-to-the-programs-of-a-run-when-it-ends.md` of `@fnet/shell-flow`
