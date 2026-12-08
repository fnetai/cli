---
tags:
  - flownet
  - node
  - css
  - style
  - react
  - bun

summary: |
  A node that imports a style sheet (`import "./index.css"`) and says `css: true` brings its
  styles to the page by itself: they are inside the built code and are put into the page
  when the code is loaded there. Whoever uses the package links nothing. Both runtimes do
  it for `.css`, with the text as written.

queries:
  # Questions
  - "How does a Flownet node bring its CSS to the page?"
  - "Do I have to link the style sheet of an @fnet package?"
  - "What does css: true do in fnode.yml?"
  - "Does css: true work with the bun runtime?"
  - "Why is there an index.css beside index.js in my bun build?"
  - "Why does my component have no styles when built with the bun runtime?"
  - "Is the CSS in the package the same text as my source?"
  - "Does the bun runtime compile scss?"
  - "Do CSS modules work with the bun runtime?"

  # Noun/keyword phrases
  - "features css true"
  - "import \"./index.css\""
  - "style sheet inside the code"
  - "data-fnet-css"
  - "CSS of a React node"

  # Imperative/task forms
  - "Give a React node its own style sheet"
  - "Ship CSS with a node"
  - "Import a CSS file in the Core"

  # Symptoms
  - "The page has no styles after switching to the bun runtime"
  - "dist/default/esm/index.css is not loaded by anything"
  - "Warning: css: the option is not applied by the bun runtime"
  - "The style element appears twice"
---

# Bring a style sheet with a node

```js
// src/index.js
import "./index.css";

export default function Frame(props) { ... }
```

```yaml
# fnode.yml
features:
  css: true
```

That is all the project says. After a build the styles are inside
`dist/default/esm/index.js`. When that code is loaded in a page it adds one `<style>`
element to the head; where there is no page (a server, a test without a DOM) it does
nothing. A project that uses the package imports it and links no file.

## What each runtime does

| | node runtime | bun runtime |
| --- | --- | --- |
| Who puts the styles into the code | `rollup-plugin-postcss` | the build itself, with a plugin of Bun's bundler |
| The text of the styles | as written | as written; a sheet that another imports by a relative path (`@import "./base.css";`) is taken in at that place, and any other `@import` (an address on the web, a package) is moved to the top of the text, where a browser reads it |
| A mistake in a sheet | stops the build | stops the build: Bun reads every sheet once as CSS after the outputs are built |
| When they reach the page | when the code that imports the sheet is loaded | the same: in the order the code imports them, and a sheet of a part that is loaded later comes with that part |
| How often | | once a page for each sheet: the element has `data-fnet-css`, and code that is loaded twice adds it once |
| Options under `css.options` (plugins, `extract`, `modules`) | applied | not applied; the build says so for each one |
| `.scss`, `.sass`, `.less` | compiled (`sass`) | not compiled; the build says so and the sheet does not reach the page |
| `x.module.css` | with the `modules` option | the class names are what the code imports; their CSS is written beside the code and is not put into the page |

A page built with either looks the same: the page of `@fnet/react-layout-asya` and of a
form, built under both and photographed in a browser at one size, gave the same picture,
byte for byte, and the tests of the frame, which read the styles in a DOM, pass on both
builds.

## Limits under the bun runtime

- `url(...)` in a sheet stays as written. In a `<style>` element a relative address is
  read from the page, not from the package; an image or a font a sheet needs has to be
  where the page finds it (`ship-files-that-are-not-code-with-the-build.md`). The node
  runtime is the same.
- A `.css` imported `with { type: "file" }` or `with { type: "text" }` is treated as a
  sheet when `css: true`: its default is the text, and it is put into the page.
- A relative `@import` with a condition (`@import "./print.css" print;`, `layer(...)`) is
  not taken in: it stays an `@import`, is read from the page, and the build says so.
- A sheet named by a relative `@import` that is not there stops the build, with the name of
  the sheet that asked for it.

## Up to 1.28.0

With the bun runtime the styles were written as `index.css` beside the code, and the code
did not load them: a page that used the package had no styles (fnetai/cli#93). Without
`css: true` that is still what a bun build does with an imported sheet.

## Related

- `which-runtimes-does-flownet-support.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `reference/forms.md`: the frame every form is drawn in brings its styles this way
