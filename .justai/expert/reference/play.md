---
tags:
  - flownet
  - play
  - test
  - forms
  - flow
  - layers
  - reference

summary: |
  The reference for `fnet play`: checking a flow with forms by playing it. A play list says
  what a person does (type, click, choose a file, go back) and what must be on the screen
  then; `fnet play` builds the project and goes through its lists in a DOM, without a browser.
  The lists are part of the flows file (`$play`); the player is a layer the build writes into
  the workspace, so a project has no script, folder or dependency of its own for it. This
  document covers the command, where the lists are written, every step of a list, playing the
  page, the library or the MCP server, a project whose page needs its server, what a play cannot see, and
  what it was before it was part of the CLI.

queries:
  # Questions
  - "How do I test a flow with forms?"
  - "How do I check a flow without a browser?"
  - "What is fnet play?"
  - "What is $play in a flows file?"
  - "How do I write a play list for a flow?"
  - "Which steps can a play list have?"
  - "How do I test what a flow returns after its forms are answered?"
  - "How do I test a flow whose page asks its own server?"
  - "How do I play only one list of a flows file?"
  - "Do I need jsdom in my project to test a flow?"
  - "Why is the player of a flow not a file of my project?"
  - "Can a play list press the back button of the browser?"
  - "Can a play list give a file to a file input?"
  - "How do I test the MCP server of a flow?"
  - "Can fnet play call the tools of an MCP server?"
  - "How do I set environment variables in a play list?"
  - "How do I isolate a play list with a temporary directory?"

  # Noun/keyword phrases
  - "fnet play"
  - "$play"
  - "play list"
  - "screen type click choose field progress there gone transition browser kept returns"
  - "entry: library"
  - "format: cjs in a play list"
  - "entry: mcp"
  - "entry: a2a"
  - "entry: program"
  - "run prints lines complains exit post status send"
  - "tools call returns structured fails"
  - "includes partial match returns ignore time"
  - "server port args <tmp>"
  - "env: <tmp> in $play"
  - "fnet play --no-build"
  - "end to end test of a form flow"

  # Imperative/task forms
  - "Play a flow and check its screens"
  - "Write the steps a person takes through a flow"
  - "Check what a server kept after a flow was played"
  - "Run the play lists of a project"

  # Symptoms
  - "The flows file has no play list"
  - "No play list named"
  - "DIFFERS screen:"
  - "the screen shows:"
  - "This list plays the page of the project, and the project has none"
---

# `fnet play`

## What it is for

A flow with form steps cannot be checked by running it in a terminal: its forms need a page.
Opening a browser and clicking through it by hand works once. `fnet play` does it every
time: it builds the project, gives the built flow a DOM (jsdom) in a process of its own, and
does what a **play list** says: look at the screen, type, click, go back. It says for each
step whether the screen was as written.

```bash
fnet play            # every list of the flows file
fnet play late       # the list named late
fnet play --no-build # what was built last
```

It ends with 0 when every step was as written, with 1 when one differs (or the build
fails), and with 2 when a list could not be played at all: no list has that name, or the
project has no page or no program for it.

With `--ftag`, one tag follows each `--ftag`, so what comes after it is the name of a list:
`fnet play --ftag dev short` plays the list `short` of the build with the tag `dev`.

On the Rust runtime, `fnet play` is refused immediately before Cargo runs. A plain `fnet build`
on a dual-runtime flows file containing `$play:` prints one note and continues; only an
explicit `features.play: true` refuses the Rust build (turn it off for Rust with
`t::rust::s::features.play: false`).

## Where a list is written

In the flows file, beside the flows it plays, under `$play`:

```yaml
$play:
  entry: library
  steps:
    - screen: "What is your name? | OK | press Enter ↵"
    - type: Ada
      into: .asya-field
    - click: OK
    - screen: "Hello, Ada | Done"
    - click: Done
    - returns:
        name: Ada

main:
  steps:
    - name:
        form: npm:@fnet/form-text
        props:
          title: What is your name?
        result: name
    - hello:
        form: npm:@fnet/form-dialog
        props:
          title: e::`Hello, ${v::name}`
          controls:
            - title: Done
        return:
          name: v::name
```

Several lists have a name each:

