---
tags:
  - flownet
  - commonjs
  - require
  - library
  - cjs

summary: |
  `require('pkg')` of a package built with Flownet gives the function itself when its default
  export is a function and the only export, so `require('pkg')(input)` works;
  `require('pkg').default` is the same function. A flow package gives its Engine class the same
  way. With named exports next to the default, `require('pkg')` gives an object with `default`
  and the names. The package needs a CommonJS library: `cjs: true`.

queries:
  # Questions
  - "What does require() of a built node or flow package give?"
  - "Does require() give the function or an object with default?"
  - "Do I write require('pkg') or require('pkg').default for a Flownet package?"
  - "Why did require() of my package give { default } with an older CLI?"
  - "What does require() of a flow package give?"

  # Noun/keyword phrases
  - "require('pkg').default"
  - "require() of a Flownet package"
  - "CommonJS default export of a node"

  # Imperative/task forms
  - "Use a Flownet node from CommonJS code"

  # Symptoms
  - "require(...) is not a function"
---

# What does `require()` of a Flownet package give?

The function itself, when the default export is a function and there is no other export:

```js
// use.cjs, with a node whose src/index.js is `export default ({ name }) => ...`
const greet = require('@fnet/greet');

greet({ name: 'Ada' });          // the function
greet.default === greet;         // true: code that writes .default works too
```

| The package | `require('pkg')` |
| --- | --- |
| a node with only a default function (or class) | the function |
| a flow | the Engine class |
| a default and named exports | an object: `default` and each name |
| a default that is not a function | `{ default: value }` |

The package has something to `require` only when it is built with a CommonJS library: a project
of ES modules says `features: cjs: true` (`build-a-project-as-commonjs.md`).

Up to the Flownet CLI 1.75.0 a package built on Bun gave `{ default: fn }` in the first two
rows. Code that must run with a package of either kind writes:

```js
const loaded = require('@fnet/greet');
const greet = loaded.default ?? loaded;
```
