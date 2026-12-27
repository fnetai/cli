---
tags:
  - flownet
  - secrets
  - project-file
  - atom
  - host
  - security

summary: |
  secrets: in the project file (fnet.yml or fnode.yml) says which secrets a project needs, by
  name, each with what it is for, and never a value. A step reads one with
  await engine.secret(name); a node with host: true and the program of a node get secret(name)
  in the second argument of their function. The host is asked first where it gives
  context.secret (an Atom), and only the host; otherwise the environment variable of the name in
  upper case, then .fnet/secrets.fnet from the working folder up, then ~/.fnet/secrets.fnet.
  What was read does not leave by the run's own channels: a wait (receive:, engine.wait) or a
  form that holds it is refused, and the errors and the player name the secret, not its value.
  A play list gives stand-ins with secrets:. The names travel in what is deployed. Since 1.50.0.

queries:
  # Questions
  - "How does a flow read a secret?"
  - "How do I give a flow an API key?"
  - "How does a project say which secrets it needs?"
  - "Where does engine.secret look for a secret?"
  - "In which order is a secret looked for?"
  - "How does an Atom give a flow its secrets?"
  - "How does a node read a secret?"
  - "Why is my receive step refused when it keeps a secret?"
  - "Why is my ask refused when it shows a secret?"
  - "Can a run keep a secret for the next leg?"
  - "How do I test a flow that needs a secret without my real keys?"
  - "What is the difference between a secret and a setting?"
  - "How far up does a run look for .fnet/secrets.fnet?"
  - "Why is a secrets.fnet in /tmp not read?"

  # Noun/keyword phrases
  - "secrets: in fnet.yml"
  - "engine.secret"
  - "context.secret"
  - ".fnet/secrets.fnet"
  - "secret names description"
  - "[secret payment_key]"
  - "secrets: in a play list"

  # Imperative/task forms
  - "Declare the secrets of a project"
  - "Read a secret in a step"
  - "Give a play list a stand-in secret"
  - "Keep a secret out of what a run keeps"

  # Symptoms
  - "is not declared in secrets: of the project file"
  - "is declared and was found nowhere"
  - "the host gave none when it was asked (context.secret)"
  - "would keep the value of the secret"
  - "A step reads engine.secret(...), and the project file declares no secrets:"
---

# Declare and read the secrets a project needs

## What it is for

A flow that charges a card or sends mail needs a key or a password. Before `secrets:`, a flow
got one through the environment, a `config:` step that read a `.fnet` file, `--fargs` or plain
params, and nothing said which of them were secrets. So:

- an author could not tell a secret from a setting by reading the project;
- a host could not ask for them ahead, or keep them in a vault: an Atom runs a flow with none
  of its own environment, with `--no-env-file`, and without `.fnet` files;
- nothing stopped a value from being kept with a run that waits, or printed.

`secrets:` says it in the project file, and `engine.secret(name)` reads one, from the host where
there is one and from the machine where there is not. The project is the same in both places.

## Declare them

```yaml
# fnet.yml (or fnode.yml)
secrets:
  payment_key:
    description: The key the payment provider gave us
  mail_password:
    description: For the outgoing mail account
```

- **A name** is `^[a-z][a-z0-9_]{0,63}$`: 1 to 64 of `a-z 0-9 _`, beginning with a letter. Each
  name is also the environment variable of the name in upper case (`PAYMENT_KEY`) and a key of
  `.fnet/secrets.fnet`.
- **Each name says `description:`** and nothing else: what the secret is for, so that whoever
  gives it (a person, an Atom that asks for it ahead) knows which one. A value is never written
  here.

The build refuses, with what it found and how to write it: a `secrets:` that is not a map, a
name that breaks the rule, a secret that is not a map, one without a description or with
another key (`value:`), a step that reads a name the project does not declare
(`engine.secret('payment_kye')`, where the name is written in the step), and a step that reads
`engine.secret(...)` in a project that declares no secrets. A read is `engine.secret(` in the
code of an expression (after `e::`): not inside a text (`'see engine.secret(1)'`), not a method of
another name (`myengine.secret(`), and a name made by a template literal
(`` `payment_${v.which}` ``) is checked when the run reads it. `secrets:` is supported on both
the bun runtime (flows and nodes) and the rust runtime (flows and nodes, via an opt-in second
`ctx: &crate::Context` argument with `ctx.secret("name")`).

## Read one

In a step of a flow:

```yaml
- charge:
    call: npm:some-payments
    args:
      key: e::await engine.secret('payment_key')
```

`engine.secret(name)` is async: `await` it. In a node with `host: true`, and in the program of a
node (every mode of its command line), the function gets `secret` in its second argument,
beside `request`, `trigger`, `signal`, `run` and `wait`:

