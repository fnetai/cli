---
tags:
  - flownet
  - project
  - deploy
  - targets
  - publish

summary: |
  The deploy targets of a project say where it is published and hold the version of each
  target. They stand under `targets:` in the project file (`fnet.yml`, `fnode.yml`), or in
  `fnet/targets.yaml`. A deploy writes the new version back to where the target stands.

queries:
  # Questions
  - "Where are the deploy targets of a Flownet project?"
  - "Where do I say where a project is published?"
  - "Can the targets be in fnet.yml instead of fnet/targets.yaml?"
  - "Which file does fnet deploy write the new version to?"
  - "What is fnet/targets.yaml?"
  - "What happens when a project has targets in the project file and in fnet/targets.yaml?"

  # Noun/keyword phrases
  - "targets: in fnet.yml"
  - "targets: in fnode.yml"
  - "fnet/targets.yaml"
  - "targets: g::file://"
  - "npm-default target"
  - "deploy targets"

  # Imperative/task forms
  - "Keep the deploy targets in the project file"
  - "Move the targets out of the fnet folder"
  - "Turn a deploy target on"

  # Symptoms
  - "fnet deploy builds but publishes nothing"
  - "The new version of a target was not written to fnet.yml"
  - "Warning: targets: in fnet.yml is not read"
  - "Does fnet deploy reformat my fnet.yml?"
  - "Deployment project targets are deprecated"
  - "node.devops.yaml"
---

# Where are the deploy targets of a project?

A target says where `fnode deploy` or `fnet deploy` publishes the project, and holds the
version it published last. The targets are looked for in two places; the first that has them
is used.

| Order | Where | Who has it |
| --- | --- | --- |
| 1 | `targets:` in the project file | a flow project made by `fnet create` |
| 2 | `fnet/targets.yaml` | a node project made by `fnode create`, and flow projects made before 1.28.0 |

Both places work in both kinds of project.

## In the project file

```yaml
# fnet.yml
name: hello-flow

flows: g::file://./src/index.yml

targets:
  npm-default:
    type: npm
    enabled: false        # a deploy skips a target that is not enabled
    version: "0.1.0"      # the deploy writes the next version here
    params:
      name: "@fnet/hello-flow"
```

Each key under `targets:` is one target. A new project has `npm-default` with
`enabled: false`, so `fnet deploy` builds and publishes nothing until you turn it on.

## In a file of their own

```yaml
# fnet/targets.yaml
npm-default:
  type: npm
  enabled: false
  version: "0.1.0"
  params:
    name: "@fnet/hello"
```

The file holds the targets directly, without a `targets:` key above them. To keep such a file
somewhere else, name it in the project file:

```yaml
# fnet.yml
targets: g::file://./deploy/targets.yml
```

When the targets are one part of a larger file, add the path to them after `#`:
`targets: g::file://./deploy/all.yml#/targets`.

## Where the new version is written

A deploy raises the version of the target it published and writes it back to the place the
target was read from: the project file, the file named with `g::file://`, or
`fnet/targets.yaml`. A deploy does not reformat the file: only the version changes, and
the rest of `fnet.yml` (or of the targets file) stays as it is, character for character,
with its comments, blank lines and long lines.

One case is different: a target that had no `version` key gets one, and then the file is
written again as a whole. Its content and its comments stay; blank lines and the spaces
before comments are made even.

## What is not read, or not written back

- `targets:` must be a map with one key for each target, or `g::file://` with the path of a
  file that holds that map. A list or a plain text under the key is not read, and the CLI
  says so: `Warning: targets: in fnet.yml is not read`. An empty map (`targets: {}`) has no
  targets, so `fnet/targets.yaml` is read.
- A new version is written only to a target that stands in the file under a plain key, as
  it was read. A target set under a tag (`t::dev::targets:`, or `t::dev::npm-dev:` as the
  key of one target) is read and deployed, but its version is not written: the deploy says
  `the new version of npm-dev was not written` and leaves the file as it is. Change the
  version by hand. A plain target of the same name is not touched.

## A list from an older CLI

Older projects kept the targets as a list, in `node.devops.yaml`:

```yaml
targets:
  - name: npm
    enabled: true
    params:
      name: "@fnet/hello"
      version: 0.1.4
```

The CLI moves that file to `fnet/targets.yaml` and writes the list again as the map above:
the `name` of an item becomes the key and the `type` of its target, and the version comes
out of `params`. It says so once (`Migrated fnet/targets.yaml: ...`). Up to 1.28.0 the file
was moved and the list stayed; a deploy then stopped with
`Deployment project targets are deprecated`. See
`upgrade-a-node-project-written-for-an-older-cli.md`.

## Before 1.28.0

Only `fnet/targets.yaml` was read; a `targets:` key in the project file was ignored
(fnetai/cli#10). A deploy wrote the whole file again: the content stayed, but long lines
were folded and the spacing changed. Now only the version changes (see "Where the new
version is written").

## Related

- What a deploy does with a target: `reference/deploy.md`
- `upgrade-a-node-project-written-for-an-older-cli.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `which-files-of-a-flownet-project-do-i-write.md`
- `what-does-create-write-into-a-new-project.md`
