---
tags:
  - flownet
  - cli
  - frun
  - commands
  - shell-flow

summary: |
  `frun` runs the command groups a project defines in the `commands:` section of its project
  file. It works the same in a node project and in a flow project. `frun --list` shows the
  groups.

queries:
  # Questions
  - "What is frun?"
  - "What does frun do?"
  - "What happens at Ctrl+C in frun?"
  - "Does a server that a group started in the background end when frun ends?"
  - "What exit code does frun give when it is stopped?"
  - "What is the frun command for?"
  - "How do I see what commands a Flownet project has?"
  - "How do I run the build or test of a Flownet project?"
  - "What is the commands section of a Flownet project?"
  - "Does frun read a .env file?"
  - "How do I give environment variables to the commands of a Flownet project?"

  # Noun/keyword phrases
  - "frun"
  - "frun --list"
  - "Command groups"
  - "commands: section"
  - "frun .env .env.local"

  # Imperative/task forms
  - "List the commands of a project"
  - "Run a command group"
  - "Understand what frun is for"
  - "Find out how a project is built and tested"

  # Symptoms
  - "I opened a Flownet project and do not know how to build it"
---

# What is `frun`?

`frun` runs the command groups of a project.

A project says how it is built, tested and published in the `commands:` section of its
project file:

```yaml
# fnode.yml
commands:
  check:
    - fnode build --ftag dev
    - fnode cli:dev --name test
```

```bash
frun --list     # the groups this project has
frun check      # run one
```

It is the same command in a node project and in a flow project. When you open a Flownet
project you did not write, `frun --list` is the first thing to run.

`frun` intentionally reads the project file in your current folder (`cwd`), including the
generated copy if you run it inside `.workspace/<name>/`. Unlike `fnode` and `fnet` commands, it does
not jump back to the owning project root via `.fnet-workspace.json`.

The groups are run by the node `@fnet/shell-flow`; its documents describe everything a group
can contain.

## Does `frun` read a `.env` file?

Yes. `frun` loads `.env` and `.env.local` of the folder you run it in, and its commands get those
variables:

```yaml
# fnet.yml
commands:
  show: echo "API=$API_URL"
```

```bash
echo 'API_URL=http://localhost:3000' > .env
frun show                  # API=http://localhost:3000
API_URL=other frun show    # API=other
```

What the shell already has wins over the files, and `.env.local` wins over `.env`. Only the current
folder counts, not the folders above it. Bun does the loading (`reference/bun.md`, "Environment"), and
the released binaries do the same as `frun` from npm. Keep `.env` out of git.

## How it ends

`frun` is the root process of all that it starts: when it ends, whatever the reason, that ends too. A
server that a group put into the background ends with the group; what must live on is a service
(`what-is-fservice.md`) or detaches itself (`detached: true` / `setsid`).

Every non-interactive Flownet CLI starter (`frun`, `fnet`, `fnode`, `fbin`) routes subprocesses
through one shared runner backed by `@fnet/end-tree`. Only interactive `express enter`, `fservice`,
and `postinstall` pass through intentionally.

`frun` ends as what it runs ends. At Ctrl+C or SIGTERM everything it started is told to end, has five
seconds, and is then killed; a second Ctrl+C kills at once. The exit code is 130 or 143. When the
group runs `fnet cli`, `fnode cli` or a flow, that ends its own programs in the same way, and one
Ctrl+C is one for all of them. Full contract:
`what-does-flownet-guarantee-about-the-programs-it-starts.md`. Step by step:
`what-happens-to-the-programs-of-a-run-when-it-ends.md` of `@fnet/shell-flow`.

`fnet cli`, `fnode cli`, `fnode bun` and the other commands that run a program in their place end the
same way, with the exit code of the program, or 128 and the number of the signal that ended it.

## Related

- `which-commands-does-the-flownet-cli-install.md`
- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
