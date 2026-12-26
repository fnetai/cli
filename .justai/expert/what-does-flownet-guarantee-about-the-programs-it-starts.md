---
tags:
  - flownet
  - process
  - contract
  - signals
  - timeout
  - ctrl-c
  - frun
  - avioos

summary: |
  The Flownet process-tree contract (`G1`–`G10`): what `frun`, the Flownet CLIs, Bun flows,
  Rust flows, and `fnode` CLI binaries guarantee about the programs they start — ordered shutdown,
  root ownership, nested coordination, signal discipline, terminal/process groups, step timeouts,
  held captured output, `gracefulTimeout`, one CLI starter door, and temporary script cleanup —
  plus explicit limits (including `Bun.spawn`, `Bun.$`, sync calls, `filemap`, and `setsid`) and
  the boundary to avioos.

queries:
  # Questions
  - "What does Flownet guarantee about the programs it starts?"
  - "What is the Flownet process tree contract?"
  - "What happens to a child started with Bun.spawn or Bun.$?"
  - "What happens to a program my code leaves behind when it exits?"
  - "How do I start a process that outlives a Flownet CLI or flow?"
  - "Does a timeout stop filemap?"
  - "What is the boundary between Flownet and avioos for process cleanup?"
  - "What exit codes do Flownet signals and timeouts return?"
  - "What error does a flow give when a program cannot start because too many files are open?"

  # Noun/keyword phrases
  - "Process tree contract"
  - "G1 G2 G3 G4 G5 G6 G7 G8 G9 G10"
  - "FNET_RUNS"
  - "gracefulTimeout"
  - "EMFILE too many open files ulimit -n"
  - "detached: true"
  - "exit code 124 130 143 129 131"

  # Imperative/task forms
  - "Check what Flownet guarantees for child processes"
  - "Keep a child process alive after a Flownet program exits"
  - "Configure gracefulTimeout inside avioos"

  # Symptoms
  - "A child started with Bun.spawn survived SIGTERM"
  - "A child started by my code ended when the CLI exited"
  - "filemap kept running after a shell timeout"
---

# What does Flownet guarantee about the programs it starts?

Applies to `frun`, the Flownet CLIs (`fnet`, `fnode`, `fbin`), Bun flows, Rust flows, and `fnode` CLI
binaries (never plain library imports or browser/app bundles).

## Guarantees (`G1`–`G10`)

- **G1 — Ordered shutdown.** When a program ends — normally, by error, by `exit:`, or by `SIGINT`,
  `SIGTERM`, `SIGHUP` (when not already ignored), or `SIGQUIT` — every program it followed **and
  everything below them**, found by parent, origin, `FNET_RUNS` mark, or process group, ends in
  order. After Ctrl+C, processes in the same process group have already heard `SIGINT` from the
  terminal and are not told again; processes that ignore `SIGINT`, live in another group, or whose
  parent ended without passing it on receive `SIGTERM`. After half of `grace`, survivors not yet told
  receive `SIGTERM`. After `grace` (`5 s` by default), `SIGKILL` ends what is left.
  - **`exit:` and `leave(code)`:** `exit:` goes through the same shutdown door as signals
    (`leave(code)` in `@fnet/end-tree`). The **first `exit:` wins** (concurrent callers park, no
    `ProcessManager disposed` race, no further step or `except:` runs, and the requested exit code
    stays). Once `exit:` has begun, the program leaves, and a **signal arriving during `exit:`
    wins** — including during the `200 ms` output-flush window before exiting — listener or not,
    so the process leaves by that signal. **Limits:** (1) when a host program installs its own
    `SIGINT`/`SIGTERM` listener (`leaves: false`), the signal comes **first** so the program stays
    while its commands end, and then a step reaches `exit:`, `leave()` rejects (`The run was ended
    by <signal>.`) instead of hanging; (2) flow code that starts no program (`assign`, `print`,
    `e::`) is not held during an exit, and if it ends the program itself, its exit code wins.
  - **`SIGINT` without a terminal:** `SIGINT` counts as heard by the terminal group only when our
    process is in the foreground group of its controlling terminal (`tpgid === pgid`, read once at
    the moment of the signal). Without a terminal (`kill -INT <pid>`, CI cancel, supervisor) or as a
    background job of a terminal, a leaf child catching only `SIGINT` (such as Python's default
    handler) receives `SIGINT` so its cleanup runs; all other children (including shells with
    children) receive `SIGTERM` after `HEARD_TRIES` (`8 * 10 ms`) to detect `timeout -s INT` to a
    group, while our exit code stays `130`.
  - **Limit of ours (kept identical across Bun and Rust):** `kill -INT <pid>` sent to a process that
    *happens* to be in the foreground group of a terminal (e.g. `docker run -t` stopped with `SIGINT`)
    cannot be distinguished from a tty Ctrl+C without `SA_SIGINFO` (not available in Bun), so it falls
    back to `SIGKILL` after `grace`.
  - **Group `SIGINT` without a terminal (`timeout -s INT`, `KillSignal=SIGINT`):** Flownet cannot
    tell whether other processes in the group also received `SIGINT`. After `80 ms`, a child that
    needs more than `80 ms` to clean up and treats a second signal as "exit now" (or a Python
    `finally:` interrupted by a second `SIGINT`) can be cut short. Nothing is left behind and
    nothing hangs; to avoid this, use `timeout -s TERM` or `KillSignal=SIGTERM` (the default of
    both).
