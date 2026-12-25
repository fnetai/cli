---
tags:
  - flownet
  - flow
  - schedule
  - cron
  - timer

summary: |
  Write `schedule: "<cron>"` on a step: the rest of the step becomes a task that runs by that
  cron, in the same flow. The step is over when the task is set, so the flow goes on at once;
  the task lives as long as the program, and a stopped run stops it. Five fields, or six with
  the seconds first.

queries:
  # Questions
  - "How do I run a step on a schedule?"
  - "How do I run something every five minutes in a flow?"
  - "Is there a cron in Flownet?"
  - "What is the schedule step?"
  - "Does the flow wait for a scheduled step?"
  - "How do I stop a scheduled step?"
  - "Why does my flow with a schedule never end?"

  # Noun/keyword phrases
  - "schedule: on a step"
  - "cron expression"
  - "schedule timezone"
  - "node-cron"
  - "recurring task"
  - "timer start event"

  # Imperative/task forms
  - "Schedule a step"
  - "Run a call every minute"
  - "Run a task every night"

  # Symptoms
  - "The program with a schedule does not exit"
  - "The build fails with print on a schedule step"
  - "Invalid cron expression"
---

# Run a step on a schedule

```yaml
main:
  steps:
    - setup:
        assign:
          - runs: 0

    - every-five-minutes:
        schedule: "*/5 * * * *"        # minute hour day month weekday
        call: check-orders             # the rest of the step is the task
        print: e::'checked at ' + new Date().toISOString()

    - go-on:
        return: the task is set
```

- **The cron** has five fields (minute, hour, day of the month, month, weekday), or six with
  the seconds first (`"* * * * * *"` is every second), or a nickname (`@yearly`, `@annually`,
  `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly`). The long form adds a time zone and a
  switch: `schedule: { cron: "0 9 * * *", timezone: Europe/Istanbul, enabled: true }`. Both
  `timezone` and `enabled` accept expressions (for example `timezone: v::tz`, `enabled: e::v::on`).
  Literal `cron` and `timezone` values are checked at build time in both Bun and Rust; expression
  values are checked at runtime and fail the step cleanly.
- **Day-of-month and weekday use AND.** `0 0 13 * 5` runs on Friday the 13th (not every Friday
  and every 13th). Wrap-around ranges (`fri-mon`, `22-2/2`), `L`, `L-1..L-30`, `1W..31W`, `LW`,
  `0#1..7#5`, `0L..7L`, `?`, month/weekday names, and `0`/`7` for Sunday are supported.
  `1/5`, `*/0`, `@reboot`, impossible dates (`0 0 31 2 *`), tabs, `+1`, weekday `8`, `1,,2`,
  `1.5`, `-1`, `H`, and 4- or 7-field patterns are refused.
- **Both Bun and Rust runtimes are supported.** The Rust runtime parses the same cron rules and
  reuses `jiff` for IANA time zones (no extra time crate).
- **DST transitions:** In Rust, a spring-forward nonexistent wall time (such as `30 2 * * *` in
  `America/New_York` on `2026-03-08`) is skipped to the next matching day (`2026-03-09T06:30:00Z`).
  A fall-back ambiguous wall time (such as `30 1 * * *` on `2026-11-01`) runs once on the first
  occurrence (`2026-11-01T05:30:00Z`); starting between the two occurrences skips the second.
- **Missed ticks:** After sleep or a long stall, ticks are not replayed in a burst. The runner
  fires once immediately, writes one warning line to standard error reporting what was missed,
  and resumes wall-clock alignment.
- **Overlap and errors:** Ticks run concurrently without a skip-if-running lock. A run that fails
  is written on standard error (`Scheduled task '<stepKey>' failed: ...`, secret-redacted when
  `secrets:` is enabled), and the next run comes.
- **The flow does not wait.** The step is over when the task is set; `go-on` runs at once.
  When `enabled: false`, the step skips straight to the next step and a standalone CLI exits
  naturally with `0`.
- **The task runs in the same flow**: it reads and sets the variables of the flow. What a run
  of it returns goes nowhere (a `return:` on the step is given by the flow when the task is
  set). In Rust, a tick does not wait behind `main`'s `parallel:` queue, while steps inside one
  tick keep deterministic `parallel:` order.
- **It lives as long as the program.** When `enabled: true`, the standalone CLI prints the flow
  result before the first tick and does not end by itself until signalled (`SIGINT`/`SIGTERM`),
  which also ends active `shell:` commands by the process-tree rules. A run that is stopped (a
  cancelled call of a tool, a cancelled task of a skill, MCP stdio EOF) stops its tasks. A flow
  has no step that stops a task it set. A schedule belongs to a program that stays: in a tool of
  the MCP server, a call of a 2026-07-28 client stops the tasks it set when it returns.

`print:` and `assert:` on the step are the task's, said each time it runs. Up to 1.37.0 they
were also written into the step as they stood: with an expression (`e::`) the build failed,
and a plain text failed the run when the task was set.

In the BPMN diagram the step is a sub-process that starts with a timer, and the timer has the
cron (`get-a-bpmn-diagram-of-a-flow.md`).

## Related

- `reference/flows.md`, "Steps" (`schedule`)
- `schedule/01.yml`