```js
export default async (input, { secret } = {}) => {
  const key = await secret('payment_key');
  ...
};
```

A node used as a library by another program gets what that program gives it: `secret` is
there when its program or its host file runs it.

## The order

1. **A name the project does not declare** is refused: `The secret payment_kye is not declared in
   secrets: of the project file (declared: payment_key, mail_password).`
2. **The host first, and only the host.** Where the one who runs the flow gives `context.secret`
   (an Atom will), the engine asks it, awaits its answer, and looks nowhere else. A host that
   gives nothing (`undefined`, `null` or `''`) for a declared name: `The secret mail_password is
   declared, and the host gave none when it was asked (context.secret).`
3. **Otherwise the machine:**
   1. the environment variable of the name in upper case (`PAYMENT_KEY`);
   2. `.fnet/secrets.fnet` in the working folder, then in every folder above it up to the root,
      as `@fnet/config` 0.3.2 looks; then `~/.fnet/secrets.fnet` (`HOME`, else `USERPROFILE`). A
      `.fnet/` in a shared folder (others may write into it and it has the sticky bit, as
      `/tmp`) is not read: someone else could have put it there. When nothing is found, the
      error names such a file: `; not read, in a folder others may write into: /tmp/.fnet/secrets.fnet`.
      A drive that shows every folder as 0777 without the sticky bit (WSL `/mnt/c`, FAT) is read.
      Not checked on Windows. (Before this, the run looked in the working folder and three above it only, so
      a `secrets.fnet` kept in a folder that holds many projects was missed when the run started
      deeper.) The
      file is YAML of `name: value` lines; the first file that has the name gives it. A secret
      is text: a value YAML reads as a number or as `true`/`false` (`0123`, `0x1F`, `1e3`, a
      long number it would round) is refused, naming the file and the name, never the value:
      `Quote it: payment_key: "..."`. A quoted value may hold ` #` (`"my-secret #123"`); in
      `"..."` the escapes JSON knows are read (`\"`, `\\`), in `'...'` a quote is `''`. A
      library run by node, where no YAML reader is at hand, reads these lines as Bun does, and
      refuses what it cannot read the same (a list, a map, an anchor). A file that cannot be
      read as such stops the read, and says which file, never what is in it.
   3. The keychain of the system comes later.
4. **Found nowhere:** `The secret mail_password is declared and was found nowhere. Looked at: the
   environment variable MAIL_PASSWORD, then <each file, in order>.`

Both messages of a declared secret end with: `In an Atom, secrets come from the Atom: give it
there (a flow in an Atom sees none of its environment, runs with --no-env-file, and has no
.fnet).` In a page there is no environment and no file: a secret is never read there.

## The names travel, the values never

- The one file an Atom runs (`features: host: true`) says the names: `Engine.secrets` gives
  `["payment_key", "mail_password"]`, of a flow project and of a node.
- An `atom` deploy target sends them in what the version says of itself: `doc.secrets`, the
  list of names (`publish-a-project-into-an-atom.md`); its dry run says them. An Atom can ask
  for them before the version runs.