- **G2 — Root rule.** What a program started is below it, and ends with it when the program exits.
  A program that your code starts and leaves behind ends with yours; give it `detached: true` if it
  is to stay (for example, opening a browser with `xdg-open`). **"Ends normally"** means the process
  actually reaches exit (a program holding a live non-`unref()`'d child handle in Bun/Node has not
  ended yet; call `child.unref()` or `process.exit()` to exit while a child runs). In generated
  programs (`fnet` flows and `fnode` CLIs), `leaves` is `false` so user code keeps its own signal handlers.
  - **Bun limit:** started with `Bun.spawn`, `Bun.$` or a sync call: ends with the program at every
    end but a signal that nobody hears. Outside the program, `frun` and the CLI above, a cgroup of
    systemd, a container, or an avioos takes care then. Non-detached `node:child_process` spawns
    (`spawn`, `exec`, `execFile`, `fork`) are heard via `node:diagnostics_channel`, so signal
    listening turns on while they run and off again when they end (CPU loops keep default Ctrl+C).
  - **Sync and async Rust `fnode` CLI:** handled by a zero-crate pure-`std` self-pipe watcher
    thread (spawned before installing signal handlers), so even a tight `loop {}` handles Ctrl+C
    and exits `130`. Concurrent exit/signal cleanups synchronize on one `Mutex + Condvar` latch so
    the second caller always waits for completion, and once a signal is heard the process leaves by
    that signal.
- **G3 — Nested programs.** Nested programs coordinate their shutdown through `fnet-ending-<topmost>`:
  one Ctrl+C is one, also for a flow in a flow, and nobody is told twice.
- **G4 — Signal discipline.** A second `SIGINT` at least `500 ms` after the first kills at once and
  skips the remaining grace period. A faster second `SIGINT` is still the first. Other signals
  arriving while already leaving do not double-trigger or shorten grace. The program ends by the
  signal so its caller sees `130` (`SIGINT`), `143` (`SIGTERM`), `129` (`SIGHUP`), or `131`
  (`SIGQUIT`). `SIGHUP` is left alone if ignored at startup (`nohup`) or handled by the program
  itself.
- **G5 — Terminal and process group.** `frun`, CLI pass-through runners, `shell:`, and `pipeline:`
  with `isolate: false` keep the caller's process group and terminal. `pipeline:` with
  `isolate: true` and `call: bin:` start a new process group on Unix.
- **G6 — Step timeouts.** When a `timeout:` expires, the timed-out step or group stops, nothing
  further in it runs (no next command and no next retry), everything it started has ended in one
  `grace` period, and only then does the step fail — with exit code `124` for `shell:` and error
  code `TIMEOUT` for `pipeline:` and `call: bin:`.
  - In `shell:`, bare-number `timeout:` means **seconds** everywhere (top-level, `command:`, `steps:`,
    `parallel:`, `fork:`), reversing `#512`. Explicit suffix strings (`"500ms"`, `"5s"`, `"1m"`)
    are accepted everywhere.
  - Because nested `fork:` does not wait, `timeout:` on nested `fork:` emits a warning.
  - **One exception:** in-process `filemap:` has no abort signal today; it is cut after the timeout
    returns `124`, and continues in the background while no further step runs.
  - **Object form `{ command: }`:** supported in both Bun and Rust `shell:` with `env:` merged onto
    the enclosing `env:`, `wdir:`, `captureName:`, `retry:`, and `timeout:` (in seconds).
  - **Fork ownership:** a `fork:` remains owned by the scope that started it; a scope stays attached
    to its owner (parent scope, or `ProcessManager` for a root scope) until it has no live children,
    no active `fork:` tasks, and no attached sub-scopes. With an internal manager, normal completion
    cancels and ends before releasing; with an external manager (such as `frun`), `rootScope` stays
    registered until idle so forks keep running until done or the caller disposes / signals.