```yaml
$play:
  short:
    steps: [...]
  late:
    steps: [...]
```

`fnet play` plays them in the order they are written, each in a process of its own, and
says at the end how many differ. `$play` is not a flow: it is one of the keys of a flows
file that describe it, as `$meta` is, and nothing under it is read as a step of a flow.

Either one list (`steps:` under `$play`) or named ones, not both: with `steps:` there, the
other keys are not lists. `features: play: false` in the project file leaves the player out
of a build.

## Why a project has nothing else for it

The list is the project's: it says what this flow must do, which only the project knows.
The player is not. It is the same for every flow, so it is a **layer**: the build writes it
into the workspace (`play/index.js`, with the lists beside it), adds the DOM it needs to
the dependencies of the workspace, and adds a `play` script. A project has no player file,
no folder for it and no dependency on jsdom; a flows file without `$play` gets none of it
either.

## The steps of a list

| Step | Does |
| --- | --- |
| `screen: "A \| B \| C"` | waits until the texts on the screen, in order and joined with ` \| `, are these. Every text counts: the title, the words, what options say, the hint beside a button |
| `type: Ada` with `into: <selector>` | types into the input (or the field with lines) found by a CSS selector |
| `click: OK` | clicks a button, an option, a box to tick or a link by its words (its `aria-label` when it has one: `click: Back`, `click: "3 of 5"`), or by a CSS selector |
| `choose: { name, type, text }` with `into: <selector>` | gives a file, or a list of files, to a file input, as the dialog of a browser would |
| `field: Ada` with `of: <selector>` | waits until the input holds this |
| `progress: 50` | how far the screen says it is, in percent (`aria-valuenow` of its progressbar); `none` for no line |
| `there: <selector>` | something is on the screen |
| `gone: <selector>` | something is not |
| `transition: push` | how the last screen came: the name of its transition, with ` back` when the person went back (`push back`), or `none` |
| `browser: back` | the back of the browser (or `forward`), as a person presses it |
| `kept: [C-0001/report.json]` | what the server of the project wrote into the folder it was given (see below): the files, by their path in it |
| `returns: { name: Ada }` | with `entry: library`: what the flow returned (with `entry: mcp`: what the last call gave) |
| `includes: { name: Ada }` | part of it, wherever `returns:` is a step: an object holds the keys it names (others, such as a time or an id, may be there too), a list holds as many items as it names, each holding its own, any other value is equal: a text is the same text, not a part of it (since 1.46.0, `mcp/18.yml`). A step says `returns:` or `includes:`, not both |
| `call: quote` with `with: { items: [tea] }` | with `entry: library`: runs a flow of the file by its name, as a program that imports the package does (`engine.flow("quote").run(...)`); `returns:` then says what it gave |
| `fails: The counter does not sell soup.` | with `entry: library`: the message the flow failed with (the flow of the last `call:`, or `main` when the list has none) |
| `error: { name: drink.unknown, code: NOT_ON_MENU }` | with `entry: library`: what that error says of itself besides its message: its `name` (when not the plain `Error`), `code` and `status`, all of them; `error: null` when it says nothing (since 1.38.0, `try/11.yml`) |
| `flows: [main, quote]` | with `entry: host`: the names `Engine.flows` of the file gives, in order |
| `request: { method: GET, path: [quote], query: { currency: EUR } }` on a `call:` step | with `entry: host`: the request the run answers, which a step reads as `engine.request`; the same `call:`, `with:`, `returns:`, `fails:` and `error:` as with `entry: library`, each call with an engine of its own |
| `run: { leg: 2, kept: {...}, message: { name: paid } }` on a `call:` step | with `entry: host`: a leg of a run that waits; the engine is given the run (`engine.thisRun`, leg 1 unless said) and a stand-in `wait` that refuses what an Atom's refuses and gives back `{ wait: { for, until, keep, tell, ask } }` for `returns:` (since 1.49.0, `host/03.yml`, `wait-for-a-message-in-a-run-an-atom-keeps.md`) |
| `continue: { message: { name: paid, data: { amount: 2.5 } } }` | with `entry: host`: the next leg of the last run, as an Atom begins it when the message or the time comes: the same flow, params and request, the leg one more, the last wait's `keep` as `kept`, and this message (`continue: {}`: the wait's `until` ended it). Differs where the last leg did not wait, where its wait is not for that message (an Atom answers `409 run.not_waiting`), or where it has no `until` and no message is said. The stand-in `wait` answers `tell` on a first leg only: on a later leg it is dropped from the wait it gives back, and a `note` line says so. With `refused: run.not_waiting` beside the message it holds where the wait is not for that message, and no leg begins (since 1.49.0, `host/04.yml`, `receive-a-message-at-a-step-of-a-run.md`) |
| `continue: { answer: { name: approve, data: { refund: 120 }, by: adaLovelace1 } }` | with `entry: host`: a person answers the last wait's ask, as in an Atom's shell: the next leg begins with the message `{ name, data, by, asked: true }` (`by`: `playAnswerer` where it is not said). The stand-in `wait` checks an ask as Atom's `wait()` does (AS1, AS2) and gives it back in the wait (`{ wait: { for, until, keep, ask } }`, `for` from the answers where none is said). Differs where the ask does not take that name (an Atom answers `409 run.not_waiting`), where the wait asks nobody (`404 atom.not_found`), or where the form refuses the data (`422 ask.invalid`). With `refused: run.not_waiting`, `refused: atom.not_found`, or `refused: ask.invalid` and optionally `issues: [{ path: refund, code: minimum }]`, it holds where an Atom refuses so, and no leg begins. `continue: { message }` stays the keyed message, without `asked` and `by` (since 1.51.0, `host/06.yml`, `ask-a-person-at-a-step-of-a-run.md`) |
| `trigger: { id: t1, name: nightly, due: "2026-12-13T03:00:00.000Z" }` on a `call:` step | with `entry: host`: the trigger that fired the run, which a step reads as `engine.trigger`; the engine is then given no request. A step that says both is refused (since 1.40.0, `host/02.yml`) |

