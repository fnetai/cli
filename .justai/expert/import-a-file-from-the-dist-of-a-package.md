---
tags:
  - flownet
  - node
  - exports
  - css
  - iife
  - browser
  - build

summary: |
  A node can import a file another package writes under dist/, such as its CSS
  (`@scope/atom/dist/default/esm/index.css`). A package built with the Flownet CLI 1.31.0 or
  later allows it; one built between April 2025 and 1.30.0 names only "." in its exports, and
  the import is not found. In a script for a page (an iife or umd output), a build with
  1.31.0 or later stops there. Before 1.31.0 the build went on and wrote a broken script.

queries:
  # Questions
  - "How do I import the CSS of another package in a node?"
  - "Why can my node not import a file under dist of a package?"
  - "Why does the IIFE of my node take an argument like index_css?"
  - "Why is the global of my bundle not defined on the page?"
  - "Which paths of a package built with Flownet can be imported?"

  # Noun/keyword phrases
  - "exports ./dist/*"
  - "import a CSS file of a package"
  - "UNRESOLVED_IMPORT in an iife output"
  - "index_css"

  # Imperative/task forms
  - "Import the CSS of a published node"
  - "Fix a bundle that stops on load with a ReferenceError"

  # Symptoms
  - "Could not resolve import ... using exports defined in .../package.json"
  - "could not be found. A script for a page takes every import in"
  - "Missing global variable name (guessing \"index_css\")"
  - "ReferenceError: index_css is not defined"
  - "The page is blank and the global of the bundle is undefined"
---

# Import a file from the dist of a package

A package can be more than its JavaScript. A node of components, for example, writes its CSS
beside its code, and the node that uses it imports that file by path:

```js
// src/index.js of the node that uses it
export * from "@scope/atom/dist/default/esm/index.css";
```

## Which packages allow it

The `exports` of a package say which of its paths can be imported. A package built with the
Flownet CLI 1.31.0 or later names the files it writes:

```json
"exports": {
  ".": { "import": "./dist/default/esm/index.js", "require": "./dist/default/cjs/index.cjs" },
  "./dist/*": "./dist/*",
  "./package.json": "./package.json"
}
```

A package built before April 2025 has no `exports`, and any path can be imported. One built
between then and 1.30.0 names only `"."`, and the import above is not found:

```text
(!) [plugin node-resolve] Could not resolve import "@scope/atom/dist/default/esm/index.css"
    ... using exports defined in .../@scope/atom/package.json.
```

The fix is to build and publish that package again with a later CLI. Until then, the node
can ask for a version of it that has no `exports`, if there is one (`version: 0.1.2` under
its dependencies). A path names the whole file, with its extension: `.../esm/index.css`,
not `.../esm/index` or `.../esm`.

## In a script for a page

An `iife` or `umd` output is one script that a page loads. A page has nothing to give an
import that was not found. Rollup would leave the import out of the bundle and guess a global
for it, then pass that global to the script: `}({}, index_css)`. On the page the script
stops with `ReferenceError: index_css is not defined`, the global of the bundle is never set,
and the page stays blank.

So from 1.31.0, the build of such an output stops at that import:

```text
Error: iife: "@scope/atom/dist/default/esm/index.css" (imported by .../src/index.js) could not
be found. A script for a page takes every import in: check the path, and the exports of the
package it names. ...
```

Before 1.31.0 the build said `Building library succeeded!`, and the broken script could
be published.

What still only warns:

- the `app` output, the page that shows the project during development;
- an ES module output for a browser (`nextjs`), whose host may install the import later;
- an import the page gives itself. Name it under `external` and `globals` of that output in
  the project file:

  ```yaml
  # fnode.yml
  features:
    rollup_output:
      iife:
        external_enabled: true
        external: [jquery]
        globals:
          - key: jquery
            value: jQuery
  ```

## Related

- `how-does-a-node-give-its-types-to-typescript.md`
- `upgrade-a-node-project-written-for-an-older-cli.md`
- `reference/deploy.md`
