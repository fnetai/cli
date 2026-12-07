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
  `import.meta.url`. It works with the node runtime; with `runtime.type: bun` nothing is
  copied today.

queries:
  # Questions
  - "How do I ship files that are not code with a Flownet node?"
  - "How does a node carry SQL files or templates in its npm package?"
  - "How do I copy a folder into dist during fnode build?"
  - "How does the built code find a file that came with the package?"
  - "Why is my folder not in dist after fnode build?"
  - "Does features.copy work with the bun runtime?"
  - "What happened to copy_options?"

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
        - src: ../queries     # the queries folder of the project
          dest: dist          # becomes dist/queries
```

| Key | Says |
| --- | --- |
| `src` | what is copied: a file, a folder or a pattern. The build runs in `.workspace/`, so a path of the project starts with `../` |
| `dest` | where it goes, from `.workspace/`. Put it under `dist`: the package publishes `dist/*` |

After `fnode build`:

```
.workspace/dist/
  default/esm/index.js
  cli/esm/index.js
  queries/
    01-setup.sql
    ...
```

The options are those of `rollup-plugin-copy`; the build adds the plugin when the feature is
on.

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

- **Node runtime only.** With `s::runtime.type: bun` the copy feature is not applied: the
  build succeeds, `dist/` has the code and nothing else, and no message says so.

## The older way of writing it

Projects made for an older CLI wrote the switch and the options side by side:

```yaml
features:
  copy: true
  copy_options:
    targets:
      - src: ../queries
        dest: dist
```

This is read as well. When both are given, `features.copy.options` is used and
`copy_options` is not: the two lists of targets are not mixed.

For a while it was not: from 0.58.5 up to 1.28.0, `copy_options` was ignored, and a project
that used it built without its files.

## Related

- `upgrade-a-node-project-written-for-an-older-cli.md`
- `what-is-the-workspace-folder-for.md`
- `what-is-in-the-readme-of-a-published-package.md`
