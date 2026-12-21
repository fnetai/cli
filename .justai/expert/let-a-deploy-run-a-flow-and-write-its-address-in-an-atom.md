---
tags:
  - flownet
  - deploy
  - atom
  - gateway
  - hosting
  - targets

summary: |
  An atom target can do more than publish, when it says so: params.runs lets the published
  version run in the Atom, and params.address writes the addresses of the Atom's gateway that
  serve it, a flow at a path (flow:) or the page of the build (page: true). One fnet deploy
  then publishes, lets run and opens. Both are off unless the target says them, and letting run
  asks a token of an administrator of the Atom that names flow.run. Since the Flownet CLI
  1.41.0.

queries:
  # Questions
  - "How do I deploy a flow so that an Atom runs it at an address?"
  - "Can fnet deploy let the version run in the Atom by itself?"
  - "Can fnet deploy write the address of the gateway?"
  - "How do I publish a page and its API into an Atom with one deploy?"
  - "What do runs and address mean in an atom target?"
  - "Which token does a deploy need to let a version run in an Atom?"
  - "What happens to the address of the Atom at the next deploy?"
  - "Does a deploy change an address that serves another package?"
  - "What does a dry run of an atom target with runs and address say?"
  - "How do I host a Flownet flow as an API on my own machine?"

  # Noun/keyword phrases
  - "params.runs"
  - "params.roles"
  - "params.triggers"
  - "How do I make a trigger from the deploy target?"
  - "How do I run a flow every hour in an Atom from fnet deploy?"
  - "How do I run a flow when an atom changes, from the deploy target?"
  - "the trigger was not written"
  - "params.secrets"
  - "How do I map the role of an ask when I deploy to an Atom?"
  - "How do I bind a Vault secret to a flow from the deploy target?"
  - "and params.roles does not map it"
  - "does not bind (params.secrets)"
  - "params.address"
  - "runs: true"
  - "address at flow methods"
  - "page: true"
  - "replace: true"
  - "flow.run"
  - "atom target runs address"
  - "let-run write-address served"

  # Imperative/task forms
  - "Publish a flow and open it at an address of an Atom in one deploy"
  - "Let a deploy say that the version may run"
  - "Serve the page of a build at a host of an Atom from the deploy target"
  - "Change the methods of an address from the target"

  # Symptoms
  - "its token does not name flow.run"
  - "the Atom says this token could not let a version of it run"
  - "answers no host of that name"
  - "is published, and was not let run"
  - "is published and let run, and the address"
  - "does not serve it"
  - "its host has a port; an address is named without one"
  - "which YAML read as a number. Write it in quotes"
  - "which is neither a version nor a range as an Atom reads one"
  - "the build has no file an Atom runs"
  - "which the build cannot run in an Atom"
  - "the build has no page (dist/app)"
  - "write it again with replace: true to change it (address.taken)"
  - "the Atom refused the address (address.refused, name)"
  - "gives nothing now"
  - "this version was not let run (params.runs)"
  - "does not say what it serves"
  - "which an address of a target does not have"
---

# Let a deploy run a flow and write its address in an Atom

Publishing into an Atom runs nothing and opens nothing: a version runs only when an
administrator of the Atom said so, and is reached only at an address someone wrote
(`build-the-one-file-an-atom-runs.md`, "Running it in an Atom"). Since 1.41.0 an atom target
can ask for both, so that one deploy publishes, lets run and opens. It is off unless the
target says it.

## The target

```yaml
# targets: in fnet.yml, or fnet/targets.yaml of a node
atom:
  type: atom
  enabled: true
  version: "1.0.0"
  params:
    name: "@acme/shop"
    runs: true                       # the published version may run: every flow the build can run
    address:
      - at: shop.localhost           # the page of the build (dist/app)
        page: true
      - at: shop.localhost/api/quote # a request here runs the flow quote
        flow: quote
        methods: [POST, GET]
```

The project says `features: host: true`, so that its build has the one file an Atom runs.
Then:

```text
$ fnet deploy
Published @acme/shop 1.0.1 (fnet.flow) into http://127.0.0.1:4280: 15 files, 363867 bytes, sha256-7bbc...
Let run: quote, item of @acme/shop 1.0.1 (package/dist/host/esm/index.js).
Address shop.localhost was made: it serves the page (package/dist/app/esm) of @acme/shop. It gives 1.0.1 now.
Address shop.localhost/api/quote was made (with api above it): it runs quote of @acme/shop. It gives 1.0.1 now.
```

and `http://shop.localhost:4280/` opens the page, whose `POST /api/quote` is answered by the
flow.

## `runs`

