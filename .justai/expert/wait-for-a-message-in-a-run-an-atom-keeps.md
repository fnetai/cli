---
tags:
  - flownet
  - atom
  - host
  - run
  - wait
  - message
  - legs

summary: |
  An Atom keeps runs that wait: a run is made of legs, each leg runs the flow anew, and Atom
  keeps between them what the flow asked. A step reads the run this leg is of as
  engine.thisRun ({ id, key, leg, again, kept, message }) and waits by returning what
  engine.wait({ for, until, keep, tell, ask }) gave it (ask: a person answers, since 1.51.0).
  A node gets run and wait in its second
  argument. In a play list of entry: host, run: on a call step plays a leg. The receive:
  step keeps the place for the author (receive-a-message-at-a-step-of-a-run.md).

queries:
  # Questions
  - "How does a flow wait for a message in an Atom?"
  - "How does a run go on after it waits?"
  - "What is engine.thisRun?"
  - "What is engine.wait?"
  - "How does a flow keep a value for the next leg?"
  - "How does a node wait in an Atom?"
  - "How do I play the legs of a run that waits?"
  - "How does engine.wait ask a person?"

  # Noun/keyword phrases
  - "engine.thisRun"
  - "engine.wait"
  - "context.run context.wait"
  - "run that waits"
  - "legs of a run"

  # Imperative/task forms
  - "Wait for a payment before going on"
  - "Play a run that waits"
---

# Wait for a message in a run an Atom keeps

