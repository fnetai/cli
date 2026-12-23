---
tags:
  - flownet
  - project
  - paths
  - workspace
  - copy
  - dependencies

summary: |
  Paths in `fnode.yml` and `fnet.yml` — including `copy:` `src`, `dependencies:` `file:`/`link:`/`path:`,
  and `play` `write.file` (whether the file exists yet or not) — are read from the project root.
  An old `../x` path counted from the flat `.workspace/` is now a hard error naming the new form
  and `migrate`. A `../x` existing both beside and inside the project takes the one beside with a
  one-line notice. Paths a running program opens (and `watch:`) count from `.workspace/<name>/`
  (`../../file` is beside `fnode.yml`).

queries:
  # Questions
  - "From which folder are the paths of a project file read?"
  - "Which paths in fnode.yml are relative to .workspace and which to the project root?"
  - "Do I write ../ in front of a path in fnode.yml?"
  - "Is copy src relative to the project root?"
  - "Is play write relative to the project root?"
  - "How do I depend on a package in a folder of my project?"
  - "How do I write a file: dependency in fnode.yml?"
  - "How do I name a local Rust crate with path: in fnode.yml?"
  - "What does fnode migrate change in my paths?"
  - "Why does the build say that a path counts from the old flat workspace folder?"

  # Noun/keyword phrases
  - "relative path in fnode.yml"
  - "project root paths"
  - "copy src path"
  - "file: dependency path"
  - "path: crate dependency"
  - "play write file path"

  # Imperative/task forms
  - "Write a path in a project file"
  - "Change ../ paths to the project root"
  - "Use a local package in a Flownet project"

  # Symptoms
  - "counts from the old flat workspace folder"
  - "points to a .workspace/ umbrella folder with no package.json"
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
| `play` `write: { file: ... }` | the project root (always, whether the file exists yet or not) |
| `dependencies:` `version: file:…`, `link:./…`, `./…` | the project root (`link:<name>` is a package you registered with `bun link`) |
| `dependencies:` `path:` (Rust crates) | the project root |
| `entry:`, `flows:`, `main:` | the project root |
| `g::file://./…` | the file it is written in |
| `copy:` `dest` | `.workspace/<name>/`, so `dist` is what the package publishes |

A folder beside the project is `../sibling`, as you expect.

## What is found in `.workspace/<name>/`

- **`node_modules/…` and `dist/…` in `copy:`** name what the build installs and writes.
- **A file the build writes**, such as `src/app/index.html`, when the project has none at that path.

A pattern that takes files out again counts from the project root as well
(`src: ['assets/*', '!assets/draft.md']`); one that starts with `!**/` takes them out wherever they
come from.

## Dependencies pointing to another project's `.workspace`

A `file:`, `link:`, or Cargo `path:` pointing to another project's bare `.workspace/` umbrella
folder (with no `package.json` or `Cargo.toml` directly inside it) stops with an error naming
the workspaces found there (`bun (bun)`, `rust (rust)`, etc.). Point to a specific workspace
such as `../other/.workspace/bun`.

## Paths a running program opens

They are not paths of the project file. A program runs in `.workspace/<name>/` (two levels
below the project root), so in your code, in the arguments of `fnode cli`, in `fnode bun …`
(`fnode bun test ../../tests`), and in MCP resource `watch:` a file beside `fnode.yml` is
`../../file` (`what-is-the-workspace-folder-for.md`). `watch:` warns on a leading `../`.

## Old flat-workspace `../` paths are errors

`../assets` (counted from the old flat `.workspace/`, missing beside the project and found
inside it) now stops the build with an error naming the new form and `migrate`:

```text
copy: "../assets" counts from the old flat workspace folder, not the project root. Write it from the project root: "assets" (run 'fnode migrate' to rewrite it).
```

For `play` `write: { file: ../notes/today.md }`, even when `notes/` does not exist yet beside
the project, the build stops rather than writing outside the project.

When a `../x` path exists **both** beside the project and inside it, the one beside the project
is taken with a one-line notice naming both; `migrate` lists it without rewriting it.

`fnode migrate` (`fnet migrate` in a flow project) rewrites old paths in the project file (and
in inline or standalone `$play` / `$meta.play` `write.file` entries), leaves comments and order
intact, and prints a read-only list of:

- flat `.workspace/<entry>` references in scripts, tests, workflows, `package.json`,
  `tsconfig*.json`, `.vscode/*.json`, and Dockerfiles;
- single-level quoted `../x` paths in `src/` (suggesting `../../x`, skipping imports, `require`,
  `import.meta`, `__dirname`, comments, and Rust `include_str!`/`#[path]`);
- `commands:` entries using removed `fnode node`/`npm`/`npx`, `fnode bun test` globs/paths, or
  single-level `../x` in workspace commands (`fnode bun test ../../tests`).

`migrate` never edits your source code or `commands:`.

**What reads another file than before, without the `../`:** `copy: src: package.json`,
`tsconfig.json`, `src` or `src/app/…`, when the project has one of its own. It was the file the
build writes, and is now the project's; the build says so. A pattern that starts with a wildcard
(`*.json`) looked in `.workspace/` and now looks in the project root.

## Related

- `ship-files-that-are-not-code-with-the-build.md`: everything `copy:` can say
- `how-do-i-run-the-tests-of-my-project.md`: `fnode bun test ../../tests`
- `move-a-project-from-the-node-runtime-to-bun.md`: the other part of `migrate`
- `what-is-the-workspace-folder-for.md`: why the build works in a folder of its own
