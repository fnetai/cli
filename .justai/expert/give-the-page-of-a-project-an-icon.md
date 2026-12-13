---
tags:
  - flownet
  - app
  - page
  - icon
  - favicon
  - build

summary: |
  The page a build writes (dist/app/esm/index.html) names no icon, so a browser asks
  /favicon.ico at the root of the host on every visit, and most hosts answer 404. Since the
  Flownet CLI 1.42.0 features.app.icon names one: a file of the project is copied beside the
  page and named by a relative address (./icon.svg), so it is found under any host and path;
  an address (https://..., data:...) is named as written; false or none writes
  href="data:,", and the browser stops asking. Without the key the page is as it was. Both
  runtimes, flow and node projects.

queries:
  # Questions
  - "How do I give the page of my flow an icon?"
  - "How do I set the favicon of a Flownet app?"
  - "Why does my page ask for /favicon.ico?"
  - "Why is there a 404 for favicon.ico in the console?"
  - "How do I stop the browser asking /favicon.ico?"
  - "Where does the icon of the page go in dist?"
  - "Does the icon work when the page is below a path?"
  - "Why does my server's favicon.ico still show?"

  # Noun/keyword phrases
  - "features.app.icon"
  - "app: icon:"
  - "favicon"
  - "<link rel=\"icon\">"
  - "href=\"data:,\""
  - "icon of the page"

  # Imperative/task forms
  - "Give the page an icon"
  - "Use an SVG as the icon of the page"
  - "Turn off the favicon request"
  - "Name an icon on a CDN"

  # Symptoms
  - "Failed to load resource: the server responded with a status of 404 (Not Found) (favicon.ico)"
  - "GET /favicon.ico 404"
  - "Warning: icon:"
  - "Warning: icon: app.icon is ..., and no file is there"
  - "Warning: icon: app.icon is ..., which is not read"
---

# Give the page of a project an icon

The page a build writes, `dist/app/esm/index.html`, names no icon. A browser then asks
`/favicon.ico` at the root of the host by itself, on every visit and also when the page lies
below a path. `fnet app`, an address of an Atom and most servers answer `404`, and the console
of the browser shows one error for each visit.

Since the Flownet CLI 1.42.0 the project file names the icon, under `features.app`:

```yaml
# fnet.yml or fnode.yml
features:
  app:
    icon: ./src/assets/icon.svg
```

| `features.app.icon` | The page |
| --- | --- |
| not said | names no icon, as up to 1.41.0 |
| a file of the project | the file is copied beside the page (into `features.app.dir`, `dist/app/esm` by default) and named by a relative address: `<link rel="icon" href="./icon.svg" type="image/svg+xml" />` |
| an address (`https://...`) or a `data:` URL | named as written; nothing is copied |
| `false`, `none` | `<link rel="icon" href="data:," />`: the page has no icon, and the browser does not ask `/favicon.ico` |
| a file that is not there, or anything else | `Warning: icon: ...`, and the page names no icon |

The path is read from the folder of the project file (where `fnet.yml` or `fnode.yml` is), so
`./src/assets/icon.svg` is the file of the project and not a file of `.workspace/`. The file
keeps its name beside the page. The `type` follows its ending: `.svg` `image/svg+xml`,
`.png` `image/png`, `.ico` `image/x-icon`, and `.gif`, `.jpg`, `.webp`, `.avif`, `.bmp`; for
another ending the link has no `type`. An address gets the `type` of the ending of its path,
when it is one of these.

`icon` is read in the map form of `app`. A project with no page (`app: false`, or
`app: { enabled: false, icon: ... }`) gets nothing and no warning. A flow without form steps
still has a page unless it says `app: false`, and the icon goes with it.

## Why nothing is written by default

A project whose own server answers `/favicon.ico` shows that icon today. A link written into
every page would hide it, so the page names an icon only when the project says one.

## What is copied, and how

| Runtime | The icon file |
| --- | --- |
| bun | `build.js` copies it next to `index.html` when it writes the page. A page that is left out (a terminal flow whose page cannot be built) has its folder removed, the icon with it (so the code says; not tried) |
| node (rollup) | one more target of the copy the build already does for `index.html` (`rollup-plugin-copy`) |

The targets a project names under `features.copy` are not changed by it: they are copied as
before, after the page and its icon. Under the node runtime a project that says `copy: false`
copies nothing, not the page either, so it gets no icon file; under the bun runtime the page
and its icon are copied whatever `copy` says.

## What was tried

On 2026-12-13, built with the CLI from source and served by a static server, opened in
Chrome 159 without a window, every request recorded by the server:

| Project | Runtime | `icon` | Requests of the page |
| --- | --- | --- | --- |
| three `form:` steps | bun | not said | `index.html`, `index.js`, `/favicon.ico` 404 (also when the page was below `/some/where/`) |
| the same | bun | `./src/icon.svg` | `index.html`, `index.js`, `icon.svg` 200 `image/svg+xml`; at the root and below `/some/where/` (asked as `/some/where/icon.svg`); no `/favicon.ico` |
| the same | bun | `false` | `index.html`, `index.js`; no request for an icon |
| the same | node | `./src/icon.svg` | `index.html`, `index.js`, `icon.svg` 200, below `/some/where/` |
| a node of one function (`fnode.yml`), its page | bun | `./src/icon.svg` | `index.html`, `index.js`, `icon.svg` 200 |

`https://...` and `data:` were built and the link read in `index.html`; they were not opened in
a browser. Not tried: Firefox and Safari, a browser with a window, a page left out with its icon.

The example `fnet-reference` `form/40` names an icon for its tag
(`t::form-40::s::app.icon: ./src/assets/icon.svg`); its play plays the form, and the icon is in
its build.

## Related

- `open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `what-do-the-warnings-of-fnet-build-mean.md`
- `reference/forms.md`