A step waits up to five seconds for what it expects, so a list needs no pauses. A step that
differs says what was there instead:

```text
DIFFERS screen: Hello, Ada | Done
        the screen shows: Hello, Grace | Done
```

## The page, or the library

| `entry:` | Plays | For |
| --- | --- | --- |
| `app` (when nothing is said) | the page of the project, as its `index.html` starts it | a project with an `app` flow, or whose `main` is its page |
| `library` | the flow as a library: its `main`, run with an element to draw in; with `call:` steps, the flows the list names, each run by its name (the list then does not start `main` by itself) | seeing what a flow **returns** (`returns:`) or fails with (`fails:`) |
| `library` with `format: cjs` | the same, from the CommonJS library of the build (`dist/default/cjs/index.cjs`), taken with `require()` as a CommonJS program takes the package (since 1.38.0). Without it, or with `format: esm`, the ES module library. A build without that file cannot be played so, and the player says that the project file must say `features: project: format: cjs` | a project with `format: cjs` (`build-a-project-as-commonjs.md`, `call/09.yml`) |
| `host` | the one file an Atom runs (`dist/host/esm/index.js`, built with `features: host: true`), as an Atom runs it: a new `Engine` for each `call:`, given the `request:` of that step (`{ method, path, query }`; `POST`, no path and no query when nothing is said), then `flow(name).run(with)`. `flows:` is what `Engine.flows` gives; `returns:`, `fails:` and `error:` are as with `library`. A list without a `call:` runs `main`. No page: a step of the screen is not a step of this entry. A build without the file is not played, and the player says what the project file must say (since 1.39.0) | the flows of a project as an Atom would run them at an address (`build-the-one-file-an-atom-runs.md`, `host/01.yml`) |
| `mcp` | the MCP server of the project: its command line program, started with `--cli-mode mcp` | the tools of a project as a client sees and calls them (below) |
| `a2a` | the A2A agent of the project: its command line program, started with `--cli-mode a2a` | the skills of a project as another agent sees and asks them (below) |
| `program` | the command line program of the project: run with arguments and input, or started as its `http`, `webhook` or `websocket` server | what the program prints and ends with, and what its servers answer (below) |

### Secrets for the run

In a project that declares `secrets:` (`declare-and-read-the-secrets-a-project-needs.md`), a
list gives the run stand-in secrets beside `entry:`, by declared name (since 1.50.0, `host/05.yml`):

