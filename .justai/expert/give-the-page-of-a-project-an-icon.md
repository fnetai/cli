---
tags:
  - flownet
  - app
  - page
  - icon
  - favicon
  - build

summary: |
  Since the Flownet CLI 1.42.0 the page a build writes (dist/app/esm/index.html) has an icon:
  Flownet's own mark, written into the page itself as a data address, so nothing is asked of
  the host. features.app.icon names another: a file of the project is copied beside the page
  and named by a relative address (./icon.svg), so it is found under any host and path; an
  address (https://..., /favicon.ico, data:...) is named as written; false or none writes
  href="data:,", and the page has no icon. Up to 1.41.0 the page named none, and a browser
  asked /favicon.ico at the root of the host on every visit. Both runtimes, flow and node
  projects.

queries:
  # Questions
  - "How do I give the page of my flow an icon?"
  - "Which icon does the page of a flow show in the browser tab?"
  - "How do I change or remove the Flownet icon of my page?"
  - "My server answers /favicon.ico: why does the page show another icon?"
  - "Where is the logo of Flownet?"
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
  - "a file of that name beside the page is the build's own"
  - "The page has Flownet's icon"
  - "the tab shows a dark square with blue, amber and red bars after I updated the CLI"
  - "What does the Flownet mark look like, and what does it mean?"
  - "Is Flownet part of the justai family of marks?"
---

# Give the page of a project an icon

Since the Flownet CLI 1.42.0 the page a build writes, `dist/app/esm/index.html`, has an icon:
Flownet's own mark, until the project names another. The project file names it under
`features.app`:

```yaml
# fnet.yml or fnode.yml
features:
  app:
    icon: ./src/assets/icon.svg
```

| `features.app.icon` | The page |
| --- | --- |
| not said, or `true` | Flownet's mark, written into the page itself: `<link rel="icon" href="data:image/svg+xml,..." type="image/svg+xml" />`. No file beside the page and no request |
| a file of the project | the file is copied beside the page (into `features.app.dir`, `dist/app/esm` by default) and named by a relative address: `<link rel="icon" href="./icon.svg" type="image/svg+xml" />` |
| an address (`https://...`, `//cdn...`) or a `data:` URL | named as written; nothing is copied |
| an address at the host of the page (`/favicon.ico`, `/static/icon.png`) | named as written: what the server of the page answers there. `/favicon.ico` is what a browser asked by itself up to 1.41.0 |
| `false`, `none` | `<link rel="icon" href="data:," />`: the page has no icon, and the browser does not ask `/favicon.ico` |
| a file that is not there, a file named as an output of the build (`index.js`), a path of this machine from its root (`/Users/me/icon.svg`, where a file is), or anything else | `Warning: icon: ...`, and the page has Flownet's mark |

The path is read from the folder of the project file (where `fnet.yml` or `fnode.yml` is), so
`./src/assets/icon.svg` is the file of the project and not a file of `.workspace/`. The file
keeps its name beside the page. The `type` follows its ending: `.svg` `image/svg+xml`,
`.png` `image/png`, `.ico` `image/x-icon`, and `.gif`, `.jpg`, `.webp`, `.avif`, `.bmp`; for
another ending the link has no `type`. An address gets the `type` of the ending of its path,
when it is one of these.

`icon` is read in the map form of `app`. A project with no page (`app: false`, or
`app: { enabled: false, icon: ... }`) gets nothing and no warning. A flow without form steps
still has a page unless it says `app: false`, and the icon goes with it.

## Flownet's own mark, and what changed in 1.42.0

Up to 1.41.0 the page named no icon. A browser then asked `/favicon.ico` at the root of the
host by itself, on every visit and also when the page lay below a path; `fnet app`, an address
of an Atom and most servers answered `404`, and the console showed one error for each visit.

Since 1.42.0 a page that says nothing has Flownet's mark. It is written into the page as a
data address (about three thousand bytes of `index.html`), not as a file: it is there under any
host and path, nothing is asked for it, and the `404` is gone.

**What a project that was built before sees.** A page whose own server answers
`/favicon.ico` showed that icon in the tab; built with 1.42.0 it shows Flownet's mark, since
a page that names an icon is not asked for another. To have the server's icon again:

```yaml
features:
  app:
    icon: /favicon.ico
```

and to have none, without the request: `icon: false`.

**Under a Content-Security-Policy.** A host that sends a policy whose `img-src` does not
allow `data:` (`img-src 'self'`) refuses an icon that is a data address: Flownet's mark, and
the empty one of `icon: false` too. The page works as before, the tab has no icon, and the
browser writes one error to the console for each visit (seen in Chrome 159 with
`img-src 'self'`), and sends one report where the policy names a place for reports. Under
such a policy name a file of the project (`icon: ./src/icon.svg`, asked of the host itself)
or `icon: /favicon.ico`. An Atom's gateway sends no such policy today.

**The mark.** Flownet's mark is one of the justai family of marks (app.zone, pin.games,
justai, cityinmotion, and Flownet and Atom with it): drawn with the family's one part, a bar
of one thickness with rounded ends, in its colours, around a cream core. Two lines at 30°
meet on the axis at the tip. On each lies a long bar (blue) and, after a gap, an arm of the
tip (red: pin.games' 60° vertex). On a parallel line nearer the axis lies a short bar
(amber). The core sits between them: one step, and the way on. A page names it on the
family's dark tile, without the carve the large mark has (at 16 to 32 px it is a fraction
of a pixel).

**One file.** The mark is `template/icon.svg` of the CLI, Flownet's one face. The address in a
page is worked out from that file at each build and written nowhere by hand, so a mark drawn
again reaches every page with its next build. (The rule that one drawing has one file, and
that a copy written by hand goes stale without a word, is the justai family's:
`how-an-app-zone-icon-is-lit.md` in `justai-pro/app-zone`; the family's marks are described in
`the-family-of-marks.md` there.)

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
| three `form:` steps | bun | not said, built with 1.41.0 | `index.html`, `index.js`, `/favicon.ico` 404 (also when the page was below `/some/where/`) |
| the same | bun | not said, 1.42.0 | `index.html`, `index.js` below `/some/where/`; no request for an icon, no error in the console. The address in the page, opened by itself, drew the mark at 16, 32, 64 and 128 px |
| the same | bun | `./src/icon.svg` | `index.html`, `index.js`, `icon.svg` 200 `image/svg+xml`; at the root and below `/some/where/` (asked as `/some/where/icon.svg`); no `/favicon.ico` |
| the same | bun | `false` | `index.html`, `index.js`; no request for an icon |
| the same | node | `./src/icon.svg` | `index.html`, `index.js`, `icon.svg` 200, below `/some/where/` |
| a node of one function (`fnode.yml`), its page | bun | `./src/icon.svg` | `index.html`, `index.js`, `icon.svg` 200 |

`https://...`, `//cdn...`, `/favicon.ico` and `data:` were built and the link read in
`index.html`, as were `true`, a file that is not there, a number and a file named
`index.js.map` (each of the last three with its warning and Flownet's mark); they were not
opened in a browser. Not tried: Firefox and Safari (an icon that is an SVG at a data address
is the question there), a browser with a window, where the tab itself is seen, and a page
left out with its icon.

The example `fnet-reference` `form/40` names an icon for its tag
(`t::form-40::s::app.icon: ./src/assets/icon.svg`); its play plays the form, and the icon is in
its build.

## Related

- `open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`
- `ship-files-that-are-not-code-with-the-build.md`
- `what-do-the-warnings-of-fnet-build-mean.md`
- `reference/forms.md`