- Since 1.51.0 it also sends what each is for: `doc.secretsSaid`, `{ payment_key: "The key the
  payment provider gave us" }`, each description as one line of plain text of 200 characters at
  most (a longer one ends with `...`). An Atom shows them to the administrator who binds a value
  of its vault to each name (Atom's VT5). `doc.secrets` stays as it was.
- In an Atom, a secret's value is 1 to 32 KiB of text (32,768 bytes of UTF-8), and a leg reads
  at most 64 times (Atom's vault, fnetai/atom#90). A longer key belongs in a file the secret
  points to.

## The guards, and what they do not cover

What a run read with `engine.secret` (in this leg, for the refusals below) does not leave by the
run's own channels. A value is watched as text of 4 characters or more (a host that gives an
object: each text in it); a shorter one would be found everywhere. It is looked for as it is,
and as JSON writes it inside a text (a quote or a backslash escaped). A value kept from an earlier
leg (`engine.thisRun.kept`) and not read with `engine.secret` in this one is not watched.

| Where | What happens |
| --- | --- |
| A `receive:` step whose variables hold a value read in this leg | refused: `receive: step /order/paid of the flow order would keep the value of the secret payment_key (in the variable key) for the next leg. ...`. Set the variable to `undefined` before the step, and read the secret again in the next leg (`receive-a-message-at-a-step-of-a-run.md`) |
| `engine.wait({ keep, tell })` whose `keep` or `tell` holds one | refused before the host is asked to wait, naming the secret and where it is (`keep.card.key`). A node's `wait` is guarded the same (`wait-for-a-message-in-a-run-an-atom-keeps.md`) |
| An ask (`receive:` with `ask:`, or `engine.wait({ ask })`) whose `say`, `form` (its defaults among it), `answers` or `about` holds one | refused before the host is asked to wait: `receive: step /main/approval of the flow main would show the value of the secret payment_key to a person (at ask.say). ...`, or `engine.wait: ask holds the value of the secret payment_key (at ask.form.properties.k.default) ...`. An ask is shown to whoever answers it (since 1.51.0, `ask-a-person-at-a-step-of-a-run.md`) |
| What is looked at in a wait | `keep`, `tell` and `ask` as JSON writes them, which is what a host keeps: a `URL` as its text, an instance of a class as its fields, what `toJSON` gives, a text that holds JSON (`JSON.stringify({ key })`) |
| A `form:` step whose props hold one (`input.value`, a default, a title, a `URL`) | refused before the form is shown: a form shows what it is given to whoever is at the screen. The props are looked at as JSON writes them, leaving out elements of React and functions |
| An error that leaves the engine (`engine.run`, `engine.flow(name).run`, a node's host file and program) | each value read in this process is replaced by `[secret <name>]`: in its message and stack, its own texts (the `path` of a failed `fetch`), a `URL` it holds (its text, redacted, in its place), the plain objects and lists it holds, their keys too (a copy is put in their place, three levels deep), the `errors` of an `AggregateError`, and its causes. So in what a program prints, what an Atom is answered and what a play reports with `fails:` |
| Unhandled rejections, uncaught exceptions, and server error logs (Bun and Rust, since #593) | on Rust, the panic hook redacts both the panic payload and backtrace across all CLI modes. On Bun, when `secrets:` is declared, `default`, `pipeline`, and all server modes (`http`, `webhook`, `websocket`, `mcp`, `a2a`) install a redacting crash handler (shared with `--cli-error-format json` in `default`/`pipeline`; servers keep redacted text format even when `json` is chosen) that formats string rejections as `error: <text>` and errors via `Bun.inspect(err)`, redacts the final text (whole read secret values, matching Rust's `redact()`), writes it synchronously to stderr once, and exits `1` — or hands off to `@fnet/end-tree` when a step's programs are running so they receive `SIGTERM` and their grace period before exit `1`. If user code already listens on `uncaughtException` or `unhandledRejection` (including `process.once`, even while `@fnet/end-tree` is listening), the handler steps aside silently so the program keeps running as before. `call` mode keeps its own handlers. Startup/catch `console.error` lines in `run-wrapper`, `websocket`, and MCP v2 (`subscriptions`, `resources`, `flow-tools`) also redact the full formatted string when `secrets:` is declared. Projects without `secrets:` install no text crash handler |
| An error of a step of `schedule:` | printed redacted, the same way |
| A `prompt:` step asked through MCP or A2A (Bun and Rust) | every text read as a secret in this process is replaced by `[secret <name>]` in `message`/`shown`, `requestedSchema` (`title`, `enum`, and `form` part titles/keys on Bun), MCP `requestState` (`asking`, `answers[].message`), A2A `metadata` (`asking`, `answers[].question`), A2A `history`, `validate` error text, and verbose server logs. When an `initial` value (or a `form` part's `initial` on Bun, or an item of a `multiselect` `initial`) holds a secret, `default` is omitted from `requestedSchema`, the field carries `description: "Leave empty to keep the default."`, and it stays optional so an omitted or empty reply falls back to the flow's raw `initial`. Redacted `select`/`autocomplete`/`multiselect` choices are validated against the redacted schema sent and mapped back to raw choice values by position; if two distinct choices become identical after redaction, the step fails before asking with `PROMPT_NOT_ASKED` (naming the step and field only, never the value). Client-written answers (`answers[].content` in MCP `requestState` and `metadata.answers[].answer` in A2A) are kept unredacted so replay matches |
| `FNET_MCP_STATE_KEY` (MCP servers, Bun SDK v2 and Rust) | registered in the process redaction list unconditionally (even when the project declares no `secrets:`) so errors, panics, and MCP responses replace its value with `[secret FNET_MCP_STATE_KEY]`. Also removed from the MCP server's process environment when read at startup (before worker threads start on Rust; MCP mode only, so `frun` and non-MCP modes pass it through to an MCP server they launch) |
| Child output of `pipeline:` and `call: bin:` steps (Bun and Rust) | every secret read in this process and every declared `secrets:` value (4+ UTF-16 code units, including each 4+ line of a multi-line secret such as a PEM key) present in the child's environment is replaced by `[secret <name>]` in `PipelineError`/`BinaryCallError` messages, Bun `err.stderrTail` (with overlap around the 4096-byte tail boundary), `call/1` error envelopes (`message`, `name`, string and numeric `code` — a numeric `code` matching a secret becomes the string `"[secret <name>]"`), and forwarded `[<step>] ` stderr — including errors caught in `except:`/`onerror:` (since #352). Overlapping matches are merged so no uncovered fragment leaks. In Bun, `JSON.parse` failures on child stdout omit parser token snippets and live stderr forwarding buffers until end-of-line (`\n` or `flush()`, matching Rust) when `secrets:` is declared |
| What the player prints (`fnet play`) | redacted: the stand-ins of the list and each value read in its process; an object or error it prints is printed as text when what Bun prints of it holds one |
| `print_steps`, `print_runners` | print the names of the steps alone, never a value |

What is **not** guarded, and why:

- **What a flow does with a value is the flow's.** It can send it to a service (that is the
  point), return it, put it in a file, or `print:` it; Flownet does not look.
- An instance of a class an error holds (not a plain object, a list or a `URL`; `Headers`, for
  one) is not changed: its texts are the class's. An own property that cannot be set is
  redefined; a frozen error keeps what it says.
- A value that is changed on the way (a part of it, a `Buffer` of it, encoded, hashed) is not
  found: the guards look for the value as it was read (or as JSON escapes `\"` / `\\` inside a
  string; escapes such as Go's `\u0026` or Python's `\uXXXX` are not matched, and values or
  individual lines of a multi-line secret shorter than 4 UTF-16 code units pass through
  unredacted). Each 4+ character line of a multi-line secret is redacted wherever it appears in
  that step's child output, so a generic line such as `Error` or a PEM header can rewrite
  unrelated diagnostics in that step. When `secrets:` is declared, Bun's forwarded stderr waits
  for a full line (`\n`) before writing, so `\r` progress output or prompts without a newline
  appear on the next newline or when the step finishes.
- Errors caught inside the flow (`try`/`except`, `onerror`) are the flow's until they leave —
  except `pipeline:` and `call: bin:` child errors, whose message, `stderrTail`, and `call/1`
  error envelope are redacted before the step rejects so `except:` sees `[secret <name>]`.
- A successful `pipeline:` or `call: bin:` stdout result returned into the flow is data, not an
  error: if the flow later prints or throws it without having read it via `engine.secret`, the
  engine does not redact it.
- A `prompt:` step in a local terminal (and `object-from-schema` with `x-prompt`) is left unredacted on both Bun (`@fnet/prompt`) and Rust (`run_prompt_step` / `widget-text.rs`): `message`, `choices`, and non-password `initial` are shown verbatim (`password` and `invisible` still mask typed input, and `receive: { ask }` still runs its secrets guard before showing anything). Redaction of `prompt:` applies to MCP and A2A elicitation, not the local terminal.
- A run's `keep`, `tell` and `ask` are guarded where Flownet makes the wait. A host that keeps other
  things (logs of its own) is the host's.

## Play it

A play list gives the run stand-in secrets with `secrets:` beside `entry:` (`reference/play.md`):

```yaml
$play:
  atom:
    entry: host
    secrets: { payment_key: sk-test-4242424242 }
    steps:
      - call: main
        with: { amount: 2.5 }
      - returns: { charged: 2.5, ends: "4242" }
  local:
    entry: library
    secrets: { payment_key: sk-test-local-1234 }
    steps:
      - call: main
        with: { amount: 2.5 }
      - returns: { charged: 2.5, ends: "1234" }
```

- With `entry: host` the engine is given `context.secret`, as an Atom gives it: it answers the
  names the list gives, and nothing for another. The run reads no environment and no `.fnet`.
  This is so for every list of `entry: host` in a project that declares secrets.
- With any other entry each is set as the environment variable of its name, in the process of
  the list and the programs it starts. A name the list does not give is read as a run reads it.
- The names are checked by the build (declared, a stand-in is text: `4242` is refused, `"4242"`
  is given). The stand-ins are written into
  `play/lists.json` of the build: never give a list a real secret.

`fnet-reference/fnet/host/05.yml` (`frun host-05`) plays all of it: a read, an undeclared name, a
host that gives none, a `receive:` and a wait that are refused, a key forgotten before the wait
and read again in the next leg, a redacted error, and where a run looks without a host.

## Backward compatibility

A new optional key and a new getter. A project without `secrets:` is built byte for byte as
before: no reader file, no `engine.secret`, nothing in the player or the host file. `secrets:`
of a webhook (`secret:` of a play list of `entry: program`) is another thing and is unchanged.

## Room left

Structured secrets with a kind (an OAuth grant that mints short-lived tokens), per-user bindings,
a narrow grant for a local service, the keychain, and a `secret::name` form in YAML
(`e::await engine.secret(...)` covers it now). fnetai/cli#215.