| Key of the list | Does |
| --- | --- |
| `secrets: { payment_key: sk-test-4242 }` with `entry: host` | the engine is given `context.secret`, as an Atom gives it: it answers these names and nothing for another, so the run reads no environment and no `.fnet`. Every list of `entry: host` of such a project is given it, with no names when the list says none |
| `secrets: { payment_key: sk-test-4242 }` with any other entry | each is set as the environment variable of its name (`PAYMENT_KEY`) in the process of the list and the programs it starts; a name the list does not give is read as a run reads it (the environment, then `.fnet/secrets.fnet`) |

The build refuses a name the project does not declare, a value that is not text, and
`secrets:` on a list of a project that declares none. What the player prints has the
stand-ins, and each value read in its process, as `[secret <name>]`. The stand-ins are written
into `play/lists.json` of the build: never give a list a real secret. (`secret:` of a list of
`entry: program` with `mode: webhook` is the secret of the webhook, another thing.)

### Environment for the run (`env:`)

Every entry that starts a program (`mcp`, `a2a`, `program`, and `app` with `server:`) accepts
an `env:` map on the play list:

```yaml
$play:
  entry: mcp
  env:
    AGENT_BOARD_DIR: "<tmp>"
    LOG_LEVEL: info
    RETRIES: 3
    DEBUG: false
    HOST_OVERRIDE: null
  steps:
    - ...
```

- **Precedence:** The list **always wins** over the caller's environment, including `<tmp>`.
  An exported `AGENT_BOARD_DIR` pointing at a live directory can never leak into `fnet play`.
- **`<tmp>`:** Uses the same helper as `server.args` and gives each **round** its own fresh,
  empty folder. For `entry: mcp` with SDK v2 (which plays both 2025 and 2026-07-28 rounds),
  each round starts with a clean empty folder; restarting a server within one round keeps that
  round's folder. Two variables set to `<tmp>` receive two distinct folders.
- **Cleanup:** Created `<tmp>` folders are deleted **after** the started programs have ended
  (important on Windows, where running processes hold open files), on success, failure,
  `SIGINT`, and `SIGTERM`.
- **Values:** Strings, numbers, and booleans become text (`String(value)`). `null` unsets an
  inherited variable. A list or a map stops the play with exit code `2`, naming the variable
  key only (never its value). An invalid variable name (empty or containing `=`) stops with exit
  code `2`, naming the key. No value of `env:` is ever printed in any player message.
- **No secrets:** `env:` is written into `play/lists.json` of the build, so never put a real
  secret there (use `secrets:` for stand-in values instead).
- **Entries:** `env:` on a list that starts no program (`entry: library`, `entry: app` without
  `server:`, or `entry: host`) stops before the first step with exit code `2`, naming the entry.
- **Interaction with `secrets:`:** `secrets:` stand-ins take precedence over `env:`. If a
  variable name appears in both `env:` and `secrets:` (case-insensitively), the player prints
  a warning at the start of the play naming the variable only.

## An MCP server

With `entry: mcp` the player is an MCP client. It starts the command line program of the
project with `--cli-mode mcp`, talks to it over its standard input and output, and stops it
when the list is over. There is no page and no DOM.

```yaml
$play:
  entry: mcp
  steps:
    - tools: [receipt, split]
    - output: { type: object, properties: { each: { type: number } }, required: [each] }
      of: split
    - call: split
      with: { total: 13, guests: 2 }
    - structured: { each: 6.5 }
```

