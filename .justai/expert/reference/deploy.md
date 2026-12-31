---
tags:
  - flownet
  - deploy
  - targets
  - publish
  - npm
  - reference

summary: |
  The reference for `fnode deploy` and `fnet deploy`. A project is one unit of software; a
  target is one way it goes out: under which name, at which version, to which place. A deploy
  is a build, then each enabled target in order. This document covers the keys of a target,
  what the npm target does step by step, where the credentials come from and how the deploy
  asks for them, trying a deploy without publishing (`dryRun`), several targets in one
  project, turning a target on with a tag, the other target types, and the symptoms.

queries:
  # Questions
  - "What does fnode deploy do?"
  - "What does fnet deploy do?"
  - "What is a deploy target for?"
  - "What is fnet/targets.yaml for?"
  - "Which name and version does a published package get?"
  - "Why is the version in the targets and not in the project file?"
  - "How do I try a deploy without publishing?"
  - "Where does fnode deploy take the npm token from?"
  - "Why does fnode deploy ask me for a token?"
  - "Can one project be published under two names?"
  - "How do I deploy only one target?"
  - "Which files of a project are published to npm?"
  - "Which target types does the Flownet CLI have?"
  - "How do I put a flow into a container image?"
  - "What replaces type: docker and type: rust-warp?"
  - "Does dry_run work the same as dryRun?"

  # Noun/keyword phrases
  - "fnode deploy"
  - "fnet deploy"
  - "deploy target"
  - "target type npm"
  - "params.name of a target"
  - "params.bin of a target"
  - "dryRun: true"
  - "config: of a target"
  - ".fnet/npm.fnet"
  - "NPM_TOKEN"
  - "t::npm::enabled: true"
  - "fnode deploy --ftag"
  - "version of a target"

  # Imperative/task forms
  - "Publish a node to npm"
  - "Publish a flow to npm"
  - "Turn a deploy target on"
  - "Try a deploy without publishing"
  - "Give the published package a command name"
  - "Deploy one target with a tag"
  - "Understand how a project goes out"

  # Symptoms
  - "fnode deploy builds but publishes nothing"
  - "Unsupported deploy target type"
  - "which published to the earlier Atom and is no longer in the Flownet CLI"
  - "type: fnet-package"
  - "type: fnet-node"
  - "type: fnet-flow"
  - "type: red"
  - "type: ios"
  - "type: electron"
  - "type: nextjs"
  - "which built an iOS app and is no longer in the Flownet CLI"
  - "type: atom"
  - "How do I publish a flow or a node into an Atom?"
  - "What does the atom deploy target send?"
  - "ATOM_URL ATOM_TOKEN"
  - ".fnet/atom.fnet"
  - "does not know which Atom to publish into, or as whom"
  - "is there already, published"
  - "and a version never changes"
  - "needs params.name: the name it is published under in the registry"
  - "Node-RED deploy target"
  - "Couldnt publish to npm"
  - "fnode deploy waits for input"
  - "the package was published under another name than the project"
  - "the version in package.json is not the one I published"
---

# Deploy: how a project goes out

A Flownet project is one unit of software: a function (a node) or a flow, with a short
project file. A **target** is one way that unit goes out: under which name, at which version,
to which place. `fnode deploy` and `fnet deploy` do two things:

1. a build, as `fnode build` or `fnet build` does;
2. each target that is enabled, in the order they are written.

The project says what the unit is. The targets say how it leaves. So the same unit can go
out more than once (two npm names, an npm package and an image) without a change to its
source, and what was published last is written down beside it.

Where the targets stand (in the project file, or in `fnet/targets.yaml`) and how the new
version is written back: `where-are-the-deploy-targets-of-a-project.md`.

## A target

```yaml
npm-default:
  type: npm
  enabled: true
  version: "0.1.0"
  params:
    name: "@fnet/hello"
    bin: hello
```

| Key | Is |
| --- | --- |
| the name (`npm-default`) | yours to choose; it only tells the targets apart |
| `type` | what kind of place: `npm`, and the others below |
| `enabled` | only `true` runs. A new project has `false`, so a deploy builds and publishes nothing |
| `version` | the version published last. The deploy publishes the next patch and writes it here |
| `params` | what this type needs. For `npm`: `name`, the name of the package, and `bin`, one command name, `{ name, enabled }`, or a list of unique non-empty command names all pointing to the same program |
| `config` | the name of the file that holds the credentials (default for `npm`: `npm`) |
| `token` | `secret:<name>` — read the registry token from the Flownet secret lookup chain instead of `config:` (supported on `npm`, `crates`, `atom`) |
| `dryRun` | `true`: do everything but the publishing/pushing (also accepted as `dry_run: true`, on the target or inside `params:`, across all six target types) |

## What the npm target does

With the target above, in `.workspace/`, in this order:

