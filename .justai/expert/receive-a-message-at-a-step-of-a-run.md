---
tags:
  - flownet
  - atom
  - host
  - run
  - receive
  - message
  - legs
  - bpmn

summary: |
  receive: is a step where a run waits for a message, or a time, in a host that keeps runs
  that wait (an Atom), and goes on at the step after it in the next leg. It is BPMN's Receive
  Task. The step keeps the place and the variables of the flow for the author, so the flow reads
  from top to bottom and nothing reads engine.thisRun.leg. message, until, tell and as; only a
  step of the flow itself; a flow that receives is run, never called; tell reaches someone on
  the first leg only; until as toISOString writes it, within the run's 30 days; a lost leg runs
  again; 256 KiB; a fingerprint of the flow. Played with continue: in entry: host. With ask:
  (since 1.51.0) a person answers it: a User Task (ask-a-person-at-a-step-of-a-run.md).

queries:
  # Questions
  - "How does a flow wait for a message without reading the leg?"
  - "What is the receive step?"
  - "What is the difference between receive and wait?"
  - "How does a flow go on after a message comes in an Atom?"
  - "How does a run wait until a time?"
  - "What does a run keep for a receive step?"
  - "Why does the build refuse receive inside a for or a try?"
  - "Why can a flow with receive not be called?"
  - "Why does the receive step fail with this host keeps no runs?"
  - "Why is tell not answered after the first leg?"
  - "Why does a leg fail with another build of the flow?"
  - "How do I play the next leg of a run?"
  - "How is receive drawn in BPMN?"
  - "How does a receive step wait for a person instead of a system?"

  # Noun/keyword phrases
  - "receive:"
  - "receive message until tell as"
  - "Receive Task"
  - "$flownet fingerprint"
  - "continue: in a play list"

  # Imperative/task forms
  - "Wait for a payment at a step"
  - "Go on when the message comes"
  - "Wait until tomorrow in a run"

  # Symptoms
  - "the variable is a Date (keep it as text"
  - "keeps for the next leg is more than 256 KiB"
  - "the run waited in another build of the flow"
---

# Receive a message at a step of a run

`receive:` is a step where the run **waits for a message**, or a time, and goes on at the step
after it when the message comes. It works where the host keeps runs that wait: an Atom
(`wait-for-a-message-in-a-run-an-atom-keeps.md` says how an Atom runs them, in legs).

```yaml
order:
  params:
    - item: tea
  steps:
    - take:
        assign:
          - price: "e::({ tea: 2.5, latte: 4.5 })[v.item]"
    - paid:
        receive:
          message: [paid, cancelled]          # a name, or a list of 1 to 8
          until: e::new Date(Date.now() + 24 * 3600 * 1000)   # optional
          tell: { pay: v::price, run: e::engine.thisRun.id, key: e::engine.thisRun.key }
          as: payment                         # { name, data }; null when until ended the wait
    - receipt:
        return: { item: v::item, paid: e::v.payment.data.amount }
```

## Why

With `engine.thisRun` and `engine.wait` alone, a flow that waits keeps its own place: it reads
`engine.thisRun.leg` first and jumps to the step that leg does, and it puts in `keep` what the
next leg needs. That is the contract itself, and it still works. `receive:` keeps the place for
the author: the flow reads from top to bottom, in the order things happen, and nothing in it
reads which leg it is.

It is a new key, not `wait:`. `wait:` waits for a `signal:` **inside one process**
(`wait/01-10`) and keeps that meaning. `receive:` is BPMN's **Receive Task**, a task that waits
for a message, so the flow and its diagram say the same thing.

## What it does

- **In a host that keeps runs** (`engine.wait` is there), the leg returns
  `engine.wait({ for, until, tell, keep, ask })`, and the run waits.
  - `for` is `message`, `until` is `until`, `tell` is `tell`, `ask` is `ask`.
  - `keep` is the place: `{ $flownet: { flow, step, at, fingerprint, variables } }`. `step`
    is the path of the step that receives (`/order/paid`), `at` the path of the step the next
    leg begins at (`null` where the step was the last), `variables` the variables of the flow
    (`v`). `$params` is not kept: every leg is given the run's params.
  - `$flownet` is a key of `keep` that Flownet keeps for itself. A flow that calls
    `engine.wait` itself (`wait-for-a-message-in-a-run-an-atom-keeps.md`) does not use it in
    its own `keep`: the next leg would take it for a place to go on at.
