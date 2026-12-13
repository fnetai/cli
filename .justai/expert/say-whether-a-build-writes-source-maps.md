---
tags:
  - flownet
  - build
  - bun
  - sourcemap
  - package
  - app

summary: |
  With the bun runtime every output of a build gets a source map beside it (index.js.map),
  which the output does not name, so nothing finds it by itself. Since the Flownet CLI 1.42.0
  features.sourcemap says what the bun build does: nothing said or true keeps that (external),
  false or none writes no maps, linked writes them and names them at the end of each output
  (//# sourceMappingURL=index.js.map), external and inline are passed to Bun as they are. A
  flow with three form steps went from 993,240 to 358,120 bytes in dist with none. The node
  runtime (rollup) reads the key as it always did: only true writes maps there.

queries:
  # Questions
  - "How do I turn off the source maps of a bun build?"
  - "Why is index.js.map in my package?"
  - "Why does the browser never ask for index.js.map?"
  - "How do I make the source maps of a Flownet build found by the developer tools?"
  - "What does features.sourcemap do?"
  - "Does sourcemap: true do the same under bun and node?"
  - "Why is the published archive of my flow so large?"
  - "Does a linked source map change a stack trace?"
  - "Does the built code name its source map?"

  # Noun/keyword phrases
  - "features.sourcemap"
  - "sourcemap: none"
  - "sourcemap: linked"
  - "sourcemap: false"
  - "index.js.map"
  - "sourceMappingURL"
  - "debugId"
  - "source maps of a bun build"

  # Imperative/task forms
  - "Build without source maps"
  - "Name the source map in the built file"
  - "Make the package smaller"
  - "Read a stack trace against the source"

  # Symptoms
  - "Warning: sourcemap:"
  - "Warning: sourcemap: is read by the bun runtime"
  - "Warning: sourcemap: is not read; it is true, false, none, linked, external or inline"
  - "more than half of the archive is .map files"
  - "the output ends with //# debugId= and no sourceMappingURL"
  - "node --enable-source-maps shows the built file and not the source"
---

# Say whether a build writes source maps

With the bun runtime every output of a build gets a source map beside it:
`dist/default/esm/index.js.map`, `dist/cli/esm/index.js.map`, `dist/app/esm/index.js.map`,
and one for each chunk. The outputs do not name them: a bun output ends with
`//# debugId=...` and has no `//# sourceMappingURL=`. So a browser with its developer tools
open does not ask for the map, and `node --enable-source-maps` does not read it. Yet the maps
are the larger part of `dist/` and of a published archive.

Since the Flownet CLI 1.42.0 the project file says what the bun build does:

```yaml
# fnet.yml or fnode.yml
features:
  runtime:
    type: bun
  sourcemap: none
```

| `features.sourcemap` | The bun build |
| --- | --- |
| not said | a map beside each output, not named by it (`external`), as up to 1.41.0 |
| `true` | the same as not said |
| `false`, `none` | no maps |
| `linked` | a map beside each output, and each output ends with `//# sourceMappingURL=<file>.map` |
| `external`, `inline` | Bun's own words, passed as they are (`inline`: the map is inside the output) |
| anything else | `Warning: sourcemap: ... is not read`, and the build goes on as if nothing was said |

It holds for every output the bun build writes: the library, the program, the page and the
chunks. The one file an Atom runs (`dist/host/esm/index.js`, `features: host: true`) never has
a map, whatever the key says.

`true` means "as today" so that a project written for the node runtime, which says `true` to
get maps there, builds to the same bytes under bun as before.

## The node runtime

The node runtime (rollup) reads the key as it always did: `sourcemap: true` writes a map beside
each output and names it (`//# sourceMappingURL=index.js.map`, what bun calls `linked`); without
it no maps are written. `false` and `none` are what nothing says there. The other words are
the bun runtime's: the node build writes no maps for them and says
`Warning: sourcemap: "linked" is read by the bun runtime; the node runtime writes maps only for sourcemap: true`.
A word that is none of them (`sourcemap: yes`) is said so there too: `Warning: sourcemap: "yes" is not read; the node runtime writes maps for sourcemap: true and none otherwise`.

## What each one gives

Built with the CLI from source on 2026-12-13 (bun 1.4.5):

| Project | not said | `none` | `linked` | `inline` |
| --- | --- | --- | --- | --- |
| a flow with three `form:` steps of `@fnet/form-dialog` | 7 files, 993,240 bytes, of which maps 634,982 | 4 files, 358,120 bytes | 7 files, 993,342 bytes | not tried |
| a node of one function | 7 files, 11,828 bytes | 4 files, 4,175 bytes | 7 files, 11,930 bytes | 4 files, 14,490 bytes |

For the node, `true` and `external` gave the same bytes as nothing said, `false` the same as
`none`; for the flow they were not tried.

`linked` adds one line to each output and changes nothing else. Two builds of the same project
gave the same bytes in `dist/` with each value
(`does-the-same-project-build-to-the-same-bytes.md`).

## What `linked` changes

- **The page.** Opened in headless Chrome 159, the browser's debugger reported
  `sourceMapURL: "index.js.map"` for the script of a linked build, and an empty one for a build
  that says nothing. The map was answered at `./index.js.map` beside the page, at the root of a
  host and below a path. It names 21 sources (the project's generated code and the packages in
  the page) and holds their text (`sourcesContent`). That the developer tools then ask for it
  by themselves was not seen: a browser without a window has no developer tools open.
- **A stack trace.** An error thrown in the function of a node, called through the built library:

| Run with | not said (`external`) | `linked` |
| --- | --- | --- |
| `bun` | `dist/default/esm/index.js:4:15` | the same |
| `node` | `dist/default/esm/index.js:4:11` | the same |
| `node --enable-source-maps` | `dist/default/esm/index.js:4:11` | `src/index.js:7:30`, the project's own file and line |

  The built program (`dist/cli`) prints the message of an error, not its stack, so it printed
  the same with both.

The maps name the sources by a path from the output (`../../../../src/index.js` for the Core of a
node), which points out of the package once it is published; Node.js then shows that path, and
the text of the source is in the map. A published map carries the text of the project's
sources, with or without `linked`; `none` leaves them out.

## Up to 1.41.0

The bun build wrote `external` maps for every output and could not be told otherwise;
`features.sourcemap` was read only by the node runtime. So a bun project that already said
`sourcemap: false` got maps all the same up to 1.41.0, and gets none since 1.42.0: the one
case where a project that says the key builds to other files than before.

## Related

- `which-runtimes-does-flownet-support.md`
- `does-the-same-project-build-to-the-same-bytes.md`
- `open-the-page-of-a-published-flow-at-an-address-of-an-atom.md`
- `what-do-the-warnings-of-fnet-build-mean.md`