| Said | Means |
| --- | --- |
| `runs: true` | the flows the build can run in an Atom: those of `entries.host.flows` (the ones that show no form and set no schedule, and call no flow that does), `main` for a node |
| `runs: [quote, pay]` | these flows alone; each has to be one the build can run |
| not said, or `false` | the version is published and nothing of it runs |

It is said of the version this deploy publishes, of its file `package/dist/host/esm/index.js`.
The Atom looks at that file once more before it lets it run.

**What it means.** The Atom runs that file in a process of its own, as the account the Atom
runs as, with nothing around it. So the token of the target has to be one of an administrator
of the Atom that names `flow.run`; whoever holds such a token can have the Atom run what they
publish. The deploy asks the Atom whether the token could let a version of the name run
before anything is packed or sent (since 1.43.0, of an Atom of `fnetai/atom` `92742d0` or
later, which answers it: an administrator's token that names `flow.run` and reaches the
entry), and stops there with any other token:

```text
The target 'atom' (atom) asks that http://127.0.0.1:4280 runs what it publishes (params.runs,
or an address with flow:), and the Atom says this token could not let a version of it run.
... Nothing was packed or sent.
```

An older Atom cannot say it; the deploy then asks what the token names, and stops when that
is not `flow.run` (`... and its token does not name flow.run.`). Whether the user is an
administrator is then found when the version is let run, after it is published.

A target without `runs` and with addresses of pages alone needs no such token. It needs one
that may make and change atoms under the gateway of the Atom and get the entry: the token an
Atom to try things against writes does (seen); a token bound to a scope of the registry does
not reach the gateway (the Atom's rule; not tried).

## `address`

One address, or a list. Each says where (`at`) and what it serves: a flow, or the page.

| Key | Holds |
| --- | --- |
| `at` | the host, and the path when it has one: `shop.localhost`, `api.localhost/quote`. No scheme (`http://`), no port, no query: the address as the Atom names it, not as a browser shows it |
| `flow: <name>` | a request at the address runs that flow of the build |
| `methods` | with `flow`: a list of `GET`, `POST`, `PUT`, `PATCH`, `DELETE` (small letters are read too). `POST` alone when not said |
| `page: true` | the address serves the page of the build: the folder of `entries.app` (`package/dist/app/esm`) |
| `index`, `fallback` | with `page`: the file a folder answers with (`index.html` when not said), and the file every other path answers with (none when not said; a page that reads the path itself says `fallback: index.html`) |
| `version` | a version or a range as an Atom reads one, in quotes (`"^1.0.0"`, `">=1.2.0 <2.0.0"`, `"1.x"`; no `v`, no build part, no `1.0.0 - 2.0.0`). Not said: the highest version there is, of a flow the highest that was let run, which is the Atom's own default |
| `replace: true` | change the address also when it serves something else (below) |

An address is an atom of the Atom's gateway. The deploy makes what is missing on the way (the
host, then each part of the path) and says what it did: `was made`, `was changed`, or
`is as it was`. After each it asks the Atom what the address gives now, and says it.

**A host name** is one the Atom's settings let its gateway answer. An Atom that answers this
machine alone takes every name that is one label under `localhost`
(`shop.localhost`); elsewhere the names are in its start settings.

## The next deploy

A deploy publishes the next version, says `runs` of it, and finds its addresses there:

```text
Published @acme/shop 1.0.2 (fnet.flow) into http://127.0.0.1:4280: ...
Let run: quote, item of @acme/shop 1.0.2 (package/dist/host/esm/index.js).
Address shop.localhost/api/quote is as it was: it runs quote of @acme/shop. It gives 1.0.2 now.
```

An address that names no version gives the highest one: of a page the highest published, of
a flow the highest that was let run. So with `runs` in the target each deploy is what the
address runs from then on, and without it the address goes on with the version before:

```text
Address shop.localhost/api/quote is as it was: it runs quote of @acme/shop. It gives 1.0.4 now, not 1.0.6: this version was not let run (params.runs).
```

What the target says differently (other `methods`, another `version`) is written to the
address: `was changed`.

## An address that serves something else

The deploy changes an address that serves this same package, and one that serves nothing. An
address that serves another package, or a redirect, is left as it is and the deploy stops:

```text
@acme/sum 1.0.3 is published and let run, and the address shop.localhost/api/quote does not
serve it. The address shop.localhost/api/quote serves the flow quote of @acme/shop now, which
is not the flow main of @acme/sum; write it again with replace: true to change it
(address.taken). Nothing was sent. In the target that is replace: true under that address.
```

`replace: true` under that address of the target takes it over. The deploy never empties an
address and removes none.

## What is found before anything is sent

