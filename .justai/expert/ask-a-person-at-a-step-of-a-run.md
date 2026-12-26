---
tags:
  - flownet
  - atom
  - host
  - run
  - receive
  - ask
  - approval
  - person
  - form
  - bpmn
  - mcp
  - a2a

summary: |
  receive: with ask: is a step where a run waits for a person to answer: in an Atom (since
  1.51.0), in a terminal (fnet cli / built bin) or as MCP elicitation when the flow runs as
  an MCP tool (since 1.52.0), or as A2A input-required when the flow runs as an A2A skill
  (since 1.53.0). ask: { of, say, form, answers, about } is Atom's ask (the-asks.md AS1): of
  names the role that answers, say what the person is asked, form the fields (MCP
  elicitation's flat schema), answers the buttons (form: false on a reject). Without message:,
  the answers are what the run waits for. as: gets { name, data, by, asked: true } from a person
  (by is the Atom user id in an Atom, the machine user name in a terminal, 'mcp' in MCP, or
  'a2a' in A2A), { name, data } from a keyed message, null when until ended the wait: check
  asked === true. The step is BPMN's User Task, named by say. No secret in an ask. Played with
  entry: host (continue: { answer }), entry: program (run: with answers:), entry: mcp (call:
  with answers:), and entry: a2a (send: / continue: true / cancel: true).

queries:
  # Questions
  - "How does a flow ask a person to approve in an Atom?"
  - "How does a run wait for a person to answer?"
  - "What is receive with ask?"
  - "How does a flow show a form to a person in an Atom and wait for it?"
  - "How does a flow know that a person answered and not a system?"
  - "Who can answer an ask?"
  - "How do I let a person reject without filling in the form?"
  - "Which fields can the form of an ask have?"
  - "Why can an ask not ask for a password?"
  - "How do I play a person's answer to an ask?"
  - "What does as: get when a person answers?"
  - "How is an approval drawn in BPMN?"
  - "Can a flow ask a person without an Atom?"
  - "How does receive with ask work over A2A input-required?"

  # Noun/keyword phrases
  - "receive: ask:"
  - "ask of say form answers about"
  - "User Task"
  - "asked: true"
  - "continue: answer"
  - "ask.invalid"

  # Imperative/task forms
  - "Ask finance to approve an expense"
  - "Wait for a manager's approval"
  - "Ask a person for a few fields in a run"

  # Symptoms
  - "refused: ask.invalid"
  - "receive: ask: with neither message nor answers"
  - "would show the value of the secret"
  - "A form never asks for a secret"
---

# Ask a person at a step of a run

`receive:` with `ask:` is a step where the run **waits for a person to answer**: an approval,
a decision, a few fields to fill in. It works where the host keeps runs that wait, an Atom.
The person answers in Atom's shell (or `POST /api/v1/runs/<id>/answer`, in a session), and the
flow goes on at the step after it, with the answer in the variable `as:` names.

```yaml
main:
  params:
    - amount: 0
  steps:
    - approval:
        receive:
          ask:
            of: finance                         # the role that answers
            say: Approve this expense?          # what the person is asked
            form:                               # the fields they fill in (optional)
              type: object
              properties:
                category: { type: string, title: Category, enum: [travel, meals, equipment] }
                refund: { type: number, title: Refund in EUR, minimum: 0, default: v::amount }
                receipt: { type: boolean, title: A receipt is attached }
              required: [category, refund]
            answers:                            # the buttons (optional)
              - { name: approve, label: Approve }
              - { name: reject, label: Reject, form: false }   # no form for a reject
          until: e::new Date(Date.now() + 7 * 24 * 3600 * 1000)
          as: decision

    - expired:
        if::e::v.decision === null:
          return: { approved: false, expired: true }
    - asked:
        if::e::v.decision?.asked !== true:
          return: { approved: false, said: e::v.decision.name }
    - rejected:
        if::e::v.decision.name === 'reject':
          return: { approved: false, by: e::v.decision.by }
    - pay:
        return: { approved: true, by: e::v.decision.by, refund: e::v.decision.data.refund }
```

## Why

A run that waits for a message needs someone to send it with the wait's key: a system, a
webhook. Many waits are for a person: an approval, a choice, a correction. Atom keeps who may
answer, shows the person what waits for them, checks what they fill in, and says who answered.
`ask:` says it in the flow, as a step of its own, and the diagram draws it as a task a person
does.

## What it does

The step is a `receive:` step (`receive-a-message-at-a-step-of-a-run.md`): it keeps the place
and the variables of the flow, the leg returns `engine.wait(...)`, and the next leg goes on at
the step after it. With `ask:`, the wait is also given the ask, as it is written:

- `of`: who answers. A role name (`finance`), or a list of up to 16 (`[manager, hr]`). An
  administrator of the Atom maps each role to users and groups where they let the version run
  (Atom's AS3). `user:<id>` and `group:<id>` work only where the administrator lets the flow
  name them directly (`direct: true`). `fnet play` cannot know an Atom's mapping: it takes any
  role, and prints a `note` where `of` names a user or a group directly.
- `say`: what the person is asked. Plain text of 1 to 200 characters: no line break, tab,
  control or direction character.
- `form` (optional): the fields the person fills in. MCP elicitation's flat schema: `type:
  object`, `properties` (1 to 32), `required`, `additionalProperties: false`. A field is a
  `string` (`title`, `description`, `default`, and `minLength`/`maxLength`/`format` (`email`,
  `uri`, `date`, `date-time`), or `enum` with `enumNames`, or `oneOf` of `{ const, title }`),
  a `number` or an `integer` (`minimum`, `maximum`), or a `boolean`. No object, list or null
  field; no `pattern`, `writeOnly` or `format: password`.
- `answers` (optional): the buttons, 1 to 8, each `{ name, label }`. `name` is the name of the
  message the answer ends the wait with; `label` is what its button says (1 to 64 characters).
  `form: false` on one (a reject) lets the person choose it without filling in the form.
- `about` (optional): the id of an atom the ask is about; the shell links it.

**Without `message:`**, the answers are what the run waits for: the step sends no `for`, and
the Atom takes it from the answers. **With `message:`**, every answer is one of its names; a
name in `message:` that is not an answer ends the wait only by a keyed message (a system that
withdraws the request), never by a person.

The ask, or any field of it, may be an expression (`say: "e::'Approve ' + v.item + '?'"`,
`default: v::amount`, `ask: e::v.ask`). It is evaluated when the step runs.

## What `as:` gets

| The wait ended by | `v.<as>` |
| --- | --- |
| a person's answer | `{ name, data, by, asked: true }`: `by` is the user who answered, as the Atom's session says; `data` (when the answer takes the form) has passed the form |
| a keyed message (`POST /message`, with the wait's key) | `{ name, data }`, with no `asked` and no `by` |
| `until` | `null` |

A keyed message can end a wait that asks (a system cancels a pending approval). So a flow
that acts on a person's word checks `v.decision?.asked === true` first; only then are `by` and
`data` the person's.

## The rules

**What the build refuses** (what is written as it is; an expression is checked when the step
runs):
- an `ask:` that is not a map, or holds a key other than `of`, `say`, `form`, `answers` and
  `about`;
- an ask without `of` or without `say`;
- an ask with neither `message:` nor `answers`: an `until:` alone asks nobody;
- `answers` that is not a list of 1 to 8 maps `{ name, label, form }`, with a `name` and a
  `label` each; a name that is not 1 to 64 of `a-z 0-9 . _ -`; a name twice;
- `form:` on an answer other than `false`, or `form: false` where the ask has no form;
- an answer whose name is not one of the names `message:` says.

**What the wait refuses** when the step runs: the rest of Atom's AS1 and AS2 (what `say`, a
label and `about` may hold, the role names, the form's schema, a `default` its own field would
refuse, 16 KiB of form and 32 KiB of ask). In an Atom, `wait()` throws inside the flow; the
player's stand-in throws the same, with a message that says what is wrong:
`wait: ask.form.properties.pin says writeOnly: ...`.

**What a flow has to know** (Atom's contract, `the-asks.md`; agreed with Atom):
1. **Role names first.** `of: finance` works where an administrator mapped `finance` for this
   version; an unmapped role throws inside `wait()`.
2. **Check `asked === true`** before taking a person's word (above).
3. **No secret in an ask.** An ask is shown to whoever answers it, and the answer is kept with
   the run. A form never asks for a password, a token or a key. In a project that declares
   `secrets:`, an ask whose `say`, `form` (its defaults among it), `answers` or `about` holds a
   value read with `engine.secret` in this leg is refused before the host is asked to wait:
   `receive: step /main/approval of the flow main would show the value of the secret
   payment_key to a person (at ask.say).` (`declare-and-read-the-secrets-a-project-needs.md`).
4. **`until` is the only urgency.** An ask has no priority; the Atom shows the soonest
   `until` first.
5. **One answer ends one wait.** Two people who both have to approve are two `receive:` steps
   (or a loop of legs that keeps who approved).

## BPMN

A `receive:` step with `ask:` is a **User Task** (a person does it), named by `say` where it is
written as it is (else as a Receive Task is named: by its message, or by the step). It has no
message element. `until:` is the same timer boundary event as on a Receive Task.

## Play it

In a play list of `entry: host` (`reference/play.md`), the player's stand-in checks the ask as
Atom's `wait()` does, gives the wait back with it (`{ wait: { for, until, keep, ask } }`, `of`
as a list, `for` from the answers where the step says no `message:`), and a step answers it as
a person would:

```yaml
$play:
  entry: host
  steps:
    - call: main
      with: { amount: 120 }
      run: {}
    - includes: { wait: { for: [approve, reject], ask: { of: [finance], say: Approve this expense? } } }
    - continue: { answer: { name: escalate }, refused: run.not_waiting }
    - continue: { answer: { name: approve, data: { refund: -5 } }, refused: ask.invalid, issues: [{ path: category, code: required }, { path: refund, code: minimum }] }
    - continue: { answer: { name: approve, data: { category: travel, refund: 120 }, by: adaLovelace1 } }
    - returns: { approved: true, by: adaLovelace1, refund: 120 }
```

- `continue: { answer: { name, data, by } }` begins the next leg with the message `{ name,
  data, by, asked: true }`; `by` is `playAnswerer` where the list does not say who. In an Atom, `by` is the id of the person who answered: 12 letters and digits (`s1RJlUqvNmsU`), never a name and never what the client sent.
- A name the ask does not take is what an Atom answers `409 run.not_waiting` for: say
  `refused: run.not_waiting`.
- An answer to a wait that asks nobody is what an Atom answers `404 atom.not_found` for (AS7:
  there is nobody the run waits for): say `refused: atom.not_found`.
- Data the form refuses is what an Atom answers `422 ask.invalid` for: say `refused:
  ask.invalid`, and, to check them, the `issues` (`[{ path, code }]`, as AS8 names them:
  `required`, `type`, `unknown`, `minLength`, `maxLength`, `minimum`, `maximum`, `format`,
  `enum`, `unexpected`). No leg begins, and the run still waits.
- `continue: { message: ... }` stays the keyed message, with no `asked` and no `by`;
  `continue: {}` is the time that ran out.

`fnet-reference/fnet/host/06.yml` (`frun host-06`) is this example: an expense approved with
the form, a reject without it, data the form refuses, a name it does not take, a keyed message
that is not a person's word, a week that runs out, a leave request whose `cancelled` is a keyed
message alone, and an ask that asks for a secret (`writeOnly`), refused.

## Without an Atom: terminal, MCP, and A2A

A `receive:` step with `ask:` also runs where there is no Atom (fnetai/cli#221;
`fnet-reference/fnet/host/07.yml`, `frun host-07`): terminal and MCP since 1.52.0, A2A
`input-required` since 1.53.0. Hostless `receive: { ask }` runs on both the bun runtime (SDK
v2) and the rust runtime (`rmcp`, terminal, and A2A `input-required`); host-only `receive:`
(`message:` or `until:` without `ask:`) requires a host such as an Atom (bun runtime).

- **In the terminal (`fnet cli`, a built bin — since 1.52.0):** the program checks the ask
  (AS1/AS2), runs the secrets guard before showing anything, shows `say`, offers the answers
  first when there is more than one (so a `form: false` choice skips the form), fills `form`
  with `@fnet/prompt` (checking every field with AS8), and goes on at the next step in the same
  process. `by` is the machine's user name (not an Atom user id), and `asked` is `true`. Ctrl-C
  cancels the run; `until` is honored (an expired `until`, or one that passes while waiting,
  cancels the prompt and sets `as:` to `null`).
- **As MCP elicitation (`cli.mcp`, SDK v2 — since 1.52.0):** the tool asks its client with
  `elicitation/create` (both 2025-06-18 and 2026-07-28; `cli.mcp.sdk: 1` refuses with a message
  saying SDK v2 is needed). A single answer with a form is one elicitation with `ask.form`;
  multiple answers without a form is one elicitation choosing among them; multiple answers with
  a form is two steps (choose the answer first, then fill `ask.form` only if the chosen answer
  takes the form). `by` is `'mcp'`, `asked` is `true`, and `decline`/`cancel` fails as `prompt:`
  does (never guessed as a reject). `until` is honored: on 2025-06-18 a timer cancels an open
  elicitation at `until` and continues with `null`; on 2026-07-28 (stateless, no open request)
  `until` is checked before asking and when the client's reply arrives.
- **As A2A `input-required` (`cli.a2a` — since 1.53.0):** the skill uses the same elicitation
  adapter (`by: 'a2a'`, `asked: true`). The task pauses in `input-required` with `say` as text
  and the choice/form JSON Schema as an `application/schema+json` data part; invalid replies
  (AS8) stay in `input-required` with the problem described and re-ask. `CancelTask` cancels
  the task cleanly (`canceled`, never fabricated as a reject or `null`) and clears any pending
  `until` timer. `until` is honored (including deadlines more than 24.8 days ahead): an
  already-expired `until` completes immediately with `null` without entering `input-required`,
  a live timer on a waiting `input-required` task resumes the flow with `null` and persists
  the completed task in the store for `GetTask`, a reply arriving after `until` before the
  timer runs also resolves to `null`, and a reply sent after the timer has completed the task
  receives the SDK's terminal-task error (`-32004`). The secrets guard runs before the task
  enters `input-required`.
- **Still needing a host:** a keyed `message:` without `ask:`, an `until:` alone without
  `ask:`, and a `receive: { ask }` run with neither `engine.wait` nor a terminal/MCP/A2A
  answerer (such as a direct library call or an HTTP/webhook server) still throw clearly.
- **Interactive questions in server and non-interactive modes (`PROMPT_NOT_ASKED`):**
  On Bun, `http`, `webhook`, `websocket`, MCP over HTTP, and `a2a` keep asking `prompt:`,
  `prompt::`, and `pause:` when started in a terminal (`process.stdin.isTTY`); without a
  terminal they refuse immediately with `code: "PROMPT_NOT_ASKED"` without touching stdin
  (piped answers like `echo Ada | server` are no longer read). `pipeline`, `call`, and MCP
  over `stdio` always refuse immediately because stdin carries data or protocol frames.
  `default` CLI mode and direct `new Engine()` calls are unchanged. In MCP (SDK v2) and A2A,
  `prompt:` keeps asking the client via `engine.ask` first. An `except:` block catches
  `error.code === "PROMPT_NOT_ASKED"` for all three kinds (`prompt:`, `prompt::`, `pause:`).
  On Rust, `prompt::` and `pause:` refuse with `PROMPT_NOT_ASKED` in all 7 modes (`http`,
  `webhook`, `websocket`, `mcp`, `a2a`, `pipeline`, `call`) even in a terminal.
- **Play it locally:** `entry: program` accepts `answers:` on `run:` (injected in-process by
  the `play/` runner via `globalThis[Symbol.for('fnet.play.askAnswers')]`, so shipped programs
  keep no environment-variable or fd reader, while going through the same AS1/AS2/AS8 and prompt
  mapping code as interactive runs; required fields must be given explicitly and
  `null`/`"timeout"` is refused when the step has no `until:`), `entry: mcp` answers
  `elicitation/create` with `answers:` on `call:` (e.g.
  `answers: [{ answer: approve }, { category: travel, refund: 120 }]` or
  `answers: [{ answer: reject }]`), and `entry: a2a` speaks real A2A JSON-RPC (`send:` with
  `continue: true`, `cancel: true`, `pause:` + `get: true`) with zero test hooks in `dist/`.

`receive: { ask }` in an Atom: since 1.51.0 (fnetai/cli#218). Terminal and MCP: since 1.52.0 (fnetai/cli#221). A2A `input-required`: since 1.53.0 (fnetai/cli#221).