- **G7 — Held captured output.** `shell:` waits until everybody has closed captured stdout and stderr,
  as `$(...)` of a shell does (unless cancelled while a `setsid` survivor holds the pipe);
  `pipeline:` cuts after `5 s` of post-exit idle output.
- **G8 — `gracefulTimeout`.** `gracefulTimeout` has no cap in Flownet; it is the user's word,
  honored even with an external `ProcessManager` and by built-in commands (`sleep:`, `echo:`,
  `pause:`). When a flow runs inside avioos, keep it within avioos's shutdown window.
- **G9 — CLI starters.** Every non-interactive Flownet CLI starter owns its process tree through one
  mechanism (`src/utils/run-process.js` backed by `@fnet/end-tree`). Interactive pass-through
  (`express enter`), OS service management (`fservice`), and package install (`postinstall`) pass
  through intentionally.
- **G10 — Temporary scripts.** Temporary script files created by `useScript: true` are removed when
  the step or program ends (including on timeout).

## What is not guaranteed

- **Intentional detachment:** a program that takes a session of its own (`setsid`) or starts with
  `detached: true` lives on; OS services registered with `fservice` are owned by the OS service
  manager; `express enter` is owned by the user's terminal.
- **Outside Flownet's reach:** `kill -9` (`SIGKILL`), out-of-memory kill, power loss, segfault, or
  abort.
- **Known limits:** `SIGTERM` while only
  leftovers remain; worker threads; and `Bun.spawn` / `Bun.$` / sync calls in Bun when terminated
  by an unheard signal. (The macOS fast shell exit gap for a system program such as
  `/bin/sleep 60 &` is closed on both runtimes via inherited unit pipe descriptors in
  `FNET_RUN_FDS`: Rust flows have it natively, and Bun flows plus CLI starters — `shell:`,
  `call: bin:`, `pipeline:`, `play/`, and `runProcess()` — use `startIn` from
  `@fnet/end-tree` `0.4.0` / `@fnet/shell-flow` `0.10.0`. Each running child on macOS holds one
  extra inherited pipe file descriptor (e.g., 40 concurrent `pipeline:` steps used ~130 fds vs ~88
  previously under a hard `ulimit -n`). `modernSession` in `play/` is started by
  `@modelcontextprotocol/client`'s `StdioClientTransport`, so the MCP server inside it ends its own
  programs.)

## Too many open files (`EMFILE`, `ulimit -n`)

Each running child process holds several file descriptors (stdin, stdout, stderr, and on macOS one extra unit pipe descriptor for `FNET_RUN_FDS`). Running many programs at once under a low `ulimit -n` can exhaust the process descriptor limit.

When a step cannot start its program because too many files are open, it fails instead of hanging on a missing pipe (since `fnetai/cli#567`):

| Step | Bun | Rust |
| --- | --- | --- |
| `pipeline:` | `PipelineError`, `code: "EMFILE"`, message includes `EMFILE` / `too many open files` | `PipelineError`, `code: "EMFILE"` (mapped from errno `24`) |
| `call: bin:` | `BinaryCallError`, `code: "EMFILE"`, message includes `EMFILE` / `too many open files` | `BinaryCallError`, `code: "EMFILE"` (mapped from errno `24`) |
| `shell:` (captured commands) | `Error: EMFILE: too many open files, socketpair` (`code: "EMFILE"`) | `ShellError` with `code: "SPAWN_ERROR"` and message `Failed to execute shell command: <os error>` |

- On both runtimes, `try:` / `except:` catches `EMFILE` failures from `pipeline:` and `call: bin:` (`error.name` and `error.code`).
- Rust maps `EAGAIN` (Linux `11`, macOS/BSD `35`), `ENOMEM` (`12`), `ENFILE` (`23`), and `EMFILE` (`24`) cleanly onto `error.code`.
- If a flow runs many concurrent steps, raise the open-file limit (for example `ulimit -n 1024` or higher) or bound concurrency.

## Windows (`fnetai/cli#527`)