- **The form of what the target says**, before any target of the deploy runs: a `runs` that
  is neither `true` nor a list of names; an address without `at`, with neither or both of
  `flow:` and `page:`, with a key an address does not have (`method:`), with `methods` that
  are not of the five, with `methods` on a page or `fallback` on a flow; the same `at` twice.
  And what an Atom always refuses, so that it is not found after the version is published:
  an `at` with a scheme, a port (`shop.localhost:4280/quote`, as a browser shows it), a query,
  an empty part or a part `..`, or a host that is no name of one (one label, an underscore);
  a `version` that is no version and no range as an Atom reads one (`v1.0.0`, `1.2.3+build`,
  `1.0.0 - 2.0.0`), or one YAML read as a number (`version: 1.10` is `1.1` to YAML: write it
  in quotes); an `index` or a `fallback` that begins or ends with a `/`.
- **What the build cannot give**, before the Atom is asked anything: `runs` or a `flow:`
  address in a project whose build has no file an Atom runs (`features: host: true`); a flow
  the build cannot run in an Atom (the message names those it can); a `flow:` address whose
  flow `runs` does not name; `page: true` in a build without a page; `runs: true` in a build
  with more than 64 flows to run (an Atom takes 64 names: name them).
- **The token**, before anything is packed: one that may not publish the name, and, when
  running is asked, one that could not let a version of it run.
- **The hosts** (since 1.43.0, of an Atom that answers it): a host of an address that the
  Atom's gateway does not answer (`... names the host shop.example.com, and the gateway of ...
  answers no host of that name ...`).

## What can fail after the version is published

A version is published once, so what comes after it cannot take it back. The deploy says
what was done, the new version is written down beside the target as always, and the deploy
ends with a failure:

| The message | Why |
| --- | --- |
| `... is published, and was not let run: the Atom refused (permission.denied) ...` | the user of the token is no administrator of that Atom, or the token does not reach the entry. An Atom of `92742d0` or later says it before anything is sent; an older one only here |
| `... was not let run: the Atom does not run that file (flow.unfit, imports: ...)` | the Atom's own look at the file found an import that is not Bun's. The build checks the same; an Atom of another version may see more |
| `... and the address <at> does not serve it: the Atom refused the address (address.refused, name) ...` | a part of the path is not a name; or, of an Atom before `92742d0`, the host is not a name its settings let (a newer one says that before anything is sent) |
| `... does not serve it. The address <at> serves ... (address.taken) ...` | it serves another package: `replace: true` |
| `... does not serve it: the Atom refused (permission.denied) ...` | the token may not write there: an address that runs a flow is an administrator's (`flow.run`), and any address asks to make and change atoms under the gateway |

Deploying again after the cause is put right publishes the next version and does all of it.
The version that was published and not let run stays there and runs nothing. What was made on
the way to an address that was then refused (its host, the parts above it) stays too, serving
nothing, and the next deploy finds it.

A line that begins with `Warning: atom:` is not a failure: the address was written and gives
nothing yet, and the line says why (no version that it names may run: the target has an
address with `flow:` and no `runs`, and no version was let run before).

## Trying it without sending

`dryRun: true` on the target does everything up to the sending (the checks above, the
question whether the token may, the archive) and says what would follow:

```text
Dry run: @acme/shop 1.0.1 (fnet.flow) would be published into http://127.0.0.1:4280, with an
archive of 36965 bytes. It would then be let run: quote, item of package/dist/host/esm/index.js.
The address shop.localhost/api/quote would be written: it runs quote. Nothing was sent.
```

## A node

A node with `features: host: true` is one flow, `main`: `runs: true`, and an address with
`flow: main`.

## Who makes the requests

`@fnet/atom-registry` (0.1.2 or later): its flows `let-run`, `write-address` and `served`,
which a program and an agent have too (`fnetai/atom-registry`). The rules are the Atom's:
`contract/the-flows-atom-runs.md` (F1 to F3) and `contract/the-gateway.md` (GW1, GW6, GW10,
GW14) in `fnetai/atom`.

## Who answers its asks, and which secrets it reads

A flow that asks a person (`receive:` with `ask: { of: finance }`) waits for someone of that
role, and a role means nothing to an Atom until the version that is let run maps it. A flow that
reads `engine.secret('payment_key')` finds nothing until the name is bound to a secret of the
Atom's Vault. Both are said where the version is let run, so the target says them beside `runs`
(since the CLI after 1.70.0, fnetai/cli#486):

```yaml
    params:
      name: "@acme/expenses"
      runs: [approve]
      roles: { finance: ["group:group/administrators"] }
      secrets: { payment_key: stripe-live }
