---
tags:
  - flownet
  - workspace
  - layers
  - project

summary: |
  `.workspace/` holds the project itself in full — its Core and its Layers, where every tool
  runs. Each `.workspace/<name>/` (by default `.workspace/bun/` for Bun and `.workspace/rust/`
  for Rust) is one such complete project, and the source folder is what it is made from.
  Because the CLI regenerates it from your source files, nothing in it is edited or committed,
  and it is safe to delete.

queries:
  # Questions
  - "What is the .workspace folder?"
  - "What is .workspace folder?"
  - "What is inside .workspace?"
  - "Where is .workspace/bun or .workspace/rust?"
  - "Can I edit files in .workspace?"
  - "Should I commit .workspace?"
  - "Where is the build output of a Flownet project?"
  - "Where is the package.json of a Flownet project?"
  - "Why is there a second fnode.yml inside .workspace?"
  - "What is stored in .workspace/<name>/.cache?"
  - "How does Flownet pick and cache npm package versions?"

  # Noun/keyword phrases
  - ".workspace"
  - ".workspace/<name>"
  - ".workspace/bun"
  - ".workspace/rust"
  - ".workspace folder"
  - "Workspace of a Flownet project"
  - "Generated files"
  - "node_modules in .workspace"
  - ".workspace/bun/package.json"
  - ".workspace/bun/dist"
  - ".workspace/bun/src/default"

  # Imperative/task forms
  - "Explain the .workspace folder"
  - "Understand the .workspace folder"
  - "Find the generated package.json of a project"
  - "Change what is generated in .workspace"

  # Symptoms
  - "My change in .workspace disappeared after a build"
  - "I edited package.json in .workspace and the change is gone"
  - "There is no package.json in my project folder"
  - "The command line entry is gone from .workspace after a plain build"
  - "My build does not take the new version of an npm package"
---

# What is the `.workspace` folder?

`.workspace/` holds the project itself in full — its **Core** and its **Layers**, where every
tool runs. The source folder beside it is what the project is made from. Each
`.workspace/<name>/` is one such full project — by default `.workspace/bun/` for a Bun build
and `.workspace/rust/` for a Rust build (see `keep-several-workspaces-in-one-project.md` to
pick custom names with `--fworkspace` or `features.workspace`).

Inside `.workspace/<name>/`, the project takes the ordinary package form that Bun, Cargo, a
bundler, and npm understand:

```text
.workspace/
'- bun/                    (or rust/, or any --fworkspace <name>)
   |- package.json         name, exports, bin, scripts, dependencies
   |- build.js             the Bun build script (or Cargo.toml on Rust)
   |- fnode.yml            the project file as the CLI read it, every default filled in
   |- .fnet-workspace.json workspace marker (version, name, kind, runtime, relative project root)
   |- README.md            the readme of the package, when the project has a `readme.md`
   |- src/default/         the library entry
   |- src/cli/             the command line entry
   |- src/app/             the app entry
   |- node_modules/        the installed dependencies (or target/ on Rust)
   |- dist/                the built output
   '- .bin/                the compiled binary, after `fnode cli:compile`
```

## How it relates to your files

- In a node project the entries import your `src/index.js` from where it is. Your code is
  not copied into the workspace.
- In a flow project `src/default/` also holds the JavaScript the CLI writes from
  your flows (`src/index.yml`). On Rust, `src/user_src/` references your `src/*.rs` files
  directly via `#[path = "..."]` instead of copying them.
- Each folder under `.workspace/<name>/` holds one variant. A Bun build and a Rust build
  coexist side by side in `.workspace/bun/` and `.workspace/rust/` without overwriting each
  other.

## How npm package versions are picked and cached (`.cache/`, `build --update`)

A package that your code imports and your project file does not name gets a version from the CLI:
the newest release on npm at the first build. That choice is stored in `.workspace/<name>/.cache/`,
one JSON file for each package, and every later build reads it from there.

- On Bun, `.workspace/<name>/.cache/` keeps the version range first picked for each unpinned
  npm package (e.g. `^1.0`), so ordinary rebuilds never silently jump to a new minor or major
  release. `bun.lock` and `bun.lockb` are dropped on every Bun build so patch updates inside
  the cached range still arrive automatically.
- On Rust, `.workspace/<name>/Cargo.lock` is kept between builds.
- Run `fnode build --update` (or `fnet build --update`) to renew the chosen package versions:
  on Bun it re-resolves unpinned npm ranges and prints each change (`ms ^1.0 -> ^2.1`); on
  Rust it runs `cargo update` before building. If the registry cannot be reached, the build
  stops with an error and leaves the previous choices untouched. (This is distinct from
  `project --update`, which adds missing project template files.)

## Upgrading from the old flat layout

On the first nested build in a project built with Flownet CLI 1.72.x or older, the CLI
automatically carries over `.cache/` (and `Cargo.lock` on Rust) into `.workspace/<name>/`
when the destination has none yet, so existing projects keep their picked versions and Cargo
lock entries. `bun.lock` / `bun.lockb` are not carried over. Recognized old flat entries
directly inside `.workspace/` are then cleaned using atomic renames (no lock file).
`.workspace/.bin/` and any unrecognized user files or folders are kept and named in the
output. Busy entries (for example an open file on Windows) are named and retried on the next
build.

If another project references this package with `bun link` or a `file:` / `link:` / `path:`
dependency pointing at the old flat `.workspace/`, re-run `bun link` from inside
`.workspace/<name>/` and update `file:` / `link:` / `path:` paths to `.workspace/<name>/`.

## The rules

- Do not edit it. Every build writes it again; a change made there is lost.
- Do not commit it. A new project lists `.workspace` in `.gitignore`.
- To change what is in it, change the project file and build again.
- Deleting `.workspace/` or a single `.workspace/<name>/` is safe; see
  `is-it-safe-to-delete-the-workspace-folder.md`.
- `.fnet-workspace.json` marks each workbench (format version, name, kind, runtime, and
  relative path `../..` to the project root — never an absolute path or machine name). It is
  written atomically before cleaning or any step that can fail, rewritten on each build,
  preserved across clean builds, and never published or packed into `npm`, `atom`, `docker`,
  `crates`, `binary`, or `rust-warp` outputs.

## Related

- What it is for: `what-is-the-workspace-folder-for.md`
- Several workspaces: `keep-several-workspaces-in-one-project.md`
- `which-files-of-a-flownet-project-do-i-write.md`
- `what-is-in-the-readme-of-a-published-package.md`
- `what-is-core-and-what-are-layers.md`