- **The next leg:** the flow that was run finds `engine.thisRun.kept.$flownet`. It checks that
  the place is its own and of this build, puts the variables back, sets `v.<as>` to
  `engine.thisRun.message` (`{ name, data }`; `{ name, data, by, asked: true }` where a person
  answered an ask; `null` where the time ended the wait), and
  begins at `at`. The steps before the `receive:` do not run again. A step of the flow itself
  that stands before it in the list and exports functions (`modules` with `export:`, called as
  `m::<name>`) defines them again first; nothing else of that step runs (not its action, its
  `assign`, its `print` or its `sleep`). Only those: a function exported from inside another
  step (a branch, a `try`, a `steps` group, a function) before a `receive:` is refused by the
  build, and so is one name exported twice before it.
- **The last step:** where the `receive:` is the last step of the flow (or says `next: end`), the
  next leg ends at once: the run is over, and gives no value (as a flow that returns nothing).
  Write a `return:` after it to give one.
- **A host that keeps no runs** (a program, a page, an MCP server, an A2A agent): the step
  fails, `receive: step paid of the flow order waits for a message, and this host keeps no runs
  (engine.wait is not there): the flow runs where runs are kept, as in an Atom.` It never waits
  in the process instead: a runtime that does not support a construct refuses it.

**A secret is never kept.** In a project that declares `secrets:`, a `receive:` step whose
variables (or `tell`, or `ask`) hold a value read with `engine.secret` in this leg is refused: `receive:
step /order/paid of the flow order would keep the value of the secret payment_key (in the
variable key) for the next leg.` Set the variable to `undefined` before the step, and read the
secret again after it, in the next leg (`declare-and-read-the-secrets-a-project-needs.md`,
`host/05.yml`).

Beside `receive:` a step takes `next:` (where the next leg goes on), `enabled:`, and `title:`,
`description:`, `label:` and `dynamic:`, which say nothing of what it does. Anything
else that does work (`assign`, `return`, `print`, `call`, `retry`, `onerror` ...) would run in
one leg and be read in another, so the build refuses it: write it as a step of its own.

## The rules

**What the build refuses.**
- `receive:` only as a **step of the flow itself**. Inside a `for`, a branch of `parallel`, `if`
  or `switch`, a `try` or `except` (`onerror:` makes one), a `retry`, a `steps` group or a
  function of `modules`, the place is a closure that cannot be kept between legs.