```

```text
Let run: approve of @acme/expenses 1.2.1 (package/dist/host/esm/index.js). Its asks are answered by: finance (group:group/administrators). Its secrets are bound: payment_key to stripe-live.
```

Without them the deploy says, before it sends anything, what would fail later:

```text
Warning: atom: the target 'atom' lets approve run, whose ask is of the role finance, and params.roles does not map it: the run will fail where it asks. Say who answers: roles: { finance: ["group:group/administrators"] }.
Warning: atom: the target 'atom' lets the version run and does not bind "payment_key" (params.secrets): a flow that reads it in the Atom finds it unbound, until an administrator binds it to a secret of the Vault.
```

A binding needs a token that names `vault.write` beside `flow.run`; the deploy stops before
packing when it does not. Each new version is let run anew, so the target says these every time;
the details are in `reference/deploy.md` ("Who answers the asks, and which secrets").

## Triggers: a flow by a time, or by a change

A flow let run can also run without a request: every so many seconds, or when an atom changes
at or below a place of the Atom. A trigger is an atom under the root `triggers`, and the target
writes it after its addresses (since the CLI after 1.70.0, fnetai/cli#487):

```yaml
    params:
      name: "@acme/shop"
      runs: [tidy, on-order]
      triggers:
        - name: nightly-tidy                 # its name under triggers
          flow: tidy
          every: 86400                       # seconds, 60 to 604800, counted from the epoch
          at: 10800                          # each day at 03:00 UTC
          params: { older_than_days: 14 }    # what the flow is run with (no secret)
        - name: new-orders
          flow: on-order
          on: { under: ZCRTBeL5GpQe, kinds: [created], types: [order] }   # id of an atom
```

```text
Trigger nightly-tidy was made: it runs tidy every 86400 s at 10800 s of @acme/shop.
Trigger new-orders was made: it runs on-order when an atom changes under ZCRTBeL5GpQe of @acme/shop.
```

The flow reads why it ran as `engine.trigger` (`{ id, name, due }` by a time; `{ id, name,
changes, missed }` by a change), and has no `engine.request`. What a firing returns is thrown
away, so a flow run by a trigger keeps what it has to say somewhere of its own (or waits, and
is then a run Activity shows).

At the next deploy a trigger that says the same `is as it was` and is not written again
(writing a trigger begins it anew: what came while it was written is not taken). One that says
something else `was changed`. One that runs another package stops the deploy, unless
`replace: true` is said under it. Each trigger can say `version:` (in quotes); without it, it
runs the highest version that was let run, so with `runs` in the target each deploy is what it
runs from then on.

Checked before anything is sent: a name (no `/`), a flow, exactly one of `every` and `on`,
`every` 60 to 604800, `at` 0 to less than `every`, `on` as `{ under, kinds?, types? }`, `params`
an object, `off` a boolean; the flow is one the build can run and `runs` lets run; and the
token names `flow.run` (a trigger is an administrator's to write).

## What it does not do

- It does not take back: a version that was let run stays let run when a later deploy says no
  `runs` (the Atom's `runs: false`, the `let-run` flow of `@fnet/atom-registry`), and an
  address a target no longer names stays where it is.
- It writes no redirect, and not who may open an address (every address it makes is as open
  as the Atom makes a new one). It removes no trigger a target no longer names.
- Of an Atom before `fnetai/atom` `92742d0` it cannot ask ahead whether the token's user is
  an administrator, nor whether the Atom's settings let a host name: that Atom has no request
  for either, so those two are found after the version is published.

## What it was tried with

The Flownet CLI on the branch of 1.41.0 with `@fnet/atom-registry` 0.1.2, against an Atom on
the same machine (`fnetai/atom` at `05f2aec`, `bun try/local.ts`, its token that names
`flow.run`): a flow project with `runs: true` and one address of a flow (made, asked with
`POST` and `GET`, deployed again, its methods changed, `runs` as a list); a project with a
page and a flow (`page: true` at the host, the flow at `/api/greet`: the page and its request
answered); a node (`flow: main`); a page alone with a token that does not name `flow.run`; a
`version` (`^1.0.0`) in both kinds of address and `fallback: index.html` under a page (a path
that is no file answered the page); a dry run; each refusal above (an `at` with a port and a `version` with a `v` were first seen
refused by the Atom after publishing, and are refused before since); and a target without the
new params, which deployed as before. Not tried: an Atom on another machine, a token bound to
a scope, `index`.

Related: `publish-a-project-into-an-atom.md`, `build-the-one-file-an-atom-runs.md`,
`open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`, `reference/deploy.md` ("The
atom target").