| Step | Does |
| --- | --- |
| `tools: [a, b]` | the names of the tools the server lists, in order |
| `description: ...` with `of: <tool>` | what the tool says it does |
| `title: ...` with `of: <tool>` | its title |
| `input: <schema>` with `of: <tool>` | its input schema |
| `output: <schema>` with `of: <tool>` | its output schema |
| `annotations: { ... }` with `of: <tool>` | its annotations |
| `call: <tool>` with `with: { ... }` | calls the tool with these arguments; differs when the server refuses the call |
| `answers: [...]` on a `call` step | answers the questions the tool asks during the call, in order: an object is the answer (`{ size: large }`), `decline` and `cancel` are what a person who declines or closes the question does; a question with no answer left is cancelled |
| `asked: [...]` | the messages of the questions the tool asked during the last call, in order |
| `cancel_after: 300` on a `call` step | cancels the call after so many milliseconds, as a client does; differs when the call ended before |
| `reported: [...]` | the steps the tool reported as progress during the last call, in order (with a 2025 client also the ones after a cancel) |
| `pause: 2000` | waits so many milliseconds: time for the server, to see that no step starts after a cancel |
| `returns: <value>` | what the last call gave: its text, read as JSON |
| `includes: <value>` | part of what the last call gave: the keys an object names, the items of a list one by one; for a value with a time or a random id in it (since 1.46.0, `mcp/18.yml`) |
| `structured: <value>` | what the last call gave as structured content |
| `fails: "Error: ..."` | the last call ended with an error, and its text is this |
| `error: { name: ..., code: ..., status: ... }` | what the failure of the last call says of itself (`ai.flownet/error` in the `_meta` of the result), all of it; `error: null` when it says nothing (`mcp/16.yml`) |
| `refuses: { origin: ... }` or `{ host: ... }` | with `transport: http`: the endpoint refuses (403) a request from this page or host |
| `resources: [...]` | the URIs `resources/list` gives, in order |
| `templates: [...]` | the URI templates `resources/templates/list` gives, in order (quote one with braces: `["cafe://orders/{id}"]`) |
| `read: <uri>` | reads the resource; `answers:` on it answers its questions, and `asked:` after it says what it asked |
| `returns: <value>` after a `read` | the content of the resource: its text, read as JSON |
| `includes: <value>` after a `read` | part of the content of the resource, as above |
| `mimeType: <type>` | the mimeType of the content of the resource read last |
| `missing: true` | no resource has the URI read last (`Resource not found`) |
| `prompts: [...]` | the names `prompts/list` gives, in order |
| `arguments: [...]` with `of: <prompt>` | the arguments of the prompt: `{ name, required, description }` (description when it has one) |
| `get: <prompt>` with `with: { ... }` | gets the prompt with these arguments; `answers:` on it answers its questions, and `asked:` after it says what it asked |
| `messages: [...]` | the messages of the prompt got last: `{ role, text }` for a text, `{ role, content }` for other content |
| `complete: { prompt, argument, value }` or `{ resource, argument, value }` | asks for completions of an argument of a prompt or a variable of a resource template (`arguments:` in it: the others given) |
| `values: [...]` | the values of the completion asked last |
| `subscribe: <uri>` | subscribes to a resource (2025: `resources/subscribe`; 2026-07-28: a listen stream) |
| `updated: [...]` | the resources the server said changed since the last call or subscription, each once, in any order (waits up to 3 s, or `within:` ms) |
| `listChanged: true` | the server said the list of resources changed since the last call |
| `write: { file, text }` | writes a file (relative paths always count from the project root, whether the file exists yet or not), for a resource that watches it |

A list of a server built with the SDK v2 is played twice, each time with a server of its own:
as a 2025 client (`initialize`) and as a 2026-07-28 client (the SDK's own, pinned to the
revision, so a server that does not offer it differs instead of falling back). `protocol:
2026-07-28` (or a 2025 revision) on the list plays one. `transport: http` with `port:`
(8791 when not given) starts the program with `--mcp-transport http` on `127.0.0.1` and talks
to its endpoint, in both revisions. Both servers get the environment of `fnet play`, overridden
by the list's `env:` map when present (so putting `AGENT_BOARD_DIR: "<tmp>"` in the list keeps
`fnet play` isolated even if the caller has `AGENT_BOARD_DIR` exported; since 1.46.0 the
2026-07-28 server also receives the full environment rather than only the SDK's default
variables).

A call may take ten seconds; `timeout:` on the list, or on a `call` step, gives it more
(in seconds). At the end the list checks that the server wrote only MCP messages on its
standard output (`standard output: MCP messages only`): a line of anything else is what a
client cannot read. A step that differs says what the server gave instead (`the server
lists: ["quote"]`, `the call gave: ...`, `the call failed: ...`, `the server ended (exit code
3)`). `reference/mcp.md` covers the tools of a project.