An Atom runs a flow in a process that it ends when it likes, so nothing waits in a process.
A run that has to wait (for a payment, an approval, a time) is made of **legs**: a leg ends by
saying what it waits for, Atom keeps the run, and when a message comes or the time is due Atom
runs the flow again, as the next leg. Each leg runs the flow anew, with the same params;
variables and open connections end with the leg. What the next leg needs, the flow asks Atom
to keep. (Atom's contract: `the-runs-that-wait.md`, rules RN1 to RN19.)

## What a step reads

| In a step | Atom's name | What it is |
| --- | --- | --- |
| `engine.thisRun` | `context.run` | `{ id, key, leg, again, kept, message }`: the run (its `id`), the key a message to this leg's wait must say, which leg this is (1 first), how many times this leg was lost and begun again, what the leg before kept, and the message that ended the wait (`{ name, data }`; `{ name, data, by, asked: true }` where a person answered an ask; not there when a time ended it) |
| `engine.wait` | `context.wait` | `({ for, until, keep, tell, ask })`: what a leg returns to say that the run waits |

`engine.run` is the engine's own method (it runs a flow), so the run is `engine.thisRun`.
Where the host keeps no runs (a command line program, a page, an MCP server), both are
`undefined`: read them with `?.`.

## Wait

A leg waits by **returning** what `engine.wait` gave it:

```yaml
order:
  params:
    - item: tea
  steps:
    - paid:
        if::e::engine.thisRun?.leg > 1:
          next: receipt

    - kept-nowhere:
        if::e::!engine.wait:
          raise: This order waits to be paid, so it runs where runs are kept, as in an Atom.

    - take:
        assign:
          - price: "e::({ tea: 2.5, latte: 4.5 })[v.item]"
        return: "e::engine.wait({ for: 'paid', keep: { item: v.item, price: v.price }, tell: { pay: v.price, run: engine.thisRun.id, key: engine.thisRun.key } })"

    - receipt:
        return:
          item: e::engine.thisRun.kept.item
          paid: e::engine.thisRun.message.data.amount
```

- `for`: a name, or a list of one to eight: the messages that end the wait (`a-z 0-9 . _ -`).
- `until`: a time, written as `Date.prototype.toISOString` writes one: when the wait ends by
  itself. Say `for`, `until`, or both.
- `keep`: a JSON value, at most 256 KiB written: the next leg's `engine.thisRun.kept`. Its
  key `$flownet` is Flownet's own (the place a `receive:` step keeps): a flow does not use it.
- `tell`: a JSON value, at most 64 KiB: what the first leg's request is answered with beside
  the run (`202`). It is how a caller learns what it needs to send the message: the run's
  `id` and this wait's `key` (`engine.thisRun.key`; each leg has its own). A wait whose key
  nobody was given cannot be ended by a message, only by its `until`.
- `ask` (since 1.51.0): `{ of, say, form, answers, about }`, a person answers the wait in the
  Atom, without the key. `for` may be left out where `answers` is given. The next leg's
  message is `{ name, data, by, asked: true }`. `ask-a-person-at-a-step-of-a-run.md` says what
  each part may hold; the `receive:` step with `ask:` is the way to write it.

`engine.wait` throws, inside the flow, where it is given anything else.

**No secret leaves by a wait.** In a project that declares `secrets:`, a `keep`, a `tell` or an
`ask` that holds a value read with `engine.secret` in this leg is refused before the host is asked to wait,
with the name of the secret and where it is (`keep.card.key`), never the value. Keep its name,
and read it again in the next leg. A node's `wait` is guarded the same
(`declare-and-read-the-secrets-a-project-needs.md`).

**The value is good only as the return of the same leg, from the flow that was run.** Do not
keep it in a variable for later, and do not return it from a flow that this one calls: a leg
that returns a wait from another leg or run has failed. A flow reads `engine.thisRun.leg`
first, as above, and goes to what that leg does.

Every leg has the time of a run (thirty seconds in an Atom unless it says otherwise); waiting
is how a run goes on for longer, up to the run's end (thirty days by default).

## A node

A node with `features: host: true` gets the same two in its second argument, beside the
request and the trigger:

```js
export default async (params, { run, wait } = {}) => {
  if (!wait) throw new Error('This node waits, so it runs where runs are kept, as in an Atom.');
  if (run.leg === 1) return wait({ for: 'paid', keep: { item: params.item }, tell: { run: run.id, key: run.key } });
  return { item: run.kept.item, paid: run.message.data.amount };
};
```

## Play it

In a play list of `entry: host` (`reference/play.md`), `run:` on a `call:` step makes it a leg.
The engine is given the run:
- leg 1 unless the step says another;
- with the `kept` and the `message` the step says.

It is also given a `wait` that stands in for Atom's: it refuses what Atom's refuses, and gives
back the wait written plainly, `{ wait: { for, until, keep, tell, ask } }`, so `returns:` can say it.
A value that only looks like that, which `engine.wait` did not give, is not a wait: the step
differs (in an Atom that run would be over). The stand-in takes a run to live 30 days, as an
Atom does unless its settings say otherwise, and refuses an `until` after that.

```yaml
$play:
  entry: host
  steps:
    - call: order
      with: { item: tea }
      run: {}
    - includes: { wait: { for: [paid], keep: { item: tea, price: 2.5 } } }
    - call: order
      with: { item: tea }
      run: { leg: 2, kept: { item: tea, price: 2.5 }, message: { name: paid, data: { amount: 2.5 } } }
    - returns: { item: tea, paid: 2.5 }
```

`fnet-reference/fnet/host/03.yml` (`frun host-03`) is this example, with a wait that is refused
and a run with no host to keep it.

## A step that keeps the place: receive:

`receive:` (`receive-a-message-at-a-step-of-a-run.md`) does the above for the author: the step
waits for a message or a time, keeps the place and the variables of the flow, and the next leg
goes on at the step after it. The flow reads from top to bottom and nothing reads the leg:

```yaml
    - paid:
        receive: { message: paid, tell: { run: e::engine.thisRun.id, key: e::engine.thisRun.key }, as: payment }
    - receipt:
        return: { paid: e::v.payment.data.amount }
```

`continue:` in a play list begins the next leg of the last run (`host/04.yml`), and
`continue: { answer }` answers an ask as a person would (`host/06.yml`). The `wait:`
step that exists waits for a signal in one process, and stays so.

Since 1.49.0.
