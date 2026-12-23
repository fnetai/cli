---
tags:
  - flownet
  - workspace
  - layers
  - project

summary: |
  `.workspace/` is the project as an ordinary JavaScript package: `package.json`, the entry
  points, the bundler configuration, `node_modules` and the built output. The CLI generates
  all of it from the few files you write, so nothing in it is an original: it is never edited,
  never committed, and can be deleted.

queries:
  # Questions
  - "What is the .workspace folder?"
  - "What is .workspace folder?"
  - "What is inside .workspace?"
  - "Can I edit files in .workspace?"
  - "Should I commit .workspace?"
  - "Where is the build output of a Flownet project?"
  - "Where is the package.json of a Flownet project?"
  - "Why is there a second fnode.yml inside .workspace?"

  # Noun/keyword phrases
  - ".workspace"
  - ".workspace folder"
  - "Workspace of a Flownet project"
  - "Generated files"
  - "node_modules in .workspace"
  - ".workspace/package.json"
  - ".workspace/dist"
  - ".workspace/src/default"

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
---

# What is the `.workspace` folder?

`.workspace/` is your project as an ordinary JavaScript package, the form that Bun, Node, a
bundler and npm understand. The CLI generates it from the files you write. You write a
function and a short project file; the package around them appears here.

```text
.workspace/
|- package.json       name, exports, bin, scripts, dependencies
|- build.js           the Bun build script (or Cargo.toml on Rust)
|- fnode.yml            the project file as the CLI read it, every default filled in
|- .fnet-workspace.json workspace marker (version, name, kind, runtime, relative project root)
|- README.md            the readme of the package, when the project has a `readme.md`
|- src/default/       the library entry
|- src/cli/           the command line entry
|- src/app/           the app entry
|- node_modules/      the installed dependencies
|- dist/              the built output
'- .bin/              the compiled binary, after `fnode cli:compile`
```

## How it relates to your files

- In a node project the entries import your `src/index.js` from where it is. Your code is
  not copied into the workspace.
- In a flow project `src/default/` also holds the JavaScript the CLI writes from
  your flows (`src/index.yml`).
- It holds one variant of the project: that of the last build. After
  `fnode build --ftag dev` it contains what the tag `dev` turns on; after a plain
  `fnode build` it does not.

## The rules

- Do not edit it. Every build writes it again; a change made there is lost.
- Do not commit it. A new project lists it in `.gitignore`.
- To change what is in it, change the project file and build again.
- Deleting it is safe; see `is-it-safe-to-delete-the-workspace-folder.md`.
- `.fnet-workspace.json` marks the folder as a workspace (format version, name, kind, runtime,
  and relative path to the project root, never an absolute path or machine name). It is written
  atomically before cleaning or any step that can fail, rewritten on each build, preserved
  across clean builds, and never published or packed into `npm`, `atom`, `docker`, `crates`,
  `binary`, or `rust-warp` outputs.

## Related

- What it is for: `what-is-the-workspace-folder-for.md`
- `which-files-of-a-flownet-project-do-i-write.md`
- `what-is-in-the-readme-of-a-published-package.md`
- `what-is-core-and-what-are-layers.md`
