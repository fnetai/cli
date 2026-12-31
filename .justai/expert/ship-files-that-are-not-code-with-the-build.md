---
tags:
  - flownet
  - node
  - build
  - copy
  - assets
  - package

summary: |
  A node that needs files that are not code (SQL files, templates, a seed file) names them
  under `features.copy.options.targets` in `fnode.yml`. The build copies them into `dist/`,
  the published package carries `dist/`, and the code finds them next to itself with
  `import.meta.url`. The node and the bun runtime copy the same files; where they differ
  is in what they say about a target they cannot copy.

queries:
  # Questions
  - "How do I ship files that are not code with a Flownet node?"
  - "How does a node carry SQL files or templates in its npm package?"
  - "How do I copy a folder into dist during fnode build?"
  - "How does the built code find a file that came with the package?"
  - "Why is my folder not in dist after fnode build?"
  - "Does features.copy work with the bun runtime?"
  - "Why does my app have no index.html when I copy files of my own?"
  - "What happened to copy_options?"
  - "How do I exclude a file from a copied folder?"
  - "Why is my excluded file still in dist?"

  # Noun/keyword phrases
  - "features.copy.options.targets"
  - "copy_options"
  - "copy: true"
  - "rollup-plugin-copy"
  - "assets in dist"
  - "files of a package that are not code"

  # Imperative/task forms
  - "Copy a folder into the build"
  - "Ship SQL files with a node"
  - "Put a data file into the npm package of a node"
  - "Read a file that sits next to the built code"

  # Symptoms
  - "The build succeeds but the folder is missing in dist"
  - "ENOENT for a file of the package after it was installed"
  - "copy: true copies nothing"
  - "dist/app/esm has index.js but no index.html"
  - "Warning: copy: nothing is at"
  - "Warning: copy: counts from the workspace folder"
  - "Warning: copy: is not applied by the bun runtime"
---

# Ship files that are not code with the build

A node is not always code alone. One that sets up a database carries SQL files; one that
renders text carries templates. They are written in the project, and the build puts them
where the built code and the published package have them.

## Say what is copied

```yaml
# fnode.yml
name: db-setup

features:
  copy:
    options:
      targets:
        - src: queries        # the queries folder of the project
          dest: dist          # becomes dist/queries
```

| Key | Says |
| --- | --- |
| `src` | what is copied: a file, a folder or a pattern, from the project root. `node_modules/…` and `dist/…`, and files the build writes, are found in `.workspace/<name>/` |
| `dest` | where it goes, from `.workspace/<name>/`. Put it under `dist`: the package publishes `dist/*` |

After `fnode build`:

```
.workspace/bun/dist/
  default/esm/index.js
  cli/esm/index.js
  queries/
    01-setup.sql
    ...
```

A target can also say:

```yaml
targets:
  - src: static/*             # a pattern: every file and folder in static
    dest: dist/static
  - src: single.txt
    dest: dist
    rename: renamed.txt       # another name in dest
  - src: [pub, docs]          # several at once
    dest: dist/two
```

What `src` names is copied into `dest` under its own name; a folder goes with all that is
in it. A pattern does not match names that start with a dot unless the target says
`dot: true`, and an item of `src` that starts with `!` takes what it matches out again
— both for wildcard matches and for files inside a copied folder — in every Bun and Rust
build (nodes and flows, with or without a browser page). Patterns are matched relative to
the copy working folder, so a project opened through a symlink, junction, or short path
name matches the same way (`src: ['./assets', '!./assets/no.txt', '!assets/sub/*']`).

The Bun build copies the targets itself after the outputs are built.

## Leave a file out of a copied folder (`!`)

Add a `!` entry after the folder or wildcard in `src`:

```yaml
targets:
  - src: ["./assets", "!./assets/.env", "!assets/sub/*"]
    dest: ./dist/copied
```

Every Bun and Rust build (nodes and flows, with or without a browser page) honours `!` inside a
copied folder, matching paths relative to the copy working folder.

Up to 1.77.0, a Bun project **without** a page copied the excluded file all the same (and on a
page build, a working folder spelled differently from its real path could miss the exclusion too).
If you excluded a secret in such a project on an earlier version, check `dist/` and rebuild.

A project with an app page copies `index.html` (and any `features.app.icon` file,
`give-the-page-of-a-project-an-icon.md`) into the app folder before running the targets of the project.

## Find the files from the code

The built file is two folders below `dist/`, and so is the built program
(`dist/default/esm/index.js`, `dist/cli/esm/index.js`). From either, the copied folder is two
steps up:

```js
import path from 'node:path';
import { URL } from 'node:url';

const here = new URL('.', import.meta.url).pathname;
const queries = path.resolve(here, '../../queries');
```

The same line works in the workspace and in the installed package, because both have the
same `dist/`.

## Limits

- **Under the bun runtime a target is `src`, `dest`, `rename` (a text) and `dot`.**
  `transform` in a target, and the options beside `targets` (`flatten`, `hook`, `verbose`
  and the others of `rollup-plugin-copy`), are not applied there, and the build says so
  for each one it meets: `Warning: copy: the option "flatten" is not applied by the bun runtime`.
- **A `src` that names nothing.** The build says `Warning: copy: nothing is at <src>`.
- **A target that is not whole** (a text, or without `src` or `dest`). The build leaves it out and says
  `Warning: copy: a target needs src and dest and is not copied`.
- **`targets` written as one map**, without the dash of a list, is not read; both builds
  say `Warning: copy: targets is not a list and is not read`.

## The older way of writing it

Projects made for an older CLI wrote the switch and the options side by side:

```yaml
features:
  copy: true
  copy_options:
    targets:
      - src: queries
        dest: dist
```

This is read as well. When both are given, `features.copy.options` is used and
`copy_options` is not: the two lists of targets are not mixed.

For a while it was not: from 0.58.5 up to 1.28.0, `copy_options` was ignored, and a project
that used it built without its files.

## Up to 1.71.0

`src` was read from `.workspace/`, so a path of the project was written `../queries`. That
old form is now a hard error naming the new form and `fnode migrate` / `fnet migrate`
(`from-which-folder-are-the-paths-of-a-project-file-read.md`).

## Up to 1.28.0

- With the bun runtime nothing was copied, and no message said so (fnetai/cli#84).
- In a project with an app page, the first target of the project took the place of the
  app's `index.html`: the app was built without its page (fnetai/cli#86). A project that
  worked around it by copying the page itself keeps working.

## Rust runtime

On Rust `fnode` and `fnet` builds, `features.copy.options.targets` runs the same build-time copy step (`src`, globs, `!` negations, `dot`, `rename`). The copied files lie **beside the program in the workspace** (under `.workspace/<name>/<dest>`) — they are **not** embedded inside the compiled Rust binary (except page assets below). Unsupported target options such as `transform` warn and are skipped, matching Bun.

## Page assets (`features.cli.app.enabled: true`)

On both Bun and Rust, a target whose `dest` is inside the page folder (`./dist/app/esm/…`) is embedded inside the compiled program when `features.cli.app.enabled: true`, and `--cli-mode app` serves it:

```yaml
features:
  copy:
    enabled: true
    options:
      targets:
        - src: ./assets/logo.txt
          dest: ./dist/app/esm/pics
  cli:
    app:
      enabled: true
```

That serves `/pics/logo.txt` directly from the program on both runtimes (with no loose file needed beside it). See `give-a-program-a-browser-page.md`.

## Related

- `upgrade-a-node-project-written-for-an-older-cli.md`
- `what-is-the-workspace-folder-for.md`
- `what-is-in-the-readme-of-a-published-package.md`
