---
tags:
  - flownet
  - readme
  - publish
  - npm
  - build

summary: |
  The readme of a published package is put together by the build: the project's `readme.md`,
  then `fnet/how-to.md`, then the input and output schemas. The build writes it to
  `.workspace/<name>/README.md`, and the packer adds that file to the package. A project without a
  `readme.md` gives a package without a readme.

queries:
  # Questions
  - "What is in the readme of a published Flownet package?"
  - "Where does the readme on npm come from?"
  - "How do I give my node a readme?"
  - "Which file is the readme of a Flownet project?"
  - "Why is the readme in .workspace named README.md?"
  - "Can I name my project readme README.md?"
  - "Is fnet/how-to.md part of the published readme?"

  # Noun/keyword phrases
  - "readme.md"
  - "README.md"
  - ".workspace/<name>/README.md"
  - "fnet/how-to.md"
  - "Input Schema in the readme"
  - "package readme"

  # Imperative/task forms
  - "Add a readme to a node"
  - "Add a readme to a flow project"
  - "Publish a package with a readme"
  - "Put the input schema in the readme"

  # Symptoms
  - "The npm page of my package is blank"
  - "My published package has no readme"
  - "The package published from Linux CI lost its readme"
  - "The package published from GitHub Actions has no readme, from macOS it has one"
  - "bun publish does not include readme.md"
  - "The build says Creating readme.md but there is no file"
---

# What is in the readme of a published package?

The build puts it together from files of the project, in this order:

| Part | From | Needed |
| --- | --- | --- |
| the introduction | `readme.md`, at the root of the project | yes |
| the developer guide | `fnet/how-to.md` | no |
| `# Input Schema` | `fnet/input.yaml` | no |
| `# Output Schema` | `fnet/output.yaml` | no |

```text
hello/
|- readme.md             the introduction; you write it
|- fnet/how-to.md        optional
|- fnet/input.yaml       optional
'- .workspace/<name>/README.md  generated: all the parts, as the package carries them
```

`fnode build` and `fnet build` write `.workspace/<name>/README.md`. `fnode deploy` and `fnet deploy`
publish from `.workspace/<name>/`, and the packer (`bun publish`, or `npm publish` when bun is not
installed) adds a file named `README.md` to the package without being told to.

## Without `readme.md`

A new project has no `readme.md`. Without it the build writes no readme, even when
`fnet/how-to.md` exists, and the package is published without one. Add `readme.md` to the
root of the project and build again.

The name can be in any letter case: `readme.md`, `README.md` and `Readme.md` are all found.

## Why the package file is `README.md`

Packers pick the readme by its name. On Linux, bun compares that name letter by letter with
`README`, so `readme.md` is not one.

Before 1.28.0 the build wrote `.workspace/readme.md`. A package published from macOS had its
readme, and the same package published from a Linux runner (GitHub Actions, a container) had
none, without any error (fnetai/cli#3). Those versions also found a project readme named
`README.md` on macOS and Windows only; on Linux the build printed `Creating readme.md` and
wrote nothing.

A workspace built by an older version still holds `readme.md`. Every build clears the
workspace before it writes, so the next build leaves only `README.md` there.

## Related

- `what-is-the-workspace-folder.md`
- `which-files-of-a-flownet-project-do-i-write.md`
- `build-a-node-and-run-the-built-program.md`
