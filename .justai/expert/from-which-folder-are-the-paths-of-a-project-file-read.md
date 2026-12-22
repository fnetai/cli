---
tags:
  - flownet
  - project
  - paths
  - workspace
  - copy
  - dependencies

summary: |
  Paths in `fnode.yml` and `fnet.yml` are read from the project root, the folder of that file:
  `copy: src: assets`, `version: file:packages/two`, `path: crates/one`, `entry:`, `flows:`.
  Since 1.72.0 this holds for `copy:` and `dependencies:` too; before, they counted from
  `.workspace/` and were written with a leading `../`. The old form still works with a warning,
  and `fnode migrate` / `fnet migrate` rewrite it. Two things count from `.workspace/`: where
  copied files go (`dest`), and the paths a running program opens.

queries:
  # Questions
  - "From which folder are the paths of a project file read?"
  - "Which paths in fnode.yml are relative to .workspace and which to the project root?"
  - "Do I write ../ in front of a path in fnode.yml?"
  - "Is copy src relative to the project root?"
  - "How do I depend on a package in a folder of my project?"
  - "How do I write a file: dependency in fnode.yml?"
  - "How do I name a local Rust crate with path: in fnode.yml?"
  - "What does fnode migrate change in my paths?"
  - "Why does the build say that a path counts from the workspace folder?"

  # Noun/keyword phrases
  - "relative path in fnode.yml"
  - "project root paths"
  - "copy src path"
  - "file: dependency path"
  - "path: crate dependency"

  # Imperative/task forms
  - "Write a path in a project file"
  - "Change ../ paths to the project root"
  - "Use a local package in a Flownet project"

  # Symptoms
  - "Warning: copy: counts from the workspace folder. Write it from the project root"
  - "Warning: dependencies: counts from the workspace folder"
  - "Warning: copy: nothing is at"
---

# From which folder are the paths of a project file read?

From the project root: the folder that holds `fnode.yml` or `fnet.yml`.

```yaml
# fnode.yml
features:
  copy:
    options:
      targets:
        - src: assets                      # <project>/assets
          dest: dist
dependencies:
  - package: "@acme/two"
    version: file:packages/two             # <project>/packages/two
```

```yaml
# a Rust project
dependencies:
  one: { path: crates/one }                # <project>/crates/one
```

| Written in the project file | Read from |
| --- | --- |
| `copy:` `src` | the project root |
| `dependencies:` `version: file:…`, `link:./…`, `./…` | the project root (`link:<name>` is a package you registered with `bun link`) |
| `dependencies:` `path:` (Rust crates) | the project root |
| `entry:`, `flows:`, `main:` | the project root |
| `g::file://./…` | the file it is written in |
| `copy:` `dest` | `.workspace/`, so `dist` is what the package publishes |

A folder beside the project is `../sibling`, as you expect.

## What is found in `.workspace/`

- **`node_modules/…` and `dist/…` in `copy:`** name what the build installs and writes.
- **A file the build writes**, such as `src/app/index.html`, when the project has none at that path.

A pattern that takes files out again counts from the project root as well
(`src: ['assets/*', '!assets/draft.md']`); one that starts with `!**/` takes them out wherever they
come from.

## Paths a running program opens

They are not paths of the project file. A program runs in `.workspace/`, so in your code, in the
arguments of `fnode cli` and in `watch:` a file beside `fnode.yml` is `../file`
(`what-is-the-workspace-folder-for.md`).

## Up to 1.71.0

`copy:` and `dependencies:` were read from `.workspace/`, so a folder of the project was written
`../assets`. The build still takes that form, with the same result, and says how to write it now:

```text
Warning: copy: "../assets" counts from the workspace folder. Write it from the project root: "assets" (fnode migrate does it). A later version will not take the old form.
```

`fnode migrate` (`fnet migrate` in a flow project) rewrites these paths in the project file and
leaves everything else in it as it is; `--dry-run` only shows them. It names, and leaves to you:

- a path that would name something else from the project root: the project's own `dist/` or
  `node_modules/` in `copy:`, or a folder beside the project when the project has one of the same
  name. Give what it names another place or name;
- a value with a YAML anchor, because it is read in other places too.

A list kept in a file of its own (`dependencies: g::file://./fnet/dependencies.yaml`) is not
rewritten; the warning of the build says what to write there.

When `../assets` names both a folder of the project and one beside it, the old meaning counts.

**What reads another file than before, without the `../`:** `copy: src: package.json`,
`tsconfig.json`, `src` or `src/app/…`, when the project has one of its own. It was the file the
build writes, and is now the project's; the build says so. A pattern that starts with a wildcard
(`*.json`) looked in `.workspace/` and now looks in the project root.

## Related

- `ship-files-that-are-not-code-with-the-build.md`: everything `copy:` can say
- `move-a-project-from-the-node-runtime-to-bun.md`: the other part of `migrate`
- `what-is-the-workspace-folder-for.md`: why the build works in a folder of its own
