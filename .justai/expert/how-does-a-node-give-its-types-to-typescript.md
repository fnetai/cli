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
  - "Does dts: true work with the bun runtime?"
  - "Why are the types of my bun node in several files?"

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
   for each file into `.workspace/bun/types/` (or `.workspace/<name>/types/`). It is TypeScript 5.9.3, named with its version
   (`bunx --package typescript@5.9.3 tsc`), so the declarations are the same on every machine and
   every way the CLI was installed (since 1.55.0; before, it was whichever TypeScript the CLI's
   own packages or the machine's cache held).
2. The Bun build copies the entry declaration as `dist/default/types/index.d.ts` along with every declaration it reaches, preserving folder structure and rewriting relative import specifiers to explicit `.js` extensions.
3. package.json names that file twice:

   ```json
   "types": "dist/default/types/index.d.ts",
   "exports": {
     ".": {
       "import": { "types": "./dist/default/types/index.d.ts", "default": "./dist/default/esm/index.js" },
       "require": "./dist/default/cjs/index.cjs"
     },
     "./dist/*": "./dist/*",
     "./package.json": "./package.json"
   }
   ```

   The last two keys keep every file under `dist/` reachable by path (since 1.31.0; see
   `import-a-file-from-the-dist-of-a-package.md`).

Without `dts: true` none of this is written and `exports["."].import` is the path alone.

### With the bun runtime

Step 1 is the same. Step 2 has no bundler: the build takes the declaration of the entry as
`dist/default/types/index.d.ts` and puts every declaration it reaches beside it, in the
folder it is in.

```
dist/default/types/
  index.d.ts          export * from "./src/index.js"; export { default } from "./src/index.js";
  src/index.d.ts      the declarations of the Core
  src/store.d.ts      ... and of what it imports
```

- Whoever imports the package gets the same types; they are in several files instead of
  one. Each declaration names the others with the file said in full (`./store.js`,
  `./helpers/index.js`), also where the source wrote `./store` or `./helpers`, so that a
  reader that wants the extension finds them.
- A declaration that the entry does not reach is not in the package.
- In a flow project that calls functions of its own `src/`, the declarations of the
  generated code are under `engine/`.
- Step 3: package.json names the types file as above; a bun build has no `require` entry
  (`which-runtimes-does-flownet-support.md`).
- If the declaration of the entry was not written, the build stops: the package would name
  types that are not there.

Up to 1.28.0 the bun build wrote no types at all, and the package still named the file
(fnetai/cli#48).

### On the first build of a project

`tsc` runs before the packages of the project are installed. A type taken from an npm
package (`@returns {import('yaml').Document}`) is `any` in the declarations of that first
build and right from the second build on. Both runtimes.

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

TypeScript reads `exports` before the top-level `"types"`. That is why the condition has to
be inside `exports`: until 1.28.0 it was not, and the types of every published node were not
found.

## Symptoms

| Symptom | Cause | Do |
| --- | --- | --- |
| `TS7016: Could not find a declaration file for module '@fnet/...'` with `There are types at '.../dist/default/types/index.d.ts', but this result could not be resolved when respecting package.json "exports"` | the package was built with the Flownet CLI 1.28.0 or earlier | build and publish it again with a later CLI; until then, `declare module '@fnet/...'` in a `.d.ts` of your own |
| the return value of the node is `Object` or `any` | nothing says what it is | a `@typedef` and `@returns`, as above |

## Related

- `what-is-the-project-file-fnode-yml-or-fnet-yml.md`
- `what-one-function-becomes-after-a-build.md`
- `which-runtimes-does-flownet-support.md`