- A flow with a `receive:` step is **run, never called**: `call: <that flow>` from another flow
  is refused. Only the flow that was run can return a wait (Atom's RN2).
- `message`: a name or a list of one to eight names, each once; a name is 1 to 64 of
  `a-z 0-9 . _ -`, as Atom takes it. Say `message`, `until`, or both (or `ask:` with
  `answers`, which are then what the step waits for). `as`: a variable name,
  not `__proto__`, `constructor` or `prototype`, nor one that starts with `$` (`$params`).
- The steps of a flow that receives have names of their own: two steps of one name would be one
  place to go on at.
- Before a `receive:`, functions are exported by steps of the flow itself (move `modules` with
  `export:` out of a branch, a `try` or a `steps` group into a step of the flow), and a function
  name is exported once: the next leg defines them again, and could not tell which was meant.
  A `message` written as an expression (`e::...`) is checked when the step runs, by the wait.
- `ask`: its shape (only `of`, `say`, `form`, `answers`, `about`; `of` and `say` there;
  `message:` or `answers`; each answer `{ name, label, form: false }`, its name one of
  `message:`), as `ask-a-person-at-a-step-of-a-run.md` says.

**What a flow has to know** (Atom's contract, `the-runs-that-wait.md`; agreed with Atom):
1. **`tell` reaches someone only on the first leg of a request.** It is what the `202` that
   began the run says (RN4); on any later leg it is thrown away (RN2), and the key is never
   answered by itself. A later `receive:` hands its key out by the flow's own means (a mail, a
   call to another system), in a step before it.
2. **`until` is a `Date`, or text exactly as `toISOString` writes it**
   (`2026-12-14T12:00:00.000Z`). The step writes a `Date` so; other text fails the step. It is
   no later than the run's end: 30 days from its first leg, unless the Atom's start settings
   say otherwise (`ATOM_RUN_DAYS`, 1 to 365).
3. **A leg that was lost is run again** (RN11), so the steps before a `receive:` (from the
   last one) may run twice. Key what must happen once (a payment, a mail) on
   `engine.thisRun.id` and `engine.thisRun.leg`: they are the same when a leg runs again.
4. **256 KiB** is what a run keeps of one wait, written as JSON, `$flownet` and the variables
   together. The variables grow with every `as:`. Past it the step fails and names the
   largest variable. A variable JSON cannot write as it is (a function, a `Date`, a `Map` or
   another class instance, a cycle, `NaN`, `undefined` in a list) fails the step and is named
   by its path: nothing is dropped. Set a variable to `undefined` before the step to leave it
   out.
5. **The fingerprint**: `$flownet` carries a digest of the flow as it is written. A leg whose
   build has another fingerprint, or no such step, fails (`receive: the run waited in another
   build of the flow order ...`) and does not jump to a place it does not know. Atom runs every
   leg from the version the run began with (RN10); this is a second check on Flownet's side.

Every leg has the time of a run (thirty seconds in an Atom unless it says otherwise); waiting is
how a run goes on for longer.

## BPMN

A `receive:` step is a **Receive Task**, named by its message (`paid, cancelled`), with a
message element where it is one name. `until:` is a **timer boundary event** on it (with the
time where it is written as it is, an expression has none). The wait ends by the message or by
the time, and the flow goes on at the same step either way: the task and its timer each have a
way out to it. Where the step is the last, both go to one end event.

With `ask:`, the step is a **User Task** instead, named by `say` where it is written as it is,
with no message element; the timer is the same.

## Ask a person: ask:

`ask:` (since 1.51.0) makes the wait one that a person answers, in an Atom: `ask: { of, say,
form, answers, about }`, Atom's ask. The person's answer comes to `as:` as `{ name, data, by,
asked: true }`; a flow checks `asked === true` before it takes a person's word, since a keyed
message can end the same wait. `ask-a-person-at-a-step-of-a-run.md` says it whole, and
`fnet-reference/fnet/host/06.yml` (`frun host-06`) plays it:

```yaml
    - approval:
        receive:
          ask:
            of: finance
            say: Approve this expense?
            answers:
              - { name: approve, label: Approve }
              - { name: reject, label: Reject }
          as: decision
```

## Play it

In a play list of `entry: host` (`reference/play.md`), `continue:` begins the next leg of the
last run, as an Atom does when the message or the time comes. It is given:
- the same flow, params and request as the run's first leg;
- the leg one more, and the last wait's `keep` as `kept`;
- the message the step says (none: the wait's `until` ended it).

It differs where the last leg did not wait, where the wait is not for that message (an Atom
answers `409 run.not_waiting`), or where it has no `until` and no message is said. A message
that is to be refused says so: `continue: { message: { name: refunded }, refused:
run.not_waiting }` holds where the wait is not for it, and begins no leg: the run still waits. The stand-in
answers `tell` on a first leg only: on a later leg it is dropped from the wait it gives back,
and the player says so in a `note` line. Where the wait asks a person, `continue: { answer: {
name, data, by } }` answers it as the person would (`ask-a-person-at-a-step-of-a-run.md`).

```yaml
$play:
  entry: host
  steps:
    - call: order
      with: { item: tea }
      run: {}
    - includes: { wait: { for: [paid, cancelled], keep: { $flownet: { step: /order/paid, at: /order/confirm } } } }
    - continue: { message: { name: paid, data: { amount: 2.5 } } }
    - includes: { wait: { for: [picked-up] } }
    - continue: { message: { name: picked-up } }
    - returns: { item: tea, paid: 2.5, picked: true }
```

`fnet-reference/fnet/host/04.yml` (`frun host-04`) is this example: two waits in a row, a
message that is refused, a wait for a time alone, a function of `modules` used after the wait, the refusals of a variable JSON cannot write and of an `until` that is not
such a time, a leg of another build, and a host that keeps no runs.

Since 1.49.0 (fnetai/cli#212). `secrets:` since 1.50.0 (fnetai/cli#215); `ask:` since 1.51.0
(fnetai/cli#218).
