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
  - "No deployer found for type"
  - "which published to the earlier Atom and is no longer in the Flownet CLI"
  - "type: fnet-package"
  - "type: fnet-node"
  - "type: fnet-flow"
  - "type: red"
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
| `params` | what this type needs. For `npm`: `name`, the name of the package, and `bin`, the name of its command |
| `config` | the name of the file that holds the credentials (default for `npm`: `npm`) |
| `dryRun` | `true`: do everything but the publishing |

## What the npm target does

With the target above, in `.workspace/`, in this order:

1. `package.json` gets the name of the target (`@fnet/hello`, not the name of the project),
   the next patch of its version (`0.1.1`), and `bin` (`{ "hello": "dist/cli/esm/index.js" }`).
   Its scripts are replaced.
2. The credentials are read (see below) and written to `.npmrc`.
3. The package is published: `bun publish --access public`, or `npm publish` where there is
   no Bun. The files of the package are `dist/*`, `fnet/input.yaml` and `fnet/output.yaml`.
4. `package.json` is put back as the build wrote it, and the new version is written to the
   target.

So the name and the version of what is published come from the target, not from the project
file and not from `package.json`: the folder `.workspace/` is generated and can be thrown
away, and the target is what lasts.

## Where the credentials come from

The npm target reads a config file named after `config:` (`npm` when the key is not there):
`npm.fnet` in a `.fnet/` folder. It is looked for in the project, then in the folders above
it, then in the home folder (`~/.fnet/npm.fnet`), so one file can serve every project. Its
content:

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

`fnode deploy` then does steps 1 and 2 and stops: nothing is published, and the version of
the target stays `0.1.0`. `.workspace/package.json` shows what would be published
(`@fnet/hello`, `0.1.1`). It stays as the deploy left it until the next build.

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

## The other types

The CLI has a deployer for these types: `npm`, `pypi`, `rust`, `docker`, `gcs`, `gitlab`,
`nextjs`, `electron`, `webos`, `ios` and `macos`. Only `npm` was run for this document; the
others are named from the source (`src/builder/deploy/`).

A type the CLI does not know is passed over, and the deploy goes on:
`No deployer found for type: nowhere`.

## The types that are gone: the earlier Atom, and `red`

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
publish a package, use type: npm.
```

A target of such a type that is off (`enabled: false`, or on only with a tag that is not
given) changes nothing. The new Atom (`fnetai/atom`) gets a target type of its own when its
registry is there; it is not one of these.

`red` (a Node-RED flow) is gone too, since 1.37.0. It could not run: the templates it read
were never in the CLI (fnetai/cli#141). A deploy with it turned on stops the same way:

```text
The target 'flow' has type: red, which is no longer in the Flownet CLI (since 1.37.0): it
deployed a Node-RED flow and could not run. Remove the target or turn it off (enabled: false).
```

## Symptoms

| Symptom | Cause | Do |
| --- | --- | --- |
| the deploy builds, says `Deploying.` and publishes nothing | no target has `enabled: true` | turn one on |
| `No deployer found for type: <type>` | the type is not one of the list above | correct `type:` |
| `The target '<name>' has type: fnet-package, which published to the earlier Atom ...` | the type was removed in 1.36.0 (`lib`, `fnet-package`, `fnet-node`, `fnet-flow`, `fnet-form`) | remove the target or turn it off; publish with `type: npm` |
| `The target '<name>' has type: red, which is no longer in the Flownet CLI ...` | the type was removed in 1.37.0; it could not run | remove the target or turn it off |
| the deploy stops and waits | it found no config file and asks for the token | answer, or write `.fnet/npm.fnet` |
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

## Related

- `where-are-the-deploy-targets-of-a-project.md`
- `what-is-the-workspace-folder-for.md`
- `what-is-core-and-what-are-layers.md`
