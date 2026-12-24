---
tags:
  - flownet
  - workspace
  - layers
  - build

summary: |
  Yes. Nothing in `.workspace/` is an original: every file there is generated from the files
  you write, and `fnode build` or `fnet build` writes it again. The build itself clears most
  of the folder each time it runs. A delete costs only the time of the next build.

queries:
  # Questions
  - "Is it safe to delete .workspace?"
  - "Can I delete .workspace?"
  - "Why is deleting the .workspace folder safe?"
  - "What happens when I delete the .workspace folder?"
  - "How do I get .workspace back?"
  - "Do I lose anything when I delete .workspace?"
  - "Does a build delete the files in .workspace?"

  # Noun/keyword phrases
  - "Delete .workspace"
  - "rm -rf .workspace"
  - "Clean build"
  - "Reset the workspace"
  - "Regenerate .workspace"
  - "Disposable folder"

  # Imperative/task forms
  - "Delete the .workspace folder"
  - "Rebuild a project from scratch"
  - "Reset a workspace that looks wrong"
  - "Clean a Flownet project"
  - "Recreate .workspace after deleting it"

  # Symptoms
  - "I deleted .workspace by mistake"
  - "fnode cli prints nothing after I deleted .workspace"
  - ".workspace does not exist. Build the project first."
  - "fnet cli says that the project is not built"
  - "My compiled binary is gone after deleting .workspace"
  - "A dependency has a newer version after I deleted .workspace"
---

# Is it safe to delete `.workspace`?

Yes. Delete the whole `.workspace/` folder, or just one named workspace such as
`.workspace/rust/`:

```bash
rm -rf .workspace
fnode build          # fnet build in a flow project
```

The folder is back. Your files are untouched.

## Why it is safe

- **Nothing in it is an original.** Every file there comes from three things: the files you
  write, the tags of the build, and the CLI. None of the three is kept in `.workspace/`.
- **The build does it anyway.** Each `fnode build` and `fnet build` first removes everything
  in `.workspace/<name>/` except `.fnet-workspace.json`, `node_modules/`, `.bin/`, `.cache/`
  and `.dev/` (plus `.conda/` for Bun flows and `target/` / `Cargo.lock` where kept), then
  writes the files again. If you delete `.workspace/`, the next build recreates the marker too.
- **What has to last is not stored there.** A deploy writes the new version number to
  where the targets are (`targets:` in the project file, or `fnet/targets.yaml`), beside
  your files.

## What a delete costs

| Gone | Comes back with |
| --- | --- |
| the generated files and `dist/` | `fnode build` |
| `node_modules/` | the same build; it installs the dependencies again |
| `.workspace/<name>/.bin/<name>` | `fnode cli:compile` |

The lock file is in the workspace too. After a delete the dependencies are resolved again, so
one of them can come back in a newer version that its range allows.

## Until the next build

Commands that run inside a missing workspace stop with exit 1 and name the workspace (plus
any other workspaces that exist there):

```text
Workspace "bun" is not built yet. Run 'fnode build' first.
```

## Notes

- Running an older CLI (`1.72.x`) against a project with nested `.workspace/<name>/` folders
  wipes those nested folders.
- Do not symlink `.workspace` to a folder at a different depth; generated relative paths break.

## When to do it

When the workspace looks wrong and you want to rule it out: delete it, build, and what you see
comes from your files alone.

## Related

- `what-is-the-workspace-folder.md`
- `what-is-the-workspace-folder-for.md`
- `keep-several-workspaces-in-one-project.md`
- `build-a-node-and-run-the-built-program.md`