1. `package.json` gets the name of the target (`@fnet/hello`, not the name of the project),
   the next patch of its version (`0.1.1`), and `bin` (`{ "hello": "dist/cli/esm/index.js" }`, or
   every name when `params.bin` is a list). Its scripts are replaced.
2. On a live deploy, the credentials are read (see below) and `.npmrc` is written with a
   host-bound environment placeholder (`//registry.npmjs.org/:_authToken=${FNET_DEPLOY_NPM_TOKEN}`),
   while the token value is passed only in the child process environment. Neither step runs on
   `dryRun: true`.
3. The package is published: `bun publish --access public`, or `npm publish` where there is
   no Bun. The files of the package are `dist/*`, `fnet/input.yaml` and `fnet/output.yaml`.
4. `package.json` is put back as the build wrote it, and the new version is written to the
   target.

So the name and the version of what is published come from the target, not from the project
file and not from `package.json`: the folder `.workspace/` is generated and can be thrown
away, and the target is what lasts.

## Where the credentials come from

For `npm`, `crates`, and `atom`, a target can name a Flownet secret directly with
`token: secret:<name>` (where `<name>` is 1 to 64 of `a-z`, `0-9`, `_`, starting with a
letter):

```yaml
npm-default:
  type: npm
  enabled: true
  token: secret:npm_token
  version: "0.1.0"
  params:
    name: "@fnet/hello"
```

Every enabled target's `token: secret:<name>` is validated and resolved **before the first
target runs**, in the same order a node reads `engine.secret(name)`:

1. host `context.secret(name)` (when running under a host — only the host is asked, with no
   fallthrough);
2. environment variable `<NAME>` in upper case (an empty string falls through);
3. `.fnet/secrets.fnet` (YAML map of string values), walking from the project folder up to
   the filesystem root, then `~/.fnet/secrets.fnet` (shared sticky-bit directories such as
   `/tmp` are skipped on non-Windows).

Rules for `token:`:

- `token:` cannot be combined with `config:` (or with `params.credentials: cargo` on `crates`).
- On `atom`, `token:` requires `params.url` on the target and never reads `.fnet/atom.fnet` or
  ambient `ATOM_URL`/`ATOM_TOKEN`.
- On `npm`, `.npmrc` only contains the placeholder
  `//registry.npmjs.org/:_authToken=${FNET_DEPLOY_NPM_TOKEN}` and the token is passed solely via
  the child process environment (`FNET_DEPLOY_NPM_TOKEN`). A foreign `publishConfig.registry`
  receives no token.
- On `dryRun: true`, a missing `token: secret:<name>` logs a warning for `npm` and `crates`,
  and fails with an error for `atom` (which contacts the registry even on dry run).
- A YAML syntax error in `.fnet/secrets.fnet` reports the file path and line number, never
  the line's content. Non-string YAML values (numbers, booleans, lists, maps) are refused with
  a hint to quote them.

Without `token:`, the npm target reads a config file named after `config:` (`npm` when the key is not there):
`npm.fnet` in a `.fnet/` folder. It is looked for in the project, then in every folder above
it up to the root, then in the home folder (`~/.fnet/npm.fnet`), so one file can serve every
project; the nearest wins. A `.fnet/` in a shared folder (others may write, sticky bit: `/tmp`)
is skipped (`@fnet/config` 0.3.2; before 0.3, only three folders above `.workspace/` were
looked at, and a key kept higher fell through to `~/.fnet/`). Its content:

```yaml
env:
  NPM_TOKEN: <the token>
```

When no such file is found, the deploy asks for the token in the terminal and writes the
answer to `.fnet/<config>.fnet` in the project:

```
✔ A secure authentication token used by npm to authenticate and publish packages. … (required) · …
```

The question comes from a JSON Schema (`template/schemas/to-npm.yaml` of the CLI), asked by
`@fnet/object-from-schema`. A new project ignores `.fnet` and `.npmrc` in git.

## Try it without publishing

```yaml
npm-default:
  type: npm
  enabled: true
  dryRun: true
  version: "0.1.0"
  params:
    name: "@fnet/hello"
```

`fnode deploy` then does step 1 and stops: nothing is published, no `.npmrc` is written, no
token prompt runs, and the version of the target stays `0.1.0`. `.workspace/bun/package.json`
shows what would be published (`@fnet/hello`, `0.1.1`). It stays as the deploy left it until
the next build.

## Several targets, and one of them

Every enabled target runs, in the order of the file. Each gives the package its own name,
version and command, so one project can go out under two names:

```yaml
npm-default:
  type: npm
  enabled: false
  t::go::enabled: true       # on only with --ftag go
  version: "0.1.0"
  params:
    name: "@fnet/hello"

npm-second:
  type: npm
  enabled: true
  version: "2.4.9"
  params:
    name: "@fnet/hello-second"
    bin: hello2
```

`fnode deploy` runs `npm-second`. `fnode deploy --ftag go` runs both: a key written
`t::<tag>::enabled` holds for a run with that tag. Projects use this to keep every target
off and name the one to deploy: `t::npm::enabled: true`, then `fnode deploy --ftag npm`.

