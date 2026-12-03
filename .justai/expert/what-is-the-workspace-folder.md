---
tags:
  - flownet
  - workspace
  - layers
  - project

summary: |
  `.workspace/` holds the Layers the CLI generates for a project: the entry points, the
  package file, the build configuration, the dependencies and the built output. It is written
  again on every build, so it is never edited and never committed.

queries:
  # Questions
  - "What is the .workspace folder?"
  - "Can I edit files in .workspace?"
  - "Should I commit .workspace?"
  - "Where is the build output of a Flownet project?"
  - "Can I delete .workspace?"

  # Noun/keyword phrases
  - ".workspace"
  - "Generated files"
  - "node_modules in .workspace"

  # Imperative/task forms
  - "Explain the .workspace folder"
  - "Understand the .workspace folder"
  - "Change what is generated in .workspace"

  # Symptoms
  - "My change in .workspace disappeared after a build"
  - "I edited package.json in .workspace and the change is gone"
---

# What is the `.workspace` folder?

`.workspace/` is where the CLI puts the Layers of a project.

```text
.workspace/
|- src/default/       the library entry, re-exports your function
|- src/cli/           the command line entry
|- src/app/           the app entry
|- package.json       name, exports, bin, scripts, dependencies
|- rollup.config.mjs  the build
|- dist/              the built output
'- node_modules/
```

- Do not edit it. `fnode build` and `fnet build` write it again; a change made there is lost.
- Do not commit it. A new project lists it in `.gitignore`.
- To change what is in it, change the project file and build again.

## Related

- `which-files-of-a-flownet-project-do-i-write.md`
- `run-npm-node-or-bun-inside-a-project.md`
- `what-is-core-and-what-are-layers.md`
