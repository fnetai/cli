---
tags:
  - flownet
  - cli
  - rust
  - project-file
  - features

summary: |
  A Rust build never skips a `features:` setting without a word. It stops when the setting asks
  for something the program would then lack (`app`, `host`, `form`, `cli.extend`, `cli.fargs`, and `cli.a2a` on node projects), and it warns
  and goes on when the program is complete without it (`symlinks`, `app.extend`, `cli.node_options`).
  For a browser page on a Rust flow project, turn on `features.cli.app.enabled: true` (see `give-a-program-a-browser-page.md`).

queries:
  # Questions
  - "Which features does the Rust runtime ignore with a warning instead of refusing?"
  - "Which features does the Rust runtime refuse?"
  - "What happens when a Rust project says a setting that only Bun supports?"
  - "Why does my Rust build say that a feature has no effect?"
  - "Why does my Rust build stop at features.app?"
  - "How do I turn a feature off for the Rust build only?"
  - "Does cli.a2a do anything in a node project?"

  # Noun/keyword phrases
  - "has no effect on the Rust runtime"
  - "is not supported on the Rust runtime yet"
  - "features.cli.node_options"
  - "features.app.extend on Rust"
  - "capabilities.json"

  # Imperative/task forms
  - "Build one project file with Bun and with Rust"
  - "Find out what a runtime does not support"
---

# What does a Rust build do with a setting it does not support?

One project file may be built with Bun and with Rust, so it can hold settings that only Bun knows.
The build always says so. What it does next depends on what the program would lose.

| The setting | The Rust build | Why |
| --- | --- | --- |
| `app: true`, `host: true`, `form: true`, `back: true` (flows Rust runs itself), `cli.extend: true`, `cli.a2a: true` (node projects only), `cli.fargs`, `play: true` | stops | you asked for a part that would be missing (for a page and `fnet play` on a Rust flow, set `features.cli.app.enabled: true`; `back: true` works on page flows because Bun builds the page) |
| `symlinks: true`, `app.extend: true`, `cli.node_options`, `cli.node.options`, `cli.mcp.sdk`, `print_runners` | warns and goes on | the setting tunes something Rust does not have; the program is complete without it |
| settings of the removed Node.js runtime (`iife`, `rollup`, ...) | warns and goes on | they do nothing on Bun either |

A setting that is only switched off (`app: false`) is never mentioned.

## Turn it off for the Rust build only

The message of a build that stops names the line to add:

```yaml
features:
  app: true                         # the Bun build has a page
t::rust::s::features.app: false     # the Rust build does not
```

To give a **Rust flow** its own browser page instead of turning it off, enable
`features.cli.app.enabled: true` and write the page in the `app` flow (calling Rust backend
flows with `call: api:<flow>`). See `give-a-program-a-browser-page.md`.

## The other direction

`cli.a2a: true` in a **node** project warns on Bun and stops on Rust: an A2A agent is built from the `skill:` and
`agent:` of a flow, and a node project has none. (In a **flow** project, `cli.a2a: true` is supported on both Bun and Rust.)

## Where the rules live

`src/builder/common/capabilities.json` in `fnetai/cli` holds one entry for each setting: what each
runtime supports, whether the build stops or warns, and the message. Both runtimes read it, and a
test fails when an entry says "no" and nothing tells the user.

## Related

- `reference/runtime-feature-matrix.md`: what each runtime can do
- `write-a-flow-in-rust.md`: the steps a Rust flow does not take
- `build-a-bun-core-and-a-rust-core-from-one-project.md`
