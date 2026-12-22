---
tags:
  - flownet
  - atom
  - host
  - build
  - flows
  - node
  - deploy

summary: |
  features: host: true (bun runtime) makes a build write one more output, dist/host/esm/index.js:
  one ES module for bun with the project's code, its flows and every package inside it, which
  imports nothing but modules of Bun. Its default export is an Engine: an Atom makes
  new Engine({ request, signal }) for each run and calls flow(name).run(params). A node
  project's file holds its one function as the flow main. A step reads the request as
  e::engine.request. The atom deploy target names the file and the flows to run in the
  version's doc (entries.host). Since the Flownet CLI 1.39.0. Tried against fnetai/atom on
  2026-12-13: an administrator lets the version run and writes an address, and a request there
  runs the flow; one project gave a page and the flow its page asks, from one deploy; and a
  trigger ran a flow each minute, which read it as engine.trigger (1.40.0).

queries:
  # Questions
  - "How do I build a flow an Atom can run?"
  - "What is dist/host/esm/index.js?"
  - "What does features: host: true do?"
  - "How does a flow read the request it answers?"
  - "What is engine.request?"
  - "Can an Atom run a node?"
  - "Which flows of my project can an Atom run?"
  - "Why was the host file not built?"
  - "Does the host file need node_modules?"
  - "How do I try the file an Atom runs without an Atom?"
  - "How do I make my flow answer a request with a status like 404?"
  - "How do I serve a page and its API from one Flownet project on an Atom?"
  - "What does an Atom answer when my flow returns nothing, fails or takes too long?"
  - "Does the next fnet deploy change the flow an address runs?"
  - "How do I run a flow by a time in an Atom?"
  - "What is engine.trigger?"
  - "How does a flow know that a trigger fired it?"

  # Noun/keyword phrases
  - "features host true"
  - "dist/host/esm/index.js"
  - "entries.host"
  - "engine.request"
  - "new Engine({ request, signal })"
  - "entry: host"
  - "one file bundle for bun"
  - "run a flow at an address"

  # Imperative/task forms
  - "Build the one file an Atom runs"
  - "Run a flow at an address of an Atom"
  - "Read the query of the request in a flow"
  - "Publish a flow an Atom can run"

  # Symptoms
  - "Warning: host: the one file an Atom runs is built by the bun runtime"
  - "Warning: host: dist/host/esm/index.js would import"
  - "would need a file beside it"
  - "more than the 16 MiB an Atom takes"
  - "a flow of this project shows forms and 'main' does not say features: server: true"
  - "This list plays the one file an Atom runs, and the build has none"
---

# Build the one file an Atom runs

An Atom (`fnetai/atom`) keeps what Flownet builds and opens it at addresses: the page of a
flow as files (`open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`), and a flow
itself, run by the Atom when a request comes. To run a flow the Atom takes **one file** out
of the published archive and loads it. It installs nothing, so that file has to hold
everything. A build writes it, as `dist/host/esm/index.js`, when the project file says
`features: host: true` and the project is built by the bun runtime.

## The key

```yaml
# fnet.yml of a flow project, or fnode.yml of a node
features:
  host: true
  runtime:
    type: bun
```

The build then writes one more output beside the others:

```text
dist/host/esm/index.js
```

It is one ES module for bun, with the code of the project, every flow and every package
they use inside it, without a source map. It imports nothing but modules of Bun itself
(`node:fs`, `fs`, `bun`, ...), so it runs from any folder with no `node_modules` near it.
The build says what it wrote:

```text
Built host: dist/host/esm/index.js, 36822 bytes, importing nothing. Flows to run: main, quote, item.
```

A project that does not say the key builds what it built before, and its archive is the same.
The file is part of the package (`dist/*`), so it also goes where an `npm` target publishes.

## Its shape

The default export is `Engine`, for every kind of project:

```js
import Engine from "./dist/host/esm/index.js";

const engine = new Engine({
  request: { method: "GET", path: ["drinks", "latte"], query: { currency: "EUR" } },
  signal,                                  // an AbortSignal: no step starts once it is aborted
});
const value = await engine.flow("quote").run({ items: ["tea"] });

Engine.flows;                              // ["main", "quote", "item"]
```

An Atom makes a new engine for each run and runs one flow of it. The params are the JSON
object the caller sent (`{}` for a `GET`). A project that declares `secrets:` also has
`Engine.secrets` (their names), and its engine asks `context.secret` for them
(`declare-and-read-the-secrets-a-project-needs.md`).

