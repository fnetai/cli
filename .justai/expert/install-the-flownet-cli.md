---
tags:
  - flownet
  - cli
  - install
  - homebrew
  - npm
  - bun

summary: |
  Install `@fnet/cli` with Homebrew, npm or Bun. Each way puts the five commands on the
  PATH. Install Bun as well: the CLI runs a project's scripts with it.

queries:
  # Questions
  - "How do I install Flownet?"
  - "How do I install the fnet CLI?"
  - "How do I install @fnet/cli?"
  - "Do I need Node.js or Bun for Flownet?"

  # Noun/keyword phrases
  - "brew install fnet"
  - "npm install -g @fnet/cli"
  - "Flownet installation"
  - "brew tap fnetai/tap"
  - "brew trust fnetai/tap"
  - "bun install -g @fnet/cli"

  # Imperative/task forms
  - "Install Flownet"
  - "Set up Flownet on a new machine"
  - "Get the fnode and fnet commands"

  # Symptoms
  - "fnode: command not found"
  - "fnet: command not found"
  - "Refusing to load formula fnetai/tap/fnet from untrusted tap"
---

# Install the Flownet CLI

Pick one way.

```bash
# Homebrew (macOS, Linux)
brew tap fnetai/tap
brew trust fnetai/tap
brew install fnet
```

Recent Homebrew loads a formula from a tap outside Homebrew only after the tap is trusted;
without `brew trust` it stops with `Refusing to load formula fnetai/tap/fnet from untrusted
tap`. An older Homebrew has no `brew trust` and does not need that line.

```bash
# npm
npm install -g @fnet/cli
```

```bash
# Bun
bun install -g @fnet/cli
```

Then check:

```bash
fnode --version
```

Install [Bun](https://bun.sh) as well. The CLI runs a project's scripts with it; `fnode cli`,
for example, runs `bun run cli` inside the project's workspace.

## Related

- `which-commands-does-the-flownet-cli-install.md`
- `check-and-update-the-flownet-cli.md`
- `create-your-first-node.md`
