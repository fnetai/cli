---
tags:
  - flownet
  - node
  - react
  - dependencies
  - package

summary: |
  In the package of a node, react and react-dom are peer dependencies: the node uses the
  React of the page it lands on, so a page has one React however many nodes it shows. They
  are also dev dependencies, for the node's own page and tests. A flow is the end of the
  chain and keeps them as dependencies. Emotion is added only beside MUI.

queries:
  # Questions
  - "Why is react a peer dependency of my Flownet node?"
  - "Why does my form node not install react itself?"
  - "Where does a node get React from?"
  - "Why did @emotion/react disappear from my package?"
  - "How do I make a dependency a peer dependency?"
  - "Can a node keep react as a dependency?"

  # Noun/keyword phrases
  - "peerDependencies of a node"
  - "peer: true in fnode.yml"
  - "react and react-dom in a node"
  - "emotion beside MUI"

  # Imperative/task forms
  - "Make a dependency of a node a peer dependency"
  - "Keep one React on a page with many form nodes"

  # Symptoms
  - "Invalid hook call: two copies of React"
  - "react is in devDependencies and peerDependencies"
---

# Why is React a peer dependency of a node?

A node that shows something (a form, a frame, a host) is used inside something else: a
flow, a page, another node. React has to be one on a page: two copies of it and hooks fail
(`Invalid hook call`). So a node does not bring its own React; it says which React it works
with, and uses the one of the page.

The build writes, for a node whose code imports React:

```json
"devDependencies": { "react": "^18", "react-dom": "^18" },
"peerDependencies": { "react": "^18", "react-dom": "^18" }
```

| Where | Why |
| --- | --- |
| `peerDependencies` | for whoever installs the package: the React of the page is used. Bun and npm install a peer that is missing |
| `devDependencies` | for the node's tests and its tools, in `.workspace` |

The node's own page (`t::dev::app: true`) is for a browser, which has no package manager:
the build takes React into the page, as it takes in everything else.

A flow is the end of the chain: it is the page. Its React stays in `dependencies`.

## Emotion

`@emotion/react` and `@emotion/styled` are added to a node or a flow only when it uses MUI
(`@mui/...`), which asks for them. A node that uses emotion itself imports it and gets it
from its imports like any other package; a node styled with plain CSS gets none.

## Saying it in the project file

A dependency of `fnode.yml` can say which it is:

```yaml
dependencies:
  - package: some-shared-store
    version: ^2
    peer: true        # a peer, like React
  - package: react
    version: ^18
    peer: false       # this node brings its own React (react-dom goes with it)
```

When the project file names a package that the build would also add (react), the project
file's entry is the one written.

## Up to 1.28.0

Every React node and every flow with forms had `react`, `react-dom`, `@emotion/react` and
`@emotion/styled` in its `dependencies`, whatever it used (fnetai/cli#61). A react named in
the project file was written twice, and the build's own entry won. As long as all of them said `^18`, a
package manager kept one React; the day one moved to another major, a page would have two.
A package published before keeps what it was published with until its next build.

## Related

- `which-runtimes-does-flownet-support.md`
- `bring-a-style-sheet-with-a-node.md`
- `reference/forms.md`
