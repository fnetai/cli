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
  - "How do I install Flownet?"
  - "How do I install the fnet CLI?"
  - "How do I install @fnet/cli?"
  - "brew install fnet"
  - "npm install -g @fnet/cli"
  - "Do I need Node.js or Bun for Flownet?"
  - "fnode: command not found"
  - "Install Flownet"
  - "Flownet installation"
  - "brew tap fnetai/tap"
  - "bun install -g @fnet/cli"
  - "fnet: command not found"
---

# Install the Flownet CLI

Pick one way.

```bash
# Homebrew (macOS, Linux)
brew tap fnetai/tap
brew install fnet
```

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