| Project | The file holds |
| --- | --- |
| a flow project | the engine of the library (`run-a-flow-of-a-package-from-a-program.md`), with every flow of the build inside the one file |
| a node project | a small engine around the node's one function, as the flow `main`; the function is called `fn(params, { request, trigger, signal, run, wait })` |

A name that is no flow fails at `flow(name)`, before anything runs:
`No flow named "order" in cafe-counter. Its flows: main, quote, item.`

## Reading the request

The request a run answers is `{ method, path, query }`: `path` is a list of the parts of the
path after the address, `query` an object of texts. The engine keeps it, and a step reads it
in an expression as `engine.request`:

```yaml
quote:
  params:
    - items
  steps:
    - priced:
        call: price-order
        args:
          items: v::items
          currency: e::engine.request?.query?.currency || 'USD'
        result: priced
```

Run any other way (a program that imports the library, `fnet cli`, a tool of the MCP server)
there is no request and `engine.request` is `undefined`: write the read with `?.` and a
default, and the same flow serves every way in. A function of a node gets the request in its
second argument.

## Run by a time: a trigger

An Atom also runs a flow when a time is due, by a trigger (`contract/the-triggers.md` in
`fnetai/atom`). Such a run has no request. The
engine is given the trigger in its place, `{ id, name, due }`, `due` being the time that was
due, as text (`2026-12-13T03:00:00.000Z`), and a step reads it as `engine.trigger` (since
1.40.0):

```yaml
tidy:
  params:
    - older_than_days: 30
  steps:
    - done:
        return:
          by: "e::engine.trigger ? `the trigger ${engine.trigger.name}` : `a ${engine.request?.method} request`"
          due: e::engine.trigger?.due ?? null
          older_than_days: v::older_than_days
```

The params are the ones the trigger says. The trigger's `id` and its `due` name the firing,
together (two triggers can be due at the same time), so a flow that must not do its work
twice keeps both for what it has done, and compares. A function of a node gets the
trigger in its second argument, `{ request, trigger, signal, run, wait }`. A file built by 1.39.0 is
fired as well; its flows cannot read the trigger.

A trigger is an atom an administrator writes under the root `triggers` of the Atom, with the
token that names `flow.run`: what runs, as an address says it, its params, and every how
many seconds (`how-do-i-start-atom.md` in `fnetai/atom`, "Trying a trigger"):

```sh
curl -s -X POST -H "Authorization: Bearer $TR" -H 'content-type: application/json' \
  -d '{"parent_id":"<id of triggers>","doc":{"name":"nightly","type":"trigger","every":86400,"at":10800,
       "runs":{"of":"@acme/counter","flow":"tidy","params":{"older_than_days":14}}}}' \
  $O/api/v1/atoms                                    # each day at 03:00 UTC

curl -s -H "Authorization: Bearer $T" $O/api/v1/triggers/<id>/firing
# {"trigger":{"id":"…"},"off":false,"next":"…","last":{"due":"…","began":"…","took":6,"came":"returned"}}
```

