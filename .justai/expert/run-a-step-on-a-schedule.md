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
  the seconds first (`"* * * * * *"` is every second). The long form adds a time zone and a
  switch: `schedule: { cron: "0 9 * * *", timezone: Europe/Istanbul, enabled: true }`.
- **The flow does not wait.** The step is over when the task is set; `go-on` runs at once.
- **The task runs in the same flow**: it reads and sets the variables of the flow. What a run
  of it returns goes nowhere (a `return:` on the step is given by the flow when the task is
  set). A run that fails is written on the standard error, and the next run comes.
- **It lives as long as the program.** `fnet cli` with a schedule does not end by itself. A
  run that is stopped (a cancelled call of a tool, a cancelled task of a skill) stops its
  tasks, since the Flownet CLI 1.38.0. A flow has no step that stops a task it set. A
  schedule belongs to a program that stays: in a tool of the MCP server, a call of a
  2026-07-28 client stops the tasks it set when it returns.

`print:` and `assert:` on the step are the task's, said each time it runs. Up to 1.37.0 they
were also written into the step as they stood: with an expression (`e::`) the build failed,
and a plain text failed the run when the task was set.

In the BPMN diagram the step is a sub-process that starts with a timer, and the timer has the
cron (`get-a-bpmn-diagram-of-a-flow.md`).

## Related

- `reference/flows.md`, "Steps" (`schedule`)
- `schedule/01.yml`
