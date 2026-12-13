---
tags:
  - flownet
  - build
  - workspace
  - deploy
  - layers

summary: |
  Yes, since the Flownet CLI 1.38.0 also for a flow project: two builds of the same files with
  the same CLI give the same bytes in `dist/`, and the same archive when packed. Before, a flow
  build gave every step a new random id each time, so no two builds were alike. A registry that
  names an archive by its digest (the registry of an Atom) can so tell the same publish sent
  again from another content.

queries:
  # Questions
  - "Is a Flownet build reproducible?"
  - "Does the same project build to the same bytes twice?"
  - "Why does dist change when I build again without changing anything?"
  - "Why do two builds of the same flow differ?"
  - "What is Block.TypeId in the generated code?"
  - "What is Workflow.TypeId?"
  - "Why does the digest of my package change on every build?"
  - "Can I publish the same version of a flow again after a lost answer?"
  - "Are the source maps the same in two builds?"

  # Noun/keyword phrases
  - "Reproducible build"
  - "Deterministic build"
  - "Same bytes"
  - "TypeId"
  - "ParentTypeId"
  - "Archive digest sha256"
  - "chunk names change on every build"

  # Imperative/task forms
  - "Compare two builds of a flow project"
  - "Check that a build is the same as the published one"
  - "Diff the dist of two builds"

  # Symptoms
  - "The diff of two builds shows only ids"
  - "chunk-xxxx.js has another name after each build"
  - "version.exists on a second deploy of the same build"
---

# Does the same project build to the same bytes?

Yes. Build the same files twice with the same CLI and `dist/` holds the same bytes, and
`bun pm pack` or `npm pack` of the workspace gives the same archive.

| Project | Since |
| --- | --- |
| a node project | always |
| a flow project | the Flownet CLI 1.38.0 (fnetai/cli#150) |

## What changed for a flow

The code a build writes gives every step and every flow an id:

```js
Block.TypeId = "89fe5834-7be5-84e1-0a19-190729efac7b";
Block.ParentTypeId = "0e99ea6b-8ef9-2ad9-5477-5f7512d3f43f";
```

A step asks with it whether the step to go on with is one of its own. Nothing else reads it:
it is not part of what a flow takes or gives, and it is not kept between runs.

Before 1.38.0 each id was a new random UUID on every build. So every file of a flow build
differed from the build before it, and with the bun runtime the names of the chunks too
(`chunk-<hash>.js` is named by its content). Now an id follows from the name of the project and
the place of the step in the flows (`B_4_0_switch`: the first step of the flow numbered 4, a
switch; the name of its file too): the same flows give the same ids.

## What a build still follows

The bytes are those of the same input. Another input gives another build:

- the flows and the files of `src/`, and the project file;
- the tags of the build (`--ftag`), and `--dev`;
- the version of the CLI (the templates), and of bun or rollup;
- for what is bundled (the page in `dist/app`): the versions of the packages that were
  installed.

Moving a step, or turning one off (`enabled: false`), changes the ids of the steps after it
in its list, as it changes the names of their files.

## Where it matters

- **A registry that names an archive by its digest.** The `atom` target publishes a version
  with the archive of the build. When the answer of a publish is lost and the deploy is run
  again, the second build is the same content, and the Atom answers with the version that is
  there (`reference/deploy.md`, "The atom target").
- **Reading a change.** The diff of two builds shows what changed, not ids.
- **Checking a published package** against a build of its source.

## What it was checked with

Two builds one after the other, on one machine: `@fnet/atom-registry` (bun runtime, 9 flows, 42
ids: all files of `dist/`, of the generated `src/` and the packed archive the same; no id
twice), and a flow project with the node runtime (rollup: `esm` and `cjs`, the same). Not
checked: two machines, or two operating systems.

With the CLI 1.42.0, which lets a bun build say whether it writes source maps
(`say-whether-a-build-writes-source-maps.md`), two builds gave the same `dist/` again with each
value: a node of one function with nothing said, `true`, `false`, `none`, `linked`, `external`
and `inline`, and a flow with three form steps with `none` and `linked`. A `linked` output ends
with the same `//# sourceMappingURL=index.js.map` line each time.

## Related

- `what-is-the-workspace-folder.md`
- `publish-a-project-into-an-atom.md`
- `say-whether-a-build-writes-source-maps.md`
- `reference/flows.md`, "Build, run and use"