## The atom target

`type: atom` publishes one version of the project into the registry of an Atom
(`fnetai/atom`), under a name and a kind, with what the version says of itself and the
archive of the build (since 1.37.0):

```yaml
# fnet/targets.yaml (or targets: in the project file)
atom:
  type: atom
  enabled: true
  version: "0.1.0"
  params:
    name: "@acme/hello"       # the name in the registry, @scope/name
    # kind: fnet.form         # what it is; when not said: fnet.node for a node, fnet.flow for a flow
    # runs: true              # since 1.41.0: the version may run in the Atom (below)
    # address: { at: api.localhost/hello, flow: main }   # since 1.41.0: an address that serves it (below)
```

What a deploy does with it, in order:

1. **Which Atom, and as whom.** Either `token: secret:<name>` together with `params.url`
   (resolved through the Flownet secret chain above, ignoring `.fnet/atom.fnet` and ambient
   `ATOM_URL`/`ATOM_TOKEN`), or the address and the token both from the config file
   (`.fnet/atom.fnet`, or the one `config:` names) or both from the environment
   (`ATOM_URL`, `ATOM_TOKEN`). They are never taken one from each: a token is not sent to an
   address that came from somewhere else.

   ```yaml
   # .fnet/atom.fnet (not in git)
   env:
     ATOM_URL: http://127.0.0.1:4280
     ATOM_TOKEN: atom_...
   ```

2. **May it?** It asks the Atom whether this token could publish the name, before anything is
   packed or sent.
3. **The archive.** The build is packed as it would go to npm (`bun pm pack`, or `npm pack`
   without bun): one `.tgz` with `package/` in it, under the name and the next version (the
   patch raised, as the npm target does).
4. **What the version says of itself** (`doc`), made from the project:

   | Field | Holds |
   | --- | --- |
   | `flownet.cli` | the version of the CLI that built it |
   | `runtime` | `bun` or `node` |
   | `entries` | where things are in the archive, those that were built: `library` (`esm`, `cjs`, `types`), `cli`, `app`, and `host` (since 1.39.0, a project with `features: host: true`): `{ file, flows }`, the one file an Atom runs (`dist/host/esm/index.js`) and the flows of it to run (those that show no form and set no schedule), `["main"]` for a node (`build-the-one-file-an-atom-runs.md`) |
   | `description`, `repository` | from the project file (`npm::description`, `repo.url`), when it has them |
   | `input`, `output` | a node project: its schemas, the ones the build uses (`input:` and `output:` of the project file, else `fnet/input.yaml` and `fnet/output.yaml`) |
   | `flows` | a flow project: its flows by name, and what each is offered as (`tool`, `resource`, `prompt-template`, `skill`, `agent`) |

   Which of the last two is sent follows from the project (a node or a flow), whatever `kind`
   the target says.

5. **Publish.** The archive is sent under its SHA-256, then the version is published naming
   it. The scope and the entry are made when they are missing and the token may. Then the new
   version is written back beside the target, as for npm:

   ```text
   Published @acme/hello 0.1.1 (fnet.node) into http://127.0.0.1:4280: 9 files, 3671 bytes, sha256-80e0...
   ```

6. **Let it run, and write its addresses** (since 1.41.0), only when the target says so:
   `params.runs` and `params.address`, in "More than publishing" below. Without them a deploy
   ends at step 5: publishing runs nothing and opens nothing.

A version is published once and never changes. So:

