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
  PATH. The CLI itself runs on Bun (or as standalone compiled binaries from Homebrew,
  GitHub Releases, and npm's postinstall) and does not require Node.js. Install Bun as
  well: the CLI runs a project's scripts with it.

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

## What runtime does the CLI itself need?

The Flownet CLI does **not** require Node.js (fnetai/cli#229):

- **Homebrew and GitHub Releases** ship standalone compiled binaries (macOS, Linux, and Windows `.zip`) — they need neither Node.js nor Bun to run the five commands themselves.
- **`bun install -g @fnet/cli`** works on a Bun-only machine without Node.js (`bin/*` targets Bun directly).
- **`npm install -g @fnet/cli`** on macOS and Linux runs `postinstall` to install the prebuilt native binaries into `bin/`, so standard online installs keep working even without Bun installed. On Windows, `npm` invokes `bin/*` through `cmd-shim` using its `#!/usr/bin/env bun` shebang, so `npm install -g @fnet/cli` requires Bun (Windows users without Bun can use the standalone release `.zip` binaries). Offline installs, `--ignore-scripts`, or architectures without a prebuilt binary also fall back to the JS entrypoint, which requires Bun.

Flownet projects support Bun and Rust only (`which-runtimes-does-flownet-support.md`); older `runtime.type: node` projects can be moved with `fnode migrate` / `fnet migrate` (`move-a-project-from-the-node-runtime-to-bun.md`).

## Related

- `which-commands-does-the-flownet-cli-install.md`
- `check-and-update-the-flownet-cli.md`
- `create-your-first-node.md`