What a firing returns is thrown away, so a flow run by a time does its work and keeps what
it has to say somewhere of its own; a firing whose leg waits becomes a run that waits (`came:
"waiting"`, with the run's id), and what that run comes to is asked of the run. What the Atom keeps of the last firing is how it came:
`returned`; `refused`, with the status and the name, for a `raise:` with one of the statuses
an address passes on; `failed` for any other failure.

A flow an Atom runs by a time needs no `schedule:` step, and should have none: the task of
a `schedule:` step lives in the process that runs the flow, which an Atom ends when nothing
was asked of it for a while; a trigger is kept by the Atom. Working example:
`fnet-reference/fnet/host/02.yml` (`frun host-02`).

## A run that waits

A run that has to wait (a payment, an approval) is made of legs that an Atom keeps: each leg
runs the flow anew, a step reads the run as `engine.thisRun` and waits by returning
`engine.wait({ for, until, keep, tell })`; a node gets `run` and `wait` in its second
argument (since 1.49.0, `wait-for-a-message-in-a-run-an-atom-keeps.md`). A wait may ask a
person (`ask`, an approval or a form; since 1.51.0, `ask-a-person-at-a-step-of-a-run.md`).

## When the Atom ends it

The Atom sends `SIGTERM` to the flow's process and gives it up to ten seconds, in which the flow
ends the programs its steps started: `what-happens-to-the-programs-a-flow-started-when-an-atom-ends-it.md`.

## Refusing a request

A flow that cannot do what was asked raises an error with a name and a status
(`tell-which-error-a-flow-failed-with.md`):

```yaml
- known:
    if::e::v.priced.unknown:
      raise:
        name: item.unknown
        code: NOT_ON_MENU
        status: 404
        message: e::`The counter does not sell ${v.priced.unknown}.`
```

The error reaches whoever ran the flow with its `name`, `code` and `status`. By the Atom's
contract a status of 400, 403, 404, 409, 410 or 422 is answered with that status and the
name; any other failure is answered as a failure of the flow, and nothing of it is told.

## Which flows

`Engine.flows` lists every flow of the build. Not every one is a flow to run at an address,
and the build says which are (`Flows to run:`). What follows from what the file is, the
library of the project, run by a process that many runs share:

- **A flow with a form step cannot run there.** It has no page. It is inside the file, as it
  is inside the library, and fails when it reaches the form
  (`engine.setActiveForm is not a function`). So does a flow that calls such a flow.
- **A flow with a `schedule:` step is not one to run there.** Its task goes on after the run,
  in the process the next runs use, and each run would add one more.
- **`main` has to run without a page.** The engine of the library is the engine of `main`.
  In a project with form steps, give `main` the line `features: server: true` and keep the
  forms in `app`. Without it the engine asks for a page before any flow runs, nothing of the
  file could run in an Atom, and the build does not write the file:

```text
Warning: host: a flow of this project shows forms and 'main' does not say features: server: true, so the engine of the project asks for a page and no flow of it runs in an Atom. The one file an Atom runs is not built; give main that line (the forms stay with the app flow).
```

## When the file is not built

The build checks the file it wrote. One that an Atom could not run is removed, the build says
why in a warning that begins with `Warning: host:`, and everything else is built as before
(the build does not fail). Each warning, why it comes, and what to do:

### `dist/host/esm/index.js would import "<name>", which is no module of Bun`

An import the build could not take inside the file, such as an address
(`import("https://...")`), or a name Bun does not have (`node:ws`). Import a package, or a
file of the project.

### `dist/host/esm/index.js would need <file> beside it`

The code imports something the build writes as a file of its own: a picture, a native add-on
(`.node`). An Atom loads the one file and nothing beside it. Keep such files out of what the
flows import.

### `dist/host/esm/index.js would hold the path of this build (<folder>)`

Code of the project or of a package reads `__dirname` or `__filename`. Taken inside one file,
such code gets the folder it had on the machine that built it: it would look for its files
there, on a machine where they are not, and the path of that folder would be published with
the archive. Read such a file when the project is built (import it, as JSON or as text), or
keep the package that does so out of the flows an Atom runs. A package that reads its own
files by a path cannot be in the one file.

### `dist/host/esm/index.js would require "<name>" when it runs`

A `require()` of something that is not inside the file. Install the package, so that the
build takes it in.

### `dist/host/esm/index.js would be <n> bytes, more than the 16 MiB an Atom takes`

The file is too long: fewer or smaller packages.

### `a flow of this project shows forms and 'main' does not say features: server: true`

Above, under "Which flows": give `main` the line `features: server: true`.

### What the check sees

A module of Bun is one Bun says is built in and has, written with or without `node:` (`fs`,
`node:fs`, `bun`, `bun:sqlite`). The check reads the imports and the requires the file writes
out. A name that is made when the code runs (`import(name)`) cannot be seen by it; an Atom
looks for such a name nowhere but in Bun.

## Publishing it

The `atom` target (`publish-a-project-into-an-atom.md`) needs nothing more: the file is in
the archive (`package/dist/host/esm/index.js`), and the version says of itself where it is
and which flows of it can be run:

```json
"entries": {
  "library": { "esm": "dist/default/esm/index.js" },
  "cli": "dist/cli/esm/index.js",
  "app": "dist/app/esm/index.html",
  "host": { "file": "dist/host/esm/index.js", "flows": ["main", "greet"] }
}
```

`flows` names the flows to run, those the build said; for a node it is `["main"]`.

Publishing does not make anything run. In an Atom an administrator says of a version that it
may run, with its file and its flows, and writes the address that runs one of them
(`contract/the-flows-atom-runs.md` in `fnetai/atom`). A deploy does neither: the token that
could is worth the whole installation.

## Running it in an Atom

**The short way, since 1.41.0:** the deploy target says it. `runs: true` under `params` lets
the published version run, and `address:` writes where a request reaches a flow; one
`fnet deploy` then publishes, lets run and opens
(`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`):

```yaml
    params:
      name: "@acme/counter"
      runs: [quote, item]
      address: { at: counter.localhost/quote, flow: quote, methods: [POST, GET] }
```

What the target asks of the Atom are the requests below, which can also be made by hand.

With an Atom's address in `O`, and in `TR` a token of an administrator that names `flow.run`
(the Atom to try things against writes one, `token-that-runs`; `how-do-i-start-atom.md` in
`fnetai/atom`, "Trying a flow"):

```sh
J='content-type: application/json'

# 1. the version may run: its file, and the flows of it (the names the build said)
curl -s -X PUT -H "Authorization: Bearer $TR" -H "$J" \
  -d '{"runs":true,"file":"package/dist/host/esm/index.js","flows":["quote","item"]}' \
  $O/api/v1/registry/@acme/counter/1.0.1/runs

# 2. an address that runs one flow, under a host (GET too, when the address says so)
curl -s -X POST -H "Authorization: Bearer $TR" -H "$J" \
  -d '{"parent_id":"<id of the host>","doc":{"name":"quote","type":"gateway.address",
       "serves":{"flow":{"of":"@acme/counter","version":"^1.0.0","flow":"quote","methods":["POST","GET"]}}}}' \
  $O/api/v1/atoms

# 3. asked as a visitor asks, without a token
curl -s -X POST -H "$J" -d '{"items":["tea","cookie"]}' 'http://counter.localhost:4280/quote?currency=EUR'
# {"items":["tea","cookie"],"currency":"EUR","total":4.05}
```

`file` is the file of `entries.host` with `package/` before it, as the archive has it. Naming
another output of the archive there is refused (`flow.unfit`): the library and the program
import what is not inside them.

What a flow does, and what the Atom answered (seen with the flows of the next section):

| The flow | The answer |
| --- | --- |
| returns a value | `200`, the value as JSON |
| returns nothing | `204`, no body |
| `raise:` with `name: item.unknown` and `status: 404` (or 400, 403, 409, 410, 422) | that status, `{"error":"flow.refused","name":"item.unknown"}` |
| the same with a name that is not small letters, digits, `.`, `_`, `-` (`ItemGone`) | that status, `{"error":"flow.refused"}`: the name is left out |
| `raise:` with another status (418), or a plain `raise:` or any other failure | `502`, `{"error":"flow.failed"}`: nothing of it is told |
| takes longer than a run may (thirty seconds unless the Atom says otherwise) | `504`, `{"error":"flow.timeout"}` |
| a flow with a form step, let run all the same | `502 flow.failed`; the flows beside it go on answering |

And of the request: a method the address does not say is `405`; a body that is no JSON object
is `400 input.invalid`; a request a browser sends from a page of another host is `403
request.forged`; a flow the version was not let run with is `404 address.unknown`.

**The next deploy does not run by itself.** `fnet deploy` publishes the next version, and the
address goes on running the one before, until an administrator says `runs` of the new one.
(The page of a build is different: a host that names a range serves the newest files at
once.) So new code runs only after an administrator's act, each time. A target that says
`runs` makes each deploy that act: it is why such a target needs a token of an administrator
that names `flow.run`.

## A page and its flow, from one project

A project can hold the page and what the page asks: the `app` flow with the forms, and a flow
for each request the page makes. `main` says `features: server: true`.

```yaml
main:
  features:
    server: true
  steps:
    - done:
        return: { ok: true }

greet:                      # run by the Atom at /api/greet
  params:
    - name
  steps:
    - build:
        return: "e::({ text: `Hello, ${v.name}!` })"

app:                        # the page, served by the Atom as files
  steps:
    - ask:
        form: ask-name
        props:
          title: What is your name?
          m::submit:
            steps:
              - call-api:
                  call: npm:@fnet/fetch
                  args: { url: /api/greet, method: POST, body: { name: "e::args[0]" } }
                  assign:
                    - reply: e::await result.json()
                  next: show
    - show:
        form: npm:@fnet/form-dialog
        props:
          title: v::reply.text
```

One `fnet deploy` publishes both. In the Atom: a host that serves the files of the entry
(`folder: package/dist/app/esm`), below it an address `api` and below that `greet`, which
runs the flow `greet`. The page and its flow are then one origin, which is what an Atom asks
of a browser's request to a flow. Tried: the page opened in a browser, a name was typed, the
page's `POST /api/greet` was answered by the flow, and the next screen showed the answer.

What such a page cannot send yet is a file's bytes (a `PUT` of a photo): a run takes a JSON
object.

## Trying it without an Atom

A play list with `entry: host` plays the file as an Atom runs it (`reference/play.md`): a new
engine for each `call:`, with `request:` as the request it answers, or `trigger:` as the
trigger that fired it.

```yaml
$play:
  entry: host
  steps:
    - flows: [main, quote, item]
    - call: quote
      with: { items: [tea, cookie] }
      request: { method: GET, path: [quote], query: { currency: EUR } }
    - returns: { items: [tea, cookie], currency: EUR, total: 4.05 }
    - call: quote
      with: { items: [soup] }
    - fails: The counter does not sell soup.
    - error: { name: item.unknown, code: NOT_ON_MENU, status: 404 }
```

Working example: `fnet-reference/fnet/host/01.yml` (`frun host-01`).

## What to know before relying on it

- **Atom has no release yet.** Running flows is on its `main` (`fnetai/atom`,
  `the-flows-atom-runs.md`, F1 to F14); what is said here of an Atom was seen against it on
  one machine, below.
- **One process, many runs.** An Atom loads the file once and makes an engine for each run,
  so what a module of the project keeps in a variable is shared by the runs. Keep nothing
  there that belongs to one request.
- **What a step prints is thrown away.** A project built with `print_steps: true` still
  prints each step to standard output; an Atom does not keep it.
- **Params and answers are JSON.** A run takes a JSON object and what the flow returns is
  written as JSON; a flow that returns nothing answers without a body.

## What was tried

With the Flownet CLI 1.39.0 as it was built before its release, bun 1.4.5, macOS, 2026-12-13:

| Project | The file | Seen |
| --- | --- | --- |
| `fnet-reference` `host/01` (three flows, a function of the project, `dot-prop`) | 36,822 bytes, importing nothing | played with `entry: host`; copied alone into an empty folder and run from there: the flows, the request, the refusal with its name, code and status |
| a flow project with `main` (server), `greet` and `app` (a form) | 86,533 bytes, importing nothing | `greet` and `main` ran from the file alone, `app` failed at its form; published into an Atom (`fnetai/atom` `8b597a0`), and the version read back with `entries.host` naming `main` and `greet` |
| a node (`checksum`) | 3,468 bytes, importing `crypto`, `fs`, `path` | `flow("main").run(params)` gave what the function returns; the context reached a function as its second argument |
| a project that imports an address, one that imports a picture, one over 16 MiB, one that reads `__dirname`, one built by the node runtime, one whose `main` shows a form | not built | each of those warnings, the other outputs written, exit code 0 |
| a project with `main` (server), `app` (a form) and a flow that calls `app`; one whose `main` sets a schedule | built | `Flows to run: main` and `Flows to run: none` |
| a CommonJS node whose function is `exports.default` | 2,332 bytes | the function ran and got the request |

Atom's own look at a file (`fit.ts` of `fnetai/atom` at `c298795`, rule F3) was asked about five of
these files and found each fit; asked about the library and the command line program of the
same build, it named the import that is not Bun's.

Against an Atom (`fnetai/atom` `53d015b`, started with `bun try/local.ts`, the same day,
with the released CLI 1.39.0): four projects were published, let run and given addresses: a
flow project of eight flows (65,296 bytes), one with a form flow, the node, and the project
with a page and its flow (230,637 bytes). Every answer of the table above was seen. The
first request of a file took 13 ms, the next ones about 1 ms. A flow asked to sleep 40
seconds was answered `504` after 30.0 seconds, and the requests after it were answered. A
next version was published and ran only after `runs` was said of it.

Triggers (`fnetai/atom` `8bd0b36`, CLI 1.40.0, the same day): a project whose flow keeps
a line of what ran it was published, let run, and given five triggers of `every: 60`. At
each whole minute the flow saw `engine.trigger` with the trigger's `id` and `name` and the
`due` of that minute, no request, a signal, and the params the trigger says (its own default
where the trigger says none). Two triggers of the same flow were due at the same second and
gave it the same `due` and different ids. The Atom said of the firings: `returned` (6 and 7
ms), `refused` with `status: 409` and `name: "not.yet"` for a flow that raises so, `failed`
for a plain `raise:`; a trigger with `off: true` never fired; nothing ran when a trigger was
written. Asked at an address, the same flow saw the request and no trigger.

Not tried: `at` and an `every` other than 60; a node under a trigger; a flow with a
`schedule:` step inside an Atom; many runs at once; an Atom behind
TLS; a `require()` left outside the file (the build takes
every package in, so none was made; the check for it was tried on text); a node with
`features: project: format: cjs`; `css: true` together with the key; a form mounted in
another (`m::`) inside the file.

Related: `run-a-flow-of-a-package-from-a-program.md`, `publish-a-project-into-an-atom.md`,
`open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`, `reference/play.md`.