- **A number that is taken** stops the deploy. The message says when that version was
  published and whether by the user of this token, and names the highest version there:

  ```text
  @acme/hello 0.1.1 is there already, published 2026-12-12T20:07:20.427Z by the user of this
  token, with another content than this build, and a version never changes. Set version: of
  the target 'atom' to 0.1.1, the highest there, and the next deploy publishes the one after.
  ```

  (Up to 1.37.0 the message said `If that was this deploy and its answer was lost, it is
  published; if not, it is another content.`: it could not tell.)

  A deploy builds again each time. Since 1.38.0 the same files build to the same bytes, also
  in a flow project (`does-the-same-project-build-to-the-same-bytes.md`), so a deploy that is
  run again after its answer was lost sends the same content, and the Atom answers with the
  version that is there: the deploy says `(it was there already, with the same content)` and
  writes the version down. The message above is then left for a number that holds another
  content: a deploy from elsewhere, or a build of other files, another tag, another CLI, or a
  newer release of a package that is bundled into the page (`dist/app`).
  Before 1.38.0 a flow build was never the same bytes twice (fnetai/cli#150), so the second
  try of a flow project always ended here.
- **`dryRun: true`** does steps 1 to 4 and sends nothing: `Dry run: @acme/hello 0.1.1
  (fnet.node) would be published into ..., with an archive of 3671 bytes. Nothing was sent.`
  With `runs` or `address` in the target it also says which flows would be let run and
  which addresses would be written.

With other targets in the project: a target that fails stops the deploy, and what the targets
before it published is still written down beside them (since 1.37.0; before, a failure after
an npm publish lost the new version). A target of type `atom` without a `params.name` of the
form `@scope/name` stops the deploy before any target runs.

The requests are made by `@fnet/atom-registry` (`fnetai/atom-registry`), a flow project whose
`publish` flow the target runs by its name. The same package gives an agent the registry as
MCP tools.

### More than publishing: `runs` and `address`

Since 1.41.0 (`@fnet/atom-registry` 0.1.2) a target can ask the Atom for two things after the
version is published. Both are off unless the target says them.

```yaml
atom:
  type: atom
  enabled: true
  version: "1.0.0"
  params:
    name: "@acme/shop"
    runs: true                       # or a list of flows: [quote, pay]
    address:                         # one address, or a list
      - at: shop.localhost
        page: true
      - at: shop.localhost/api/quote
        flow: quote
        methods: [POST, GET]
```

| Param | Holds | What the deploy asks of the Atom |
| --- | --- | --- |
| `runs` | `true`: the flows the build can run in an Atom (`entries.host.flows`; `main` for a node). A list: those flows alone | `PUT .../<version>/runs` with `{ runs: true, file: "package/dist/host/esm/index.js", flows }`, of the version just published |
| `address` | one or more of `{ at, flow \| page, ... }` | each address made or changed as an atom of the gateway, then asked what it gives now (`served`) |

The keys of an address:

| Key | Holds |
| --- | --- |
| `at` | the host, and the path when there is one (`shop.localhost`, `api.localhost/quote`); no scheme, no port, no query |
| `flow` | the name of a flow of the build: a request at the address runs it (`serves.flow`) |
| `methods` | with `flow`: a list of `GET`, `POST`, `PUT`, `PATCH`, `DELETE` (small letters are read too); `POST` alone when not said |
| `page: true` | the address serves the page of the build (`serves.files`, the folder of `entries.app`: `package/dist/app/esm`) |
| `index`, `fallback` | with `page`: as the Atom's `serves.files` reads them |
| `version` | a version or a range for the address, as an Atom reads one and in quotes (`"^1.0.0"`); when not said, the highest there is (of a flow: the highest let run) |
| `replace: true` | change the address also when it serves another package or a redirect |

An address says exactly one of `flow` and `page`.

In order, and what stops where:

1. **The form of what is said** is read before any target of the deploy runs (as a missing
   `params.name` is): a wrong `runs`, an address without `at`, with neither or both of
   `flow` and `page`, with a key it does not have, with wrong `methods`, or the same `at`
   twice; and what an Atom always refuses: an `at` with a scheme, a port, a query, an empty
   part, `..`, or a host that is no name of one; a `version` that is neither a version nor a
   range as an Atom reads one (no `v`, no build part, no `1.0.0 - 2.0.0`), or that YAML read
   as a number; an `index` or `fallback` with a `/` at its ends. Nothing is built into a
   version and nothing is sent.
2. **What the build gives** is asked before the Atom is asked anything: `runs` and a `flow`
   address need the one file an Atom runs (`features: host: true`), and each flow named has
   to be one that file can run; a `flow` address names a flow that `runs` lets run, when
   `runs` is said; `page: true` needs a page in the build.
3. **The token, and the hosts.** When `runs` or an address with `flow` is said, the deploy
   asks the Atom whether its token could let a version of the name run (`can` says `runs`,
   since `fnetai/atom` `92742d0`; of an older Atom it asks what the token names, `whoami`,
   and wants `flow.run`), and stops when it could not, before anything is packed. Since
   1.43.0 it also asks whether the gateway answers the host of each address (`lets`, of an
   Atom that answers it) and stops at one it does not. Letting a version run, and an address that runs a flow, are an administrator's:
   that token lets the Atom run what is published, as the account the Atom runs as.
4. The version is published and written down (steps 3 to 5 above).
5. **`runs`** is said of that version: `Let run: quote, item of @acme/shop 1.0.1
   (package/dist/host/esm/index.js).`
6. **Each address** is written, in the order of the target. What is missing on the way is
   made (the host, the parts of the path). An address that is there and says the same is left
   (`is as it was`); one of this same package, or one that serves nothing, is changed; one
   that serves another package or a redirect stops the deploy unless `replace: true` is said
   under it. Then the Atom is asked what the address gives now:

   ```text
   Address shop.localhost/api/quote was made (with api above it): it runs quote of @acme/shop. It gives 1.0.1 now.
   ```

A failure in 5 or 6 comes after the version is published, which cannot be taken back: the
message says what was done (`@acme/shop 1.0.1 is published, and was not let run: ...`,
`... is published and let run, and the address ... does not serve it: ...`), the new version is
written down beside the target, and the deploy fails. `Warning: atom: the address ... gives
nothing now: ...` is said of an address that was written and gives nothing yet (an address
with `flow` in a target without `runs`, and no version let run before).

A deploy does not take back: it says `runs: false` of no version and removes no address.
Each case with its message: `let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`.

### Triggers: `triggers`

Since the CLI after 1.70.0 (`@fnet/atom-registry` 0.1.5, fnetai/cli#487) a target writes the
triggers that run its flows, after its addresses, with `write-trigger`:

| Key | Holds |
| --- | --- |
| `name` | the trigger's name under the root `triggers` (1 to 255 characters, no `/`) |
| `flow` | a flow the build can run, and that `runs` lets run when it is said |
| `every`, `at` | by a time: every so many seconds (60 to 604800) from the epoch; `at` 0 to less than `every` |
| `on` | by a change: `{ under: <id of an atom>, kinds?: [created, updated, moved, removed], types?: [...] }` |
| `params` | an object, what the flow is run with each time; readable by whoever may get the trigger |
| `version` | a version or a range, in quotes; not said: the highest version let run |
| `off` | `true` keeps it from firing |
| `replace: true` | change a trigger that runs another package |

One or a list; each name once. A trigger needs the token that names `flow.run`, as `runs` does.
The deploy says `Trigger <name> was made`, `was changed` or `is as it was` (one that says the same
is not written again: writing begins it anew), and stops at one that runs another package unless
`replace: true`. It removes no trigger. The task:
`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md` ("Triggers").

### Who answers the asks, and which secrets: `roles`, `direct`, `secrets`

Since the CLI after 1.70.0 (`@fnet/atom-registry` 0.1.4, fnetai/cli#486), a target with `runs`
can say, in the same `PUT .../<version>/runs`, who answers the asks of its flows and which
secrets of the Atom's Vault its declared names read. Each is said of the version this deploy
lets run; a new version starts with none, so the target says them every time.

```yaml
params:
  name: "@acme/expenses"
  runs: [approve, pay]
  roles:                                   # ask.of → who answers (AS3 of fnetai/atom)
    finance: ["group:group/administrators"]
  # direct: true                           # lets an ask name user:<id> / group:<id> itself
  secrets:                                 # declared name → Vault secret (VT5)
    payment_key: stripe-live               # or { secret: stripe-live, version: 3 }
```

| Param | Holds | Checked before anything is sent |
| --- | --- | --- |
| `roles` | 1 to 32 role names (`a-z 0-9 . _ -`, as `ask.of` names them), each to 1 to 32 targets `user:<id>` or `group:<id or urn>` | the form; the Atom says whether each user and group is there |
| `direct` | `true` or `false` | a boolean |
| `secrets` | 0 to 64 declared names, each to a Vault secret's name or `{ secret, version }`; `{}` takes every binding back | the form; each name is one the project declares (`secrets:`); the token names `vault.write` |

They are said only with `runs` (a target with `roles` and no `runs` is refused). The deploy
says what was sent: `Let run: approve, pay of @acme/expenses 1.2.1 (...). Its asks are answered
by: finance (group:group/administrators). Its secrets are bound: payment_key to stripe-live.`

**Warnings, before anything is sent.** A flow that `runs` lets run and whose `receive:` step asks
a role (`ask: { of: finance }`) that `roles` does not map, or names `user:`/`group:` itself
without `direct: true`, would fail where it asks; a declared secret that `secrets` does not bind
would be found unbound when a flow reads it. Each is said as `Warning: atom: the target ...`, and
the deploy goes on (an administrator can still bind a secret in the Atom). A role written as an
expression (`of: e::v.who`) is not known before the run and is not checked.

The Atom keeps the `roles` it is sent in the place of those before; `secrets` left out keeps the
bindings, `{}` takes them back. Binding asks an administrator's token that names `vault.write`
beside `flow.run`.

## The other types

The CLI has a deployer for these types: `npm`, `atom`, `crates`, `binary`, `image`, and
`gcs`. `npm` and `atom` were run for this document; `crates`, `binary`, `image`, and `gcs`
are also verified in CI/preflight.

- **`type: npm`** packages a JavaScript build (`bun`/`node` runtime) and refuses `rust`
  projects up front before any target runs. `type: atom` also refuses `rust` projects;
  `type: crates` refuses `bun` projects and Rust flows (nodes only); `type: gcs` supports
  Bun nodes/flows and Rust flows (refusing Rust nodes, which have no browser page).
  **`type: binary`** and **`type: image`** support all four project kinds (Bun node, Bun
  flow, Rust node, Rust flow). All deploy-target checks read from the single capability table
  (`src/builder/common/capabilities.json`).
- **`fnet deploy` on Rust flows** runs `type: binary`, `type: image`, and `type: gcs`, and
  refuses `npm`, `crates`, and `atom` before any target runs.
- **`type: crates`** publishes a Rust node (`features.runtime.type: rust`) to crates.io (or a
  custom Cargo `params.registry`). It stages a self-contained crate under
  `.workspace/<name>/.out/<crateName>/` (any `params.outDir` must also stay inside `.workspace/<name>/.out/`),
  staging the Core as `src/core/mod.rs` with sibling `.rs` files/subdirectories beside it,
  stripping external `#[path = "../../..."]`, copying `README.md` and `LICENSE*`, and writing
  an explicit `include` allowlist. `licenseFile`, `readme`, and `params.include` must stay
  inside the project root, symlinks are refused, and directory walks drop dotfiles and `*.fnet`
  files so secrets never enter the `.crate` archive. It requires a license (`license:` SPDX
  expression or a project `LICENSE*` file; never invents `MIT`) and refuses wildcard (`*`) or
  unversioned `path`/`git` dependencies up front. With `dryRun: true`, it runs `cargo package
  --list --allow-dirty` (printing every packaged file) and `cargo publish --dry-run
  --allow-dirty` with no credentials required and without raising `version:` in `targets.yaml`.
  On live publish, credentials come from `token: secret:<name>` (using the Flownet secret
  lookup chain above), `.fnet/<config>.fnet` (default `.fnet/crates.fnet`,
  `env.CARGO_REGISTRY_TOKEN`), the `CARGO_REGISTRY_TOKEN` environment variable (or
  `CARGO_REGISTRIES_<NAME>_TOKEN` for custom registries), existing `$CARGO_HOME/credentials.toml`
  (`cargo login`, checked by existence only), or Cargo's configured credential provider
  (keychain) when `params.credentials: cargo` is set. `token:` cannot be combined with
  `config:` or `params.credentials: cargo`. Version follows `npm`/`atom`: if
  `target.version` is set it is patch-bumped and persisted on live publish; if omitted the
  project's `cargo::version` / `version` is used verbatim without touching `fnode.yml`.
- **`type: binary`** compiles and stages release archives for all four project kinds (Bun node,
  Bun flow, Rust node, Rust flow; `features.cli.enabled !== false`) into
  `.workspace/<name>/.out/<bin>-binary/` (any `params.outDir` must stay inside
  `.workspace/<name>/.out/`). Rust builds from a self-contained staged crate carrying the
  release version in `Cargo.toml` (`env!("CARGO_PKG_VERSION")`); Bun builds via `fbin` with
  `--define __FNET_VERSION__` (beating any nearby `package.json`) and never runs `strip` or
  `patchelf`. Binary names match `cli:compile` and are validated before compiling. Non-page
  `features.copy` files travel inside the archive beside the binary (dereferencing in-project
  symlinks, refusing escaping paths, secrets in copied folders/wildcards, and name collisions;
  with `params.homebrew`, such archives install the explicit top-level archive entries into `libexec` (`libexec.install "<bin>", ...`, including hidden dotfiles/folders) and write a wrapper script with
  `bin.write_exec_script libexec/"<bin>"`).
  Accepts Flownet/`fbin` shorthands (`auto`, `darwin-arm64`, `darwin-x64`, `linux-x64`,
  `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `windows-x64`, `windows-arm64`) and
  standard Rust target triples. Archives default to Flownet's `release-binaries.yml` naming
  (`<bin>-<os>-<arch>[-musl].tar.gz` on Unix, `.zip` via `zip` or bsdtar `tar -a` on Windows;
  set `params.versionInFilename: true` for `<bin>-v<version>-...`) alongside `checksums.txt`,
  `manifest.json`, and an optional `Formula/<bin>.rb` (`params.homebrew`). Local/CI staging
  only (no network upload, no partial `outDir` on failure); `dryRun: true` skips bumping
  `version:` in `targets.yaml`. Set `params.aot: false` to opt out of Bun AOT for one target.
  See `give-a-compiled-program-to-someone-without-bun-or-rust.md` for details and
  `features.cli.aot`.
- **`type: image`** builds (and with `params.push: true`, pushes) a minimal container image
  for all four project kinds (Bun node, Bun flow, Rust node, Rust flow; `features.cli.enabled !== false`)
  using `docker` or `podman` (`params.tool`). Uses plain `tini --` as PID 1, a non-root `app`
  user with writable `/app` (ephemeral without a volume), `debian:trixie-slim` (default) or
  `alpine:3.21` or a custom base image, `params.env` (escaped `ENV`, no newlines; never put
  secrets there), `params.args` (list only; `docker run` arguments replace `CMD`),
  `params.platforms` (never auto-creates a `buildx` builder), `params.aot: false` opt-out,
  and `<name>:<version>` + `<name>:latest` tags (refuses `+` in versions). Ignores `config:`
  with a warning. With `dryRun`/`dry_run`, builds locally without pushing or bumping
  `version:`. See `put-a-flow-into-a-container-image.md` for the full guide.
- **`type: gcs`** uploads a project's browser page and non-page `features.copy` files to
  Google Cloud Storage via `fnet-files-to-gcs`. Supports Bun nodes/flows and Rust flows
  (staging `.page/dist/app` dereferenced with `--pattern=**/**`). Validates page and non-page
  `features.copy` entries (refusing escaping symlinks and secret files inside copied
  folders/wildcards) before mutating `package.json` or uploading, restores `package.json`
  afterwards, and unifies `dryRun`/`dry_run` (passing `--dryRun` without raising `version:`).
  See `upload-a-page-to-a-google-cloud-storage-bucket.md` for the full guide.

> **fnetai naming convention:** `fnetai`'s own repositories use one consistent package name shape across every registry — `@fnet/<name>` on npm and `fnet-<name>` on crates.io — by setting `params.name: fnet-<name>` explicitly in their `crates` targets. The CLI default stays unprefixed so other users publish under their own names.

An enabled target with a type the CLI does not know stops the deploy before any target runs (exit 1):
`Unsupported deploy target type 'nowhere' on target '<name>'. Supported: atom, npm, crates, binary, image, gcs.`

## The types that are gone: the earlier Atom, `red`, the platform apps, `gitlab`, `docker`, and `rust-warp`

Up to 1.35.0 the CLI had five more types: `lib`, `fnet-package`, `fnet-node`, `fnet-flow` and
`fnet-form`. They published to the earlier Atom, the platform Flownet ran on before. That Atom
is not run any more, so since 1.36.0 these types are gone, and with them what else spoke to
it: the `--id` option (a project kept in Atom), a call of `ac:<name>` (a library kept in Atom)
and the `atom` config file.

A deploy with one of these types turned on stops before any target runs, so nothing is
published and no version is raised:

```text
The target 'old' has type: fnet-package, which published to the earlier Atom and is no longer
in the Flownet CLI (since 1.36.0). Remove the target or turn it off (enabled: false); to
publish a package, use type: npm, and to publish into an Atom, type: atom.
```

A target of such a type that is off (`enabled: false`, or on only with a tag that is not
given) changes nothing. The new Atom (`fnetai/atom`) has a target type of its own,
`type: atom` (above); it is not one of these.

`red` (a Node-RED flow) is gone too, since 1.37.0. It could not run: the templates it read
were never in the CLI (fnetai/cli#141). A deploy with it turned on stops the same way:

```text
The target 'flow' has type: red, which is no longer in the Flownet CLI (since 1.37.0): it
deployed a Node-RED flow and could not run. Remove the target or turn it off (enabled: false).
```

`nextjs`, `webos`, `electron`, `ios` and `macos` are gone since 1.54.0. Each built an app shell
for its platform from templates written years before, with packages nothing else in the CLI
used; they were not flexible and had fallen out of date. A deploy with one of them turned on
stops before any target runs:

```text
The target 'phone' has type: ios, which built an iOS app and is no longer in the Flownet CLI
(since 1.54.0). Remove the target or turn it off (enabled: false).
```

`gitlab` is gone too (`npm` and `gcs` are unchanged; a project that needs to push to GitLab can run `git push` in its own script). A deploy
with it turned on stops before any target runs:

```text
The target 'repo' has type: gitlab, which pushed a project to GitLab and is no longer in the
Flownet CLI. Remove the target or turn it off (enabled: false).
```

`docker`, `rust-warp`, and `rust` are gone too. Use `type: image` instead of `type: docker`
(and `features.cli.app` with `type: binary` or `type: image`, or `type: crates` for Rust
nodes, instead of `type: rust-warp` / `type: rust`). A deploy with one of them turned on
stops before any target runs:

```text
The target 'app' has type: docker, which rendered legacy Docker/cloud templates and is no
longer in the Flownet CLI. Remove the target or turn it off (enabled: false); use type: image
(with params.name, base, and push: true) to build and push a container image. Note: type: image
does not build in Google Cloud (gcloud/Cloud Run), log in to AWS (aws/ECR), run custom
Dockerfile or build scripts, or put config: values into the image — run those steps yourself.
```

If the project still has a local `template/deploy/to-docker/` folder, the message also notes
that `type: image` does not read it. See `what-to-use-instead-of-the-docker-deploy-target.md`.

## Symptoms

| Symptom | Cause | Do |
| --- | --- | --- |
| the deploy builds, says `Deploying.` and publishes nothing | no target has `enabled: true` | turn one on |
| `Unsupported deploy target type '<type>' on target '<name>'. Supported: ...` | an enabled target has a `type:` not in the supported list | correct `type:` or disable the target (`enabled: false`) |
| `The target '<name>' has type: fnet-package, which published to the earlier Atom ...` | the type was removed in 1.36.0 (`lib`, `fnet-package`, `fnet-node`, `fnet-flow`, `fnet-form`) | remove the target or turn it off; publish with `type: npm`, or into an Atom with `type: atom` |
| `The target '<name>' has type: red, which is no longer in the Flownet CLI ...` | the type was removed in 1.37.0; it could not run | remove the target or turn it off |
| `The target '<name>' has type: ios, which built an iOS app and is no longer in the Flownet CLI ...` (also `macos`, `electron`, `webos`, `nextjs`) | the type was removed in 1.54.0 | remove the target or turn it off |
| `The target '<name>' has type: gitlab, which pushed a project to GitLab and is no longer in the Flownet CLI.` | the `gitlab` deploy target was removed | remove the target or turn it off (`enabled: false`); use `git push` in your own script if needed |
| `The target '<name>' has type: docker, which rendered legacy Docker/cloud templates ...` | the legacy `docker` deploy target was removed | replace with `type: image` (`what-to-use-instead-of-the-docker-deploy-target.md`) or turn it off (`enabled: false`) |
| `The target '<name>' has type: rust-warp, ...` (or `type: rust`) | the legacy `rust-warp` JS wrapper target was removed | use `features.cli.app` with `type: binary` or `type: image`, or `type: crates` for Rust nodes |
| the deploy stops and waits | it found no config file and asks for the token | answer, or write `.fnet/npm.fnet` |
| `The target '<name>' (atom) does not know which Atom to publish into, or as whom` | no `.fnet/atom.fnet` with both `ATOM_URL` and `ATOM_TOKEN`, and not both in the environment | write the file, or set both variables |
| `The token may not publish @scope/name into ...` | the token may not create there: a new scope asks more than a token bound to another scope has | make the scope in Atom first, or use a token that may |
| `... is there already, published ..., with another content than this build, and a version never changes` | the version beside the target is behind what the Atom holds, and what is there is not this build: a deploy from elsewhere, or a build of other files, another tag or another CLI (the same build sent again is accepted, since 1.38.0 also for a flow project) | set it to the highest version the message names |
| `The target '<name>' (atom) needs params.name` | no name, or one that is not `@scope/name` | write `params.name` |
| `The target '<name>' (npm) cannot publish a rust node` | `type: npm` packages a JavaScript build (`bun`/`node`) | remove or disable the `npm` target; use `type: crates`, `type: binary`, or `type: image` for Rust nodes |
| `The target '<name>' (crates) cannot publish to crates.io without a license` | crates.io requires `license` or `license-file` | set `license:` (e.g. `"MIT"`) in `fnode.yml` / target `params`, or add a `LICENSE` file in the project root |
| `The target '<name>' (crates) has no credentials for crates.io` | live `cargo publish` found no token in `.fnet/crates.fnet`, `CARGO_REGISTRY_TOKEN`, or `$CARGO_HOME/credentials.toml` | set `CARGO_REGISTRY_TOKEN` (in `.fnet/crates.fnet` under `env:` or in the shell), run `cargo login`, or set `dryRun: true` |
| `Could not pack the build (bun pm pack): ...` | the packer failed; its last lines follow | read them |
| the package has another name than the project | the name is `params.name` of the target | change it there |
| `package.json` shows a version that was not published | a deploy with `dryRun: true` left it | build again |
| `Couldnt publish to npm` | the registry refused: the token, the name or a version that exists | read the lines above the message |
| `Deployment project targets are deprecated` | the targets are the list of an older CLI, in a place the CLI does not rewrite | write them as a map, one key for each target (`where-are-the-deploy-targets-of-a-project.md`) |

## What it was checked with

The Flownet CLI 1.28.0 with Bun 1.4.5, in a node project made with `fnode create` and a flow
project made with `fnet create` (its target under `targets:` in `fnet.yml`). Every run had
`dryRun: true`: steps 1 and 2, the question for a missing config, several targets, a target
turned on by a tag and an unknown type were seen; the publishing itself (steps 3 and 4) is
described from the source. The order in which `.fnet/` folders are searched is that of
`@fnet/config`.

The atom target: the Flownet CLI on `main` after 1.36.0 with `@fnet/atom-registry` 0.1.1,
against an Atom run on the same machine (`fnetai/atom` at `7ef09d6`, `bun try/local.ts`). A
node project (`fnode deploy`) and a flow project (`fnet deploy`) were published, and each
version read back with its doc and its archive; a dry run, a deploy without an address, the
next version, and a version behind what the Atom holds were seen. The address and the token
came from the environment; the config file is read with `@fnet/config`, as for npm.

`runs` and `address` (the branch of 1.41.0, `@fnet/atom-registry` 0.1.2, against `fnetai/atom`
at `05f2aec` on the same machine): what was deployed and asked is in
`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`, "What it was tried with".

The same publish sent again (1.38.0, against the same Atom): a flow project was deployed, the
version beside its target was put back by hand, as after a lost answer, and the deploy was
run again: the same digest, `(it was there already, with the same content)`, and the version
written down. With one word of the flow changed and the version put back again, the deploy
stopped with the message of a number that is taken.

## Related

- `where-are-the-deploy-targets-of-a-project.md`
- `upload-a-page-to-a-google-cloud-storage-bucket.md`
- `what-is-the-workspace-folder-for.md`
- `what-is-core-and-what-are-layers.md`