## An A2A agent

With `entry: a2a` the player is another agent. It starts the command line program of the
project with `--cli-mode a2a` on `127.0.0.1` and `port:` (8791 when not given), reads the agent
card, and sends JSON-RPC messages to it (A2A 1.0).

| Step | Does |
| --- | --- |
| `card: { ... }` | the agent card has these keys with these values (it may have more; a list has as many items, each fitting) |
| `skills: [a, b]` | the ids of its skills, in order |
| `skill: { id, ... }` | what the card says of the skill of that id |
| `send: "text"` or `send: { text, data, skill, files, background, stream }` | sends a message: a text part, a data part, `skill` in its metadata, file parts (`{ name, mediaType, url }` or `{ name, mediaType, text }`), `background: true` for an answer at once while the task runs on, `stream: true` to take its events as they come (`SendStreamingMessage`; the last task is the task as the stream ends); with `continue: true`, to the last task (the answer to its question); with `refused: true` or `refused: "..."`, the agent refuses it (and says this), and the last task stays the last task |
| `reported: [/brew/grind, ...]` | the steps the last `stream: true` send showed (the `working` statuses with a step), in order |
| `cancel: true` | cancels the last task |
| `pause: 400` | waits so many milliseconds |
| `get: true` | the last task as the agent has it now (`GetTask`): the steps after it read it |
| `state: completed` | the state of the last task: `submitted`, `working`, `input-required`, `completed`, `failed`, `canceled`, `rejected` |
| `says: "..."` | the text of the message of the agent in the status of the last task (its question, when it is `input-required`) |
| `error: { name: ..., code: ..., status: ... }` | what the failure of the last task says of itself (`metadata.error` of the message of its status), all of it; `error: null` when it says nothing (`a2a/07.yml`) |
| `history: ["A latte", "Which size?"]` | the texts of the messages in the history of the last task, in order |
| `schema: { ... }` | the schema of the answer the agent asks for (the `application/schema+json` data part of its message), as `card:` fits |
| `answers: [{ size: large }, ...]` | the answers the last task was given, in order (its metadata) |
| `artifact: <value>` | the artifact of the last task: the data of its part, or its text |
| `refuses: { origin }` or `{ host }` | the agent refuses (403) a request from this page or host |

## The command line program

With `entry: program` the player uses the command line program of the project as a shell or a
client does. There is no page and no DOM. Since 1.38.0.

**Run to its end** (a list without `mode:`):

```yaml
$play:
  entry: program
  steps:
    - run: [--name, Ada, --stdout-format, json]
    - prints: { hello: Ada }
    - exit: 0
    - run: [--cli-mode, pipeline]
      input: |
        {"drink":"latte","count":2}
        {"drink":"tea"}
    - lines:
        - { drink: latte, price: 9 }
        - { drink: tea, price: 2.5 }
```

| Step | Does |
| --- | --- |
| `run: [--name, Ada]` | runs the program with these arguments, to its end (a list, or one text that is split at its spaces, quotes not read: write a value with a space as an item of a list); differs when it has not ended after the `timeout:` of the list (10 seconds) |
| `input: ...` on a `run` step | what the program reads on its standard input |
| `answers: [...]` on a `run` step | structured answers for `receive: { ask }` steps (the same shape as `entry: mcp` `answers:`, e.g. `[{ answer: approve }, { category: travel, refund: 120 }]` or `[cancel]`), going through the same AS1/AS2/AS8 and prompt-mapping code |
| `prints: <value>` | what the last run printed on its standard output: read as JSON when it is JSON, else the text |
| `returns:` / `includes:` | checks the last run's standard output (read as JSON) when no `mode:` is set, or the last HTTP/WebSocket response in server modes |
| `lines: [...]` | what it printed, line by line, each read as JSON when it is JSON; empty lines are left out |
| `complains: "..."` | what it wrote on its standard error |
| `exit: 0` | the code it ended with |

**As a server** (`mode: http`, `webhook` or `websocket`): the program is started once with
`--cli-mode <mode>`, on `127.0.0.1` and the `port:` of the list (8791 when none is said), and
stopped when the list is over. `args:` on the list adds arguments.

