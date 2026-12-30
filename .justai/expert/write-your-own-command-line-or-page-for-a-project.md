---
tags:
  - flownet
  - cli
  - app
  - project-structure
  - bun

summary: |
  To write your own command line for a Flownet project instead of the generated one, add a
  `cli/index.js`; for your own page, add an `app/index.js`. A Bun project runs them in place of the
  command line and the page the CLI generates. The files are found by themselves; `features.cli.extend: false` or `features.app.extend: false` turns that off.
  In a node project the file imports the function it needs; in a flow project it is given `Engine`.

queries:
  # Questions
  - "How do I write my own command line for a Flownet project?"
  - "How do I write my own command line instead of the generated one?"
  - "How do I write my own page for a Flownet project?"
  - "What does cli.extend do?"
  - "What does app.extend do?"
  - "What is the cli folder of a Flownet project for?"
  - "What is the app folder of a Flownet project for?"
  - "How do I replace the generated CLI of a node?"
  - "How does cli/index.js run the flow of the project?"
  - "Why does my program print nothing when the project has a cli/index.js?"
  - "What is the difference between app.export true and false?"

  # Noun/keyword phrases
  - "features.cli.extend"
  - "features.app.extend"
  - "features.app.export"
  - "features.app.react"
  - "cli/index.js"
  - "app/index.js"

  # Imperative/task forms
  - "Use my own file as the program of a project"
  - "Use my own page in a Flownet project"
  - "Turn off cli/index.js for one build"
---

# Write your own command line or page for a Flownet project

The CLI generates a command line program and a page around the Core of a project. When you want to
write one of them yourself, put it in the project:

| File | Replaces |
| --- | --- |
| `cli/index.js` | what the command line program runs |
| `app/index.js` | what the page runs |

There is nothing to switch on: when the file exists, `features.cli.extend` or `features.app.extend`
is true. A `.ts`, `.tsx` or `.jsx` file is found too. The rest stays generated: the arguments are
still read and checked against `input:`, and the page is still built. The program or the page must
itself be on (`s::cli.enabled: true`, `s::app.enabled: true`).

## Write your own command line: `cli/index.js`

Its default export is called with the arguments. In a node project it imports what it needs:

```js
import greet from '../src/index.js';

export default async function program(args) {
  const { message } = await greet(args);
  console.log(message);
}
```

In a flow project the second argument holds `Engine`, which runs the flow:

```js
export default async function program(args, { Engine }) {
  console.log(await new Engine().run(args));
}
```

- **What it returns is not printed.** The generated program prints the result of the function; yours
  prints what it wants to. A program that prints nothing after you added `cli/index.js` is this.
- An error it throws ends the program with exit code 1 and its message on standard error.
- In a node project that declares `secrets:`, the second argument holds `secret(name)`.
- The other modes of the program (`http`, `mcp`, `webhook`, ...) call it too, and there the value it
  returns is the answer.

## Write your own page: `app/index.js`

What is called depends on `features.app`:

| Setting | What the page does with your default export |
| --- | --- |
| nothing said (`export` is true) | the page exports `createApp({ container })`, which returns yours called with `{ container }`; in a flow project with `{ container, Engine }` |
| `s::app.export: false` | the page calls yours as it loads: with nothing, or with `{ Engine }` in a flow project, where it must return a promise |
| `s::app.react: true` (node projects) | yours is a React component, and the page renders it |

## Build with the generated command line again

```yaml
features:
  t::plain::s::cli.extend: false    # fnode build --ftag plain: the generated program
```

`test/fixtures/own-entries/` in this repository holds a node and a flow project with both files and
each of these settings. They are built on every compare of the generated code.

This is for the Bun runtime. The Rust runtime does not read these files: with `cli.extend: true` its
build stops (put custom Rust logic in `src/<mod>.rs` called with `call: src:<mod>`, add a `cli:`
flow, or wrap the compiled binary); with `app.extend: true` it warns.

## Related

- `reference/program.md`: the modes of the command line program
- `what-is-the-workspace-folder.md`
- `choose-the-entry-file-of-a-node.md`: another file as the Core itself
