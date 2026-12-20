---
tags:
  - flownet
  - atom
  - gateway
  - app
  - forms
  - deploy
  - hosting

summary: |
  A flow project with form steps, published into an Atom with fnet deploy, opens in a browser
  at an address of that Atom: a host of its gateway that serves the folder package/dist/app/esm
  of the entry. The page of a build names every file beside it by a relative path and nothing
  else, so it runs under any host and at any path; the next fnet deploy is served by itself.
  A page that asks an API of its own project finds it when the requests are flows the Atom
  runs at addresses below the page (features: host: true, since 1.39.0). Tried with the
  Flownet CLI 1.38.1 and 1.39.0 against fnetai/atom on 2026-12-13.

queries:
  # Questions
  - "How do I open the page of a published flow at an address of an Atom?"
  - "Can an Atom serve the forms of my flow in a browser?"
  - "How do I host the app of a Flownet flow on an Atom?"
  - "Which folder of the archive does a gateway host serve for a Flownet flow?"
  - "Does the page of a flow run when it is served from another host or below a path?"
  - "Which files does the page of a flow ask for?"
  - "Does the page of a flow need a server beside it?"
  - "Does the next fnet deploy change what the address shows?"
  - "Why does my page get 405 when it sends to its API on an Atom address?"
  - "Does the page of a flow ask for a source map?"
  - "How do I stop the page of a flow asking /favicon.ico on an Atom?"

  # Noun/keyword phrases
  - "package/dist/app/esm"
  - "gateway.host serves files"
  - "entries.app dist/app/esm/index.html"
  - "hello.localhost"
  - "Atom gateway Flownet page"
  - "static hosting of a flow app"

  # Imperative/task forms
  - "Serve the app of a published flow from an Atom"
  - "Show a form flow at an address"
  - "Publish a flow and open it in a browser"

  # Symptoms
  - "405 method.unknown on a host of the gateway"
  - "favicon.ico 404 address.unknown"
  - "every path of my host answers 404"
  - "We could not send your report"
---

# Open the page of a published flow at an address of an Atom

A flow with form steps builds a page (`dist/app/esm`, the `app` flow of the project, or `main`
when there is none). Published into an Atom (`publish-a-project-into-an-atom.md`), that page
is opened in a browser at an address of the Atom, with nothing installed and no server of
the project's own. The Atom's gateway does it; a deploy has nothing to add to the archive.

Since 1.41.0 the target can write the host with the deploy, in place of step 2 below:

```yaml
    params:
      name: "@acme/hello"
      address: { at: hello.localhost, page: true }
```

(`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`).

## What to do

1. Publish the flow project: a target with `type: atom`, then `fnet deploy`.
2. In the Atom, make a host that serves the app folder of the entry. A host is an atom of the
   type `gateway.host` under the root `gateway`, made by a request about atoms
   (`contract/the-gateway.md` in `fnetai/atom` has the rules):

```sh
curl -s "$ATOM_URL/api/v1/urn/gateway" -H "Authorization: Bearer $ATOM_TOKEN"       # { "id": "<id of gateway>", ... }

curl -s -X POST "$ATOM_URL/api/v1/atoms" -H "Authorization: Bearer $ATOM_TOKEN" -H 'Content-Type: application/json' \
  -d '{"parent_id":"<id of gateway>","doc":{"name":"hello.localhost","type":"gateway.host",
       "serves":{"files":{"of":"@acme/hello","version":"^1.0.0","folder":"package/dist/app/esm"}}}}'
```

3. Open `http://hello.localhost:<port>/`.

The folder is `package/dist/app/esm` because the archive of a deploy is packed as for npm,
so its paths begin with `package/`, and the page is where the version says of itself:
`entries.app` is `dist/app/esm/index.html`. An Atom on this machine answers every name that
is one label under `localhost`; elsewhere the names are said in its start settings.

An address below a host (an atom of the type `gateway.address`, named by one part of a path)
serves the same way: `http://hello.localhost:<port>/report/` can be the page of another entry.

## Why the page runs wherever it is put

What a build writes into `dist/app/esm`:

| File | Is | When |
| --- | --- | --- |
| `index.html` | the page: one element, three lines that import `./index.js` and start the flow, and since 1.42.0 the icon, written into the page (`give-the-page-of-a-project-an-icon.md`) | always |
| `index.js` | everything else in one file: the flow, React, the forms, and their styles | always |
| `index.js.map` | the source map of `index.js` | the bun runtime, unless the project says `sourcemap: none` or `false` (since 1.42.0) |
| `chunk-<hash>.js` | code the project loads later with `import()` | when the project does so (bun runtime) |
| `<name>-<hash>.png`, `.svg`, ... | a picture a form of the project imports | when the project does so (bun runtime) |
| `index.css` | a style sheet a form of the project imports; no page links it | a bun project that does not say `css: true` (with it the sheet is inside `index.js`: `bring-a-style-sheet-with-a-node.md`) |
| `icon.svg`, `icon.png`, ... | the icon the page names, under the name of its file | when `features.app.icon` names a file of the project (since 1.42.0) |

