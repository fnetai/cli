---
tags:
  - flownet
  - node
  - project
  - upgrade
  - migration
  - legacy

summary: |
  A node project written for an older Flownet CLI has `node.yaml` and `node.devops.yaml`.
  The first command of today's CLI moves both to today's names and rewrites the old list of
  targets as the map a deploy reads. What stays for you: pin the dependencies to the ranges
  of the published package, check the name the program is installed under, and compare the
  build with the package that is published.

queries:
  # Questions
  - "How do I upgrade an old Flownet node project to today's layout?"
  - "What does the CLI do with node.yaml and node.devops.yaml?"
  - "Is node.yaml still read?"
  - "What became of node.devops.yaml?"
  - "Why did my old project build but the program crash at start?"
  - "Why does the build pick a newer major version of a dependency?"
  - "What is readme.fnet.md?"
  - "How do I keep the bin name of a published package after an upgrade?"

  # Noun/keyword phrases
  - "node.yaml"
  - "node.devops.yaml"
  - "readme.fnet.md"
  - "targets list with name and params.version"
  - "Migrated node.yaml to fnode.yml"
  - "Migrated fnet/targets.yaml"
  - "legacy node project"
  - "features.cli.bin"
  - "npm::bin"

  # Imperative/task forms
  - "Upgrade a node project written for an older CLI"
  - "Move a project from node.yaml to fnode.yml"
  - "Pin the dependencies of a node project"
  - "Compare a build with the published package"

  # Symptoms
  - "Deployment project targets are deprecated"
  - "Missing 'default' export in module after an upgrade"
  - "The package lost one of its bin names"
  - "fnode deploy does nothing in an old project"
---

# Upgrade a node project written for an older CLI

An older project looks like this:

```
node.yaml            # the project file
node.devops.yaml     # where it is published, as a list
readme.fnet.md       # a guide the old CLI wrote
src/  cli/  ...
```

Work on a branch. Nothing here publishes; the last step is a build and a look at it.

## What the CLI does by itself

Run any command in the project, `fnode build` for one. The CLI says what it moved:

```
Migrated node.yaml to fnode.yml in /path/to/project
Migrated fnet/targets.yaml: the list under targets: is now one key for each target (npm), as a deploy reads them.
```

| Before | After |
| --- | --- |
| `node.yaml` (or `fnode.yaml`) | `fnode.yml`, the content as it was |
| `node.devops.yaml` | `fnet/targets.yaml` |
| a list under `targets:` | one key for each target |

The list of an older CLI named the kind of target in `name` and kept the version in
`params`. A deploy reads a map: the key is the name of the target, `type` its kind, and the
version stands beside `params`.

```yaml
# node.devops.yaml, before         # fnet/targets.yaml, after
targets:                           npm:
  - name: npm                        type: npm
    enabled: true                    enabled: true
    params:                          version: 0.1.47
      name: "@fnet/db-setup"         params:
      version: 0.1.47                  name: "@fnet/db-setup"
```

Two targets of one kind get `npm` and `npm-2`. Comments stay (a target that is commented
out too), and so does a version under a
tag (`t::prod::version`), which moves out of `params` with its key.

A file is left as it is when it is already a map, when it holds anything besides that list,
when it uses an anchor or an alias, or when one of its items has another shape: no `params`
of its own (the still older `deploy: { params }`) or a `type` beside its `name`. A deploy then stops with `Deployment project targets are deprecated`, and the
targets are written as a map by hand (`where-are-the-deploy-targets-of-a-project.md`).

In the project file, `copy: true` with `copy_options:` is read as it was written
(`ship-files-that-are-not-code-with-the-build.md`).

## What you do

### 1. Pin the dependencies

The build adds every package the code imports. One that the project file does not name is
taken at its newest version, and a package may have changed since the project was written:
a build that succeeds can give a program that stops at its first import.

```
SyntaxError: Missing 'default' export in module '.../js-yaml/dist/js-yaml.mjs'
```

Ask the registry what the published package was built with, and write those ranges into the
project file:

```bash
npm view @fnet/db-setup@0.1.47 dependencies
```

```yaml
# fnode.yml
dependencies:
  - package: js-yaml
    version: ^4.1
  - package: knex
    version: ^3.1
```

A package named there keeps its range; the others are still added by the build.

### 2. Check the name of the program

The program of a node is installed under `features.cli.bin`; without it, under the name of
the project. An `npm::bin` line in the project file is not read. The npm target can say a
name of its own for the published package (`params.bin`).

```yaml
# fnode.yml
features:
  cli:
    bin: fnet-db-setup
```

An older CLI published two names at once, the name of the project and `params.bin`. For an
`npm` target, `params.bin` can be one name or a list of unique non-empty names that all point
to the same program (`bin: [fnet-db-setup, db-setup]`). Look at who calls the program before you
choose:

```bash
npm view @fnet/db-setup@0.1.47 bin
```

### 3. Build and compare

```bash
fnode build
fnode cli --help
```

Then look at `.workspace/bun/package.json` (name, bin, dependencies) and at `.workspace/bun/dist/`
beside what `npm view` showed. Files that are not code must be in `dist/` too.

To see what a deploy would publish without publishing, set `dryRun: true` on the target
(`reference/deploy.md`).

## Worth doing while you are there

- **`input:`** A program without it takes any argument and `--help` shows an empty schema.
  With the arguments described under `input:` in the project file, `--help` lists them. Kept
  in a file of its own (`input: g::file://./fnet/input.yaml`), the schema is also printed at
  the end of the readme of the package and published with it. An argument made of digits
  only is read as a number, so leave `type: string` off a value that can be all digits (a
  password, a database name): it would be refused.
- **`commands:`** What an editor launch configuration or a note in a readme ran becomes a
  command of the project, run with `frun <name>`. `fnode cli` runs in the workspace, so a
  path of the project starts with `../`.
- **`readme.md`** The build puts it into the published package. `readme.fnet.md` was
  written by the old CLI and is not read or written any more.

## Related

- `import-a-file-from-the-dist-of-a-package.md`: a node for a page that imports the CSS of
  another package
- `where-are-the-deploy-targets-of-a-project.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `update-the-files-of-an-existing-project.md`
- `reference/deploy.md`