```yaml
$play:
  entry: program
  mode: webhook
  port: 8791
  secret: counter-secret
  steps:
    - post: { event: order.paid, order: 42 }
    - status: 200
    - returns: { handled: order.paid, order: 42 }
    - post: { event: order.paid, order: 43 }
      signature: sha256=00
    - status: 401
```

| Step | Does |
| --- | --- |
| `post: <body>` | `http`, `webhook`: sends the body (an object as JSON, a text as it is) with `POST` to the address of the mode (`/<name of the project>`, `/webhook`); `path:` on the step names another, `headers:` adds headers |
| `request: { method, path, body, headers }` | any other request |
| `status: 200` | the status of the last answer |
| `returns: <value>` | the body of the last answer (or the last message of the socket), read as JSON when it is JSON |
| `includes: <value>` | part of it, as with `entry: mcp` |
| `secret: ...` on the list | `webhook`: the program is started with this secret, and every body is signed with it as a sender signs it |
| `signature: ...` on a `post` step | `webhook`: sends this signature in place of the right one; `none` sends none |
| `send: <message>` | `websocket`: sends one message and waits for the next one the server sends |

A list with `mode:` has no `run:` steps, and one without has no requests: the player says so.
The steps of a flow that are printed (`print_steps`) are on the standard output of the
program, so a project that looks at what its program prints leaves them off.

Reference: `program/01.yml` to `program/05.yml`; the modes themselves: `reference/program.md`.

## A project whose page asks its own server

A project can be a server and its page in one (`main` with `features: server: true`, and
an `app` flow). A list starts the server first:

```yaml
$play:
  server:
    port: 8792
    args:
      dir: "<tmp>"
  steps:
    - ...
    - kept:
        - C-0001/report.json
```

- **`server:`** starts the command line program of the project with `--port`, waits until
  it answers, and gives the page that address. It is stopped when the list is over, also
  when the list could not be played to its end.
- **`args:`** are more options for its command line. The value `<tmp>` is a new, empty
  folder made for this list, so that a list never writes where a person keeps things.
- **`kept:`** then says which files the server wrote into that folder.

For a flow project with `features.cli.app.enabled: true`, set `server: true` (or
`server: { mode: app, port: 0 }`) so `fnet play` starts the program with
`--cli-mode app --cli-port 0`, waits for its `App ready at http://127.0.0.1:<port>/` line,
and points the JSDOM page at that address so `call: api:<flow>` hits the live program:

```yaml
$play:
  entry: app
  server: true
  steps:
    - screen: ...
```

## What a build with a list carries

A flows file with a list makes the build install jsdom into the workspace, as a
development dependency, and write `play/` there. None of it is published: a deploy sends
`dist/`, without the scripts and the development dependencies of the workspace.

## What a play cannot see

- **Nothing moves.** A DOM without a screen has no view transitions; the play sees the name
  of a transition, not the motion. It has no layout either: nothing is measured, and
  nothing is "visible" or not.
- **No pointer.** A list can click and type; it cannot draw (a signature is given by its
  typed way) or drag.
- **One browser, of a kind.** jsdom is not Chrome or Safari. A play shows that the flow does
  what it should; how it looks is looked at in a browser (`fnet app`).
- **The platform is none**: a hint that names a key says `Ctrl`, not `⌘`.

## Before it was part of the CLI

Until the CLI after 1.28.0 a play was a file of each project (`play/play.mjs`, with its own
`package.json`), run by a command of the project that named the workspace by hand, and the
lists were under `$meta` (`$meta.play`, `$meta.play-<name>`). Those lists are still read,
under the names they had; a project that has both gets both. What changes for such a
project: it deletes its `play` folder and its command, and runs `fnet play`.

## Examples

Every form flow of `fnet-reference` in `fnetai/cli` has a list (`fnet/form/01.yml` to
`38.yml`, `fnet/flow/05.yml` and `06.yml`), played with `fnet play --ftag form-01`. A
project with four named lists and a server is `fnetai/damage-report`. The MCP servers of the `mcp`
category (`fnet/mcp/01.yml` to `09.yml`) are played with `frun mcp`, the agents of the `a2a`
category (`fnet/a2a/01.yml` to `06.yml`) with `frun a2a`.