Both Bun (`@fnet/end-tree` via `bun:ffi` `kernel32.dll`) and Rust (pure `std` `kernel32` bindings)
use **one Job Object per followed child** — never on the root process itself — with
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK` and a single Toolhelp snapshot
descendant pass filtered by `GetProcessTimes` (`child >= parent` at every level, skipping unreadable
times) to close the start-to-assign race without pulling PID-reused strangers into the job.
`taskkill /PID <pid> /T /F` stays only as a fallback when `bun:ffi` is unavailable (for example
under Node.js) or when neither the child nor any verified descendant could be assigned.

- **What is promised on Windows:**
  - Followed children and what they leave behind (including `cmd /c start /B` orphans) stay alive
    while the flow runs (non-empty or unreadable released job handles are kept until confirmed
    empty, their enclosing scope mark times out, or the root ends; empty handles close immediately
    so 10 000 quick commands do not leak handles).
  - When a scoped `timeout:` fires, kept jobs carrying that scope's mark end with it while jobs
    from steps outside that scope live on until the root ends.
  - When the root ends — normally, by error, by `exit:` / `leave(code)`, by Ctrl+C / `CTRL_BREAK` /
    `CTRL_CLOSE`, or when killed with `TerminateProcess` — every followed and kept job ends with it.
    After `TerminateJobObject`, Flownet polls until the job is empty (up to `1 s`) before closing the
    handle.
  - `pipeline:` and `call: bin:` share the caller's console whenever the flow is attached to one
    (`GetConsoleProcessList() > 0`), including a hidden console (`CREATE_NO_WINDOW`, as CI runners
    use) so one Ctrl+C reaches everyone; `CREATE_NO_WINDOW` / `windowsHide: true` is applied only
    when the flow has no console at all (`DETACHED_PROCESS`).
  - `CTRL_C` followed by `CTRL_BREAK` (or a second `CTRL_C` at least `500 ms` later) hurries and
    terminates jobs immediately. `CTRL_BREAK` alone acts as the first signal.
  - Nested programs coordinate through `fnet-ending-<topmost>` just like Unix.
  - If only `cmd.exe` remains in a job for two consecutive polls after a console signal, the job
    is terminated so `.cmd` shims do not hang at `Terminate batch job (Y/N)?`.
  - Release-note line: *a program left behind by a step used to outlive the flow on Windows and now
    ends with it.*
- **Named Windows limits:**
  - **`detached: true` holds for the outermost program only:** under `frun` or `fnet cli`, the flow
    itself runs inside its parent's Job Object, so a `detached: true` child lives on after the
    inner flow exits and **ends when the outer `frun` / `fnet cli` ends**. To outlive `frun`, launch
    through the OS (for a page: `explorer.exe <url>`) or with `CREATE_BREAKAWAY_FROM_JOB`.
  - **No polite `timeout:`, `exit:`, or normal end:** `timeout:`, `exit:` / `leave(code)`, and
    normal step/root ends terminate the job immediately via `TerminateJobObject` (no safe polite
    request exists for arbitrary Windows programs).
  - **No unconditional `setsid`:** only a program started with `detached: true` (outermost process
    only) or one that explicitly asks for `CREATE_BREAKAWAY_FROM_JOB` leaves the tree.
  - **`"Terminate batch job (Y/N)?"` line may still be printed** by `cmd.exe` before the two-poll
    cleanup terminates it.
  - **Exit code is `130` for `CTRL_C` / `CTRL_BREAK` and `129` for `CTRL_CLOSE`** (matching
    `SIGHUP` on Unix) when heard.
  - **`CTRL_CLOSE_EVENT` grace cap:** Windows forcefully terminates a console process about `5 s`
    after `CTRL_CLOSE_EVENT`, so Flownet caps close cleanup at `4 s` (`4000 ms`). Windows also
    delivers `CTRL_CLOSE_EVENT` in reverse attachment order, so a stubborn child can be killed by
    the OS after `~5 s` before the flow receives the event.

## Boundary to avioos

Flownet answers for the process tree inside a run, with a default `5 s` ordered grace period. avioos
starts each flow in its own process group, gives it up to `10 s` after `SIGTERM` to finish on its
own (stay under `9 s`), then runs its own ordered cleanup passes on remaining tracked descendants,
handles crash recovery, and uses a Linux subreaper and container PID 1 zombie reaper. Flownet itself
uses no subreaper.

## Related

- `what-is-frun.md`
- `what-happens-to-the-programs-of-a-flow-when-it-is-told-to-end.md`
- `how-is-the-ending-of-processes-tested.md`
- `end-a-process-and-everything-below-it.md` and `how-does-flownet-know-which-processes-are-its-own.md` of `@fnet/end-tree`
