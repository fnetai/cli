---
tags:
  - flownet
  - deploy
  - atom
  - registry
  - publish
  - targets

summary: |
  Add a target with type: atom to a node or a flow project, say which Atom and with which
  token (ATOM_URL and ATOM_TOKEN, in the environment or in .fnet/atom.fnet), and fnode deploy
  or fnet deploy publishes one version into the registry of that Atom: the name, the kind,
  what the version says of itself and the archive of the build. Since the Flownet CLI 1.37.0.

queries:
  # Questions
  - "How do I publish a node into an Atom?"
  - "How do I publish a flow into an Atom?"
  - "How do I deploy a Flownet project to the registry of an Atom?"
  - "What is type: atom in the deploy targets?"
  - "Where does fnet deploy take the Atom token from?"
  - "Can I publish to npm and to an Atom from the same project?"
  - "How do I try a publish into an Atom without sending anything?"
  - "What does a version in the Atom registry say about a Flownet project?"
  - "Can the deploy also let the version run and write its address?"

  # Noun/keyword phrases
  - "type: atom"
  - "atom deploy target"
  - "ATOM_URL"
  - "ATOM_TOKEN"
  - ".fnet/atom.fnet"
  - "Atom registry"
  - "fnet.node fnet.flow kind"

  # Imperative/task forms
  - "Publish a project into an Atom"
  - "Deploy to a local Atom"
  - "Set up a CI job that publishes into an Atom"

  # Symptoms
  - "does not know which Atom to publish into, or as whom"
  - "The token may not publish"
  - "is there already, and a version never changes"
  - "is there already, with another content than this build"
---

# Publish a project into an Atom

An Atom (`fnetai/atom`) has a registry: a place for what Flownet builds, each thing under a
name with its versions. A deploy target puts a project there.

## 1. The target

In `fnet/targets.yaml` of a node, or under `targets:` in `fnet.yml`:

```yaml
atom:
  type: atom
  enabled: true
  version: "0.1.0"
  params:
    name: "@acme/hello"
```

The name is `@scope/name`. What it is (its kind) follows from the project: `fnet.node` for a
node, `fnet.flow` for a flow. `params.kind` says another (`fnet.form`, `fnet.package`,
`fnet.resource`).

Two more params let a deploy go on after publishing (since 1.41.0, off unless said): `runs`
lets the version run in the Atom, and `address` writes the addresses that serve it
(`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`).

## 2. Which Atom, and as whom

Use `token: secret:<name>` with `params.url` on the target to resolve the token through the
Flownet secret chain (`context.secret` → `<NAME>` env var → `.fnet/secrets.fnet` walk →
`~/.fnet/secrets.fnet`):

```yaml
atom:
  type: atom
  enabled: true
  token: secret:atom_token
  version: "0.1.0"
  params:
    name: "@acme/hello"
    url: http://127.0.0.1:4280
```

When `token:` is set, `.fnet/atom.fnet` and ambient `ATOM_URL`/`ATOM_TOKEN` are ignored, and
`token:` cannot be combined with `config:`.

Otherwise, give both URL and token in the environment:

```bash
export ATOM_URL=http://127.0.0.1:4280
export ATOM_TOKEN=atom_...
```

or, kept out of git, in `.fnet/atom.fnet`:

```yaml
env:
  ATOM_URL: http://127.0.0.1:4280
  ATOM_TOKEN: atom_...
```

A token is made in Atom by a signed-in user. For a machine, make the scope once and use a
token bound to it: it publishes there and nowhere else.

## 3. Deploy

```bash
fnode deploy      # a node
fnet deploy       # a flow
```

```text
Published @acme/hello 0.1.1 (fnet.node) into http://127.0.0.1:4280: 9 files, 3671 bytes, sha256-80e0...
```

The deploy builds, packs the build as it would go to npm, sends the archive and publishes the
version. The version is the one beside the target with its patch raised, and it is written
back there, as for npm.

To see what would go without sending it, add `dryRun: true` to the target.

## What is there afterwards

The version, with what it says of itself and its archive: the CLI that built it, the
runtime, and where the library and the program are in the archive. A node adds the schemas of
its input and output; a flow project adds its flows by name, with what each is offered as (a
tool, a resource, a skill). A project that declares `secrets:` adds their names (`secrets`,
never a value) and, since 1.51.0, what each is for (`secretsSaid`, one line of 200 characters at
most), so that the Atom can ask for them before the version runs and show its administrator which
is which (`declare-and-read-the-secrets-a-project-needs.md`). So what can be called is readable from the
registry, without fetching the archive.

`@fnet/atom-registry` reads it back, from a program or as MCP tools:

```js
import Registry from "@fnet/atom-registry";

const { version } = await new Registry().flow("read").run({ name: "@acme/hello", range: "^0.1" });
```

## With npm too

A project can have an `npm` target and an `atom` target, each with its own name and version,
and a deploy runs those that are on, in the order they are written
(`reference/deploy.md`, "Several targets, and one of them"). A target that fails stops the
deploy; what the targets before it published stays published, and their new versions are
written down.

## A version never changes

A number is published once. Deploying again publishes the next one. When the version beside
the target is behind what the Atom holds (a deploy from another machine), the deploy stops,
says when that version was published and by whom, and names the highest version there; set
the target's version to it.

A deploy whose answer was lost is run again as it is: the same files build to the same bytes
(since 1.38.0 also in a flow project), the Atom sees the same content and answers with the
version that is there, and the deploy writes it down.

## Running what was published

A project that says `features: host: true` also carries the one file an Atom runs
(`dist/host/esm/index.js`), and its version names that file and the flows of it
(`entries.host`). Publishing does not make it run: an administrator of the Atom says so, of
one version (`build-the-one-file-an-atom-runs.md`). The target can say it with the deploy:
`runs: true` under `params`, with a token of an administrator that names `flow.run`, and
`address:` for where a request reaches the flow
(`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`).

## Opening what was published

A flow with form steps that was published opens in a browser at an address of the Atom, with
nothing more deployed: a host of the Atom's gateway serves the folder `package/dist/app/esm`
of the entry (`open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`). The target
can write that host too: `address: { at: hello.localhost, page: true }`.

Everything about the target: `reference/deploy.md`, "The atom target".
