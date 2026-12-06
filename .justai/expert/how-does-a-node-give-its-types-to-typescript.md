---
tags:
  - flownet
  - types
  - typescript
  - dts
  - package-json
  - node

summary: |
  With `dts: true` in the project file, a build writes the TypeScript declarations of a node or
  a flow from its JavaScript and its JSDoc, and names them in package.json so that whoever
  imports the package gets types. The document says what is written and where, how JSDoc
  becomes a type, who finds the declarations, and what the error `There are types at ... but
  this result could not be resolved when respecting package.json "exports"` means.

queries:
  # Questions
  - "How does a Flownet node get TypeScript types?"
  - "What does dts: true do in fnode.yml?"
  - "Do I have to write TypeScript to publish types for a node?"
  - "Where does the build write the declaration file of a node?"
  - "Why does TypeScript not find the types of an @fnet package?"
  - "How do I give the object my node returns a type?"

  # Noun/keyword phrases
  - "features dts true"
  - "dist/default/types/index.d.ts"
  - "types condition in exports"
  - "JSDoc typedef in a node"
  - "rollup-plugin-dts"
  - "declaration file of a Flownet package"

  # Imperative/task forms
  - "Publish a node with types"
  - "Turn on type declarations for a node"
  - "Type the return value of a node with JSDoc"

  # Symptoms
  - "Could not find a declaration file for module '@fnet/prompt'"
  - "There are types at dist/default/types/index.d.ts, but this result could not be resolved when respecting package.json exports"
  - "error TS7016"
  - "the import of an @fnet package is any"
---

# How does a node give its types to TypeScript?

Measured with the Flownet CLI on `main` after 1.28.0 (`fnetai/cli#60`), on a node of the node
runtime (`@fnet/app-state`), with TypeScript 7.

## Turn it on

```yaml
# fnode.yml
features:
  dts: true
```

The source stays JavaScript. The build makes the declarations from it.

## What the build writes

1. `tsc` reads `src/**/*.js` with `allowJs` and `emitDeclarationOnly`, and writes one `.d.ts`
   for each file into `.workspace/types/`.
2. Rollup (`rollup-plugin-dts`) joins them into one file: `dist/default/types/index.d.ts`.
3. package.json names that file twice:

   ```json
   "types": "dist/default/types/index.d.ts",
   "exports": {
     ".": {
       "import": { "types": "./dist/default/types/index.d.ts", "default": "./dist/default/esm/index.js" },
       "require": "./dist/default/cjs/index.cjs"
     }
   }
   ```

Without `dts: true` none of this is written and `exports["."].import` is the path alone.

## JSDoc is the type

What `tsc` cannot see in the code, it reads from the comments. A function that returns an
object made of functions is `Object` to it, unless a `@typedef` says more:

```js
/**
 * @typedef {Object} Store
 * @property {(path?: string) => any} get - The value at a path.
 * @property {(path: string, value?: any) => boolean} update - Set the value at a path.
 */

/**
 * @param {Object} [initial] - The state to start with.
 * @returns {Store}
 */
export default function createStore(initial = {}) { ... }
```

The declaration then has `declare function createStore(initial?: Object): Store`, and a
caller who writes `const n: number = store.update('a', 1)` gets a type error. The comments
are kept in the declaration, so an editor shows them.

## Who finds the declarations

| Who imports the package | Finds the types |
| --- | --- |
| TypeScript with module resolution `bundler` or `node16`, from an ES module | yes |
| TypeScript from a CommonJS file (`require`) | no: the import is `any`, as before. There is one declaration file and it is for the ES module |
| an editor on a JavaScript file | yes, through the same condition |

TypeScript reads `exports` before the top-level `"types"`. That is why the condition has to
be inside `exports`: until 1.28.0 it was not, and the types of every published node were not
found.

## Symptoms

| Symptom | Cause | Do |
| --- | --- | --- |
| `TS7016: Could not find a declaration file for module '@fnet/...'` with `There are types at '.../dist/default/types/index.d.ts', but this result could not be resolved when respecting package.json "exports"` | the package was built with the Flownet CLI 1.28.0 or earlier | build and publish it again with a later CLI; until then, `declare module '@fnet/...'` in a `.d.ts` of your own |
| the return value of the node is `Object` or `any` | nothing says what it is | a `@typedef` and `@returns`, as above |
| `dist/default/types` is not there, on the Bun runtime | the Bun build does not write the declarations (`fnetai/cli#48`) | build on the node runtime for now |

## Related

- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `what-one-function-becomes-after-a-build.md`
- `which-runtimes-does-flownet-support.md`