Every one is named by a relative path (`./index.js`, `./chunk-<hash>.js`, `./logo-<hash>.png`).
The page names no host, no absolute path and no base (unless the project names its icon by
an address: `icon: /favicon.ico`, `icon: https://...`), keeps no cookie and nothing in the
browser's storage, has no service worker, and loads no font: the published forms use the
fonts of the system. So it runs under any host and at any path that ends with `/`; the
gateway sends `/report` on to `/report/`, which is what makes the files beside the page found.

The way back of a flow (`features: back`) uses the history of the browser without changing
the address, so a reload asks the same path again: no fallback page is needed.

The script does not name its source map (a bun build ends it with `//# debugId=`, not with
`sourceMappingURL`), so a browser never asks for `index.js.map`. Since 1.42.0 a project that
says `sourcemap: linked` gets a script that ends with `//# sourceMappingURL=index.js.map`, a
relative address like the others; one that says `sourcemap: none` has no map in the archive
(`say-whether-a-build-writes-source-maps.md`).

## The next deploy

A host that names a range (`"version": "^1.0.0"`) finds the highest version again at each
request. `fnet deploy` publishes the next version, and the next request gets its page:
nothing is sent to the gateway. To keep an address on one version, name that version.

## A page that asks an API of its own project

A project can hold a page and a server in one flows file (`fnet-reference` `flow/06`,
`fnetai/damage-report`): the page sends to `/api/...`, and the server flow of the same
project answers. An address that serves files runs nothing, so such a request is answered
`405` (`method.unknown`) for a `POST` or a `PUT`, and `404` for a `GET` that names no file.
The page itself opens and runs up to that request; `damage-report` then shows what it shows
when its server is down.

What answers such a request in an Atom is a flow, run at an address below the page's host:
the project says `features: host: true`, each request of the page is a flow that takes the
JSON the page sends and returns the answer, and an administrator of the Atom lets the
version run (`build-the-one-file-an-atom-runs.md`, "A page and its flow, from one project";
tried with CLI 1.39.0). A server written with `@fnet/node-express` is not run by an Atom: it
runs where it ran before (`fnet cli`), and serves the page itself. A request that sends a
file's bytes (a photo) has no flow to go to yet.

## What does not work there

A page written to reach its API by a path that begins with `/` reaches the root of the
host, also when the page lies below an address.

**The icon.** Up to 1.41.0 the page named no icon: a browser asked `/favicon.ico` at the root
of the host by itself, the gateway answered `404`, and the console of the browser showed one
error for each visit. Since 1.42.0 the page has Flownet's mark, written into the page itself,
and asks nothing. `features.app.icon` names another: a file of the project is copied beside
the page and named by a relative address, so it is found under any host and path; `false`
writes `<link rel="icon" href="data:,">`
(`give-the-page-of-a-project-an-icon.md`; tried from a static server, not from an Atom).

## What was tried

On 2026-12-13, on macOS, with the Flownet CLI 1.38.1 and `fnetai/atom` at `cef31ec` started
with `bun try/local.ts`, the pages opened by name in Chrome 159 without a window, every
request and every line of the console recorded:

| Project | Runtime | Archive | Seen |
| --- | --- | --- | --- |
| three `form:` steps of `@fnet/form-dialog` | bun | 8 files, 225,775 bytes | the three screens, one after the other |
| the same flow | node (rollup, removed) | 6 files, 86,456 bytes | the three screens |
| `fnetai/damage-report` (12 screens, nine published forms) | bun | 17 files, 343,583 bytes | nine screens up to sending; the send answered `405`, and the page said it could not send |
| a form of the project that imports a PNG, an SVG, a JSON file and has an `import()` | bun | 23 files, 198,266 bytes | both pictures, the data and the late code, at the root of a host and below `/files/` |

Each file was answered with its type (`text/html`, `text/javascript`, `image/png`,
`image/svg+xml`), and no request but the icon and the API was refused. A word of the first
flow was changed and deployed again: the host showed the new version at the next request.

Not tried: Firefox and Safari, a browser with a window, an Atom behind TLS and a name of its
own, an address that is not public, and a project built with `features.app.format: iife`.

Related: `publish-a-project-into-an-atom.md`, `reference/deploy.md` ("The atom target"),
`reference/forms.md`, `give-the-page-of-a-project-an-icon.md`,
`say-whether-a-build-writes-source-maps.md`.
