---
tags:
  - flownet
  - atom
  - bun
  - runtime
  - built-ins
  - reference

summary: |
  A map of what Bun 1.5.0 has built in, for the agents and developers who build Flownet and
  Atom on Bun: for each built-in or family, what it does, which Node API or npm package it
  replaces, its sharp edge (checked with a `bun -e` probe), and the official page. Reach for a
  built-in before adding a package: one runtime, fewer dependencies, speed, and the code we
  test is the code the compiled binary runs. It also lists what Bun 1.5.0 changed (new APIs,
  bun check/lint/fmt/compile, bun test, bun build, bun install, behaviour changes, Windows,
  performance), probed on macOS and Linux. That includes the three changes Atom hit:
  toLowerCase differing between Linux and macOS, 400 for a duplicate Host header, and exit
  code 13 for a top-level await that never settles.

queries:
  # Questions
  - "Which built-in modules does Bun have?"
  - "What does Bun have built in that replaces npm packages?"
  - "Should I use a Bun built-in or an npm package?"
  - "Why do Flownet and Atom prefer Bun built-ins?"
  - "Is there a Bun built-in for this?"
  - "Does Bun have a built-in glob?"
  - "What replaces fast-glob in Bun?"
  - "How do I glob files in Bun without fast-glob?"
  - "Does Bun have a built-in YAML parser?"
  - "Does Bun parse TOML, JSON5, JSONC, JSONL or XML?"
  - "Why did Bun.YAML turn 0123 into a number?"
  - "How do I read and write a file in Bun?"
  - "How do I run a shell command in Bun?"
  - "How do I kill a process and its children in Bun?"
  - "How do I start an HTTP server in Bun?"
  - "How do I serve WebSockets in Bun?"
  - "Does Bun have a Postgres client?"
  - "How do I use SQLite in Bun?"
  - "Does Bun have a Redis client?"
  - "How do I upload to S3 from Bun?"
  - "How do I hash a password in Bun?"
  - "How do I compute a SHA-256 or HMAC in Bun?"
  - "How do I bundle or compile a program with Bun?"
  - "How do I write tests with bun:test?"
  - "How do I transpile TypeScript with Bun?"
  - "How do I compare versions in Bun without semver?"
  - "How do I deep-compare or clone objects in Bun?"
  - "How do I sleep or measure time precisely in Bun?"
  - "How do I find an executable on the PATH in Bun?"
  - "Does Bun load .env files by itself?"
  - "Does Bun render Markdown?"
  - "How do I call a C library from Bun?"
  - "How do I parse and set cookies in Bun?"
  - "Does Bun have cron?"
  - "Can Bun store a secret in the OS keychain?"
  - "Can Bun create or extract a tar or zip archive?"
  - "Can Bun resize images?"
  - "Does Bun have a headless browser?"
  - "What is bunx?"
  - "How do Bun workspaces work?"
  - "Why did my setTimeout fire immediately?"
  - "Why did bun install -g not run the postinstall script?"
  - "Why was my binary killed after I replaced it on macOS?"
  - "What changed in Bun 1.5.0 built-ins?"
  - "What changed in Bun 1.5?"
  - "What are the breaking changes in Bun 1.5?"
  - "What should I check when upgrading to Bun 1.5?"
  - "Is there a Bun 1.5.x patch release?"
  - "Why does toLowerCase differ between Linux and macOS in Bun?"
  - "Why does my FTS5 search miss on Linux but not on macOS?"
  - "Which ICU and SQLite does Bun use on macOS and on Linux?"
  - "Why does Bun return 400 for duplicate Host headers?"
  - "Does a Host header with a comma reach my Bun.serve handler?"
  - "Why does my Bun script exit with code 13?"
  - "Why does my Bun script exit right away instead of hanging?"
  - "How do I keep a Bun process alive without a server?"
  - "Why is Bun.serve not in development mode anymore?"
  - "Why does NODE_ENV=development not enable Bun.serve development mode?"
  - "Why did bun build inline NODE_ENV as production?"
  - "Why does my un-awaited expect().rejects not work in bun test?"
  - "Why is vi.mock hoisted in bun test?"
  - "What is bun compile and how is it different from bun build --compile?"
  - "Does a bun compile binary read .env?"
  - "How big is a compiled Bun binary and what does --trim do?"
  - "What are bun lint, bun fmt and bun check?"
  - "Why did my Bun shell env prefix stop applying to later commands?"
  - "Why does toLocaleDateString differ between Linux and macOS in Bun?"
  - "Why did the hash of my gzip output change after upgrading Bun?"
  - "Why does fetch send DELETE instead of GET now?"
  - "Why does os.userInfo ignore HOME in Bun?"
  - "What changed for Bun on Windows in 1.5?"
  - "How do I refresh the Bun built-ins document?"

  # Noun/keyword phrases
  - "Bun built-ins"
  - "Bun APIs"
  - "Bun global object"
  - "Bun.file"
  - "Bun.write"
  - "Bun.spawn"
  - "Bun.spawnSync"
  - "Bun.$ shell"
  - "Bun.serve routes"
  - "Bun.SQL"
  - "bun:sqlite"
  - "Bun.redis"
  - "Bun.s3"
  - "Bun.YAML"
  - "Bun.TOML"
  - "Bun.JSON5"
  - "Bun.JSONC"
  - "Bun.JSONL"
  - "Bun.XML"
  - "Bun.Glob"
  - "Bun.password"
  - "Bun.hash"
  - "Bun.CryptoHasher"
  - "Bun.CSRF"
  - "Bun.build"
  - "bun build --compile"
  - "bun:test"
  - "Bun.Transpiler"
  - "Bun.semver"
  - "Bun.inspect"
  - "Bun.deepEquals"
  - "structuredClone"
  - "Bun.sleep"
  - "Bun.nanoseconds"
  - "Bun.which"
  - "Bun.env"
  - "Bun.markdown"
  - "bun:ffi"
  - "Bun.Cookie"
  - "Bun.CookieMap"
  - "Bun.cron"
  - "Bun.secrets"
  - "Bun.Archive"
  - "Bun.Image"
  - "Bun.WebView"
  - "Bun.randomUUIDv7"
  - "Bun.gzipSync"
  - "Bun.zstdCompressSync"
  - "Bun.stringWidth"
  - "Bun.FetchSession"
  - "Bun.diff"
  - "Promise.allKeyed"
  - "Promise.allSettledKeyed"
  - "import.meta.glob"
  - "bun compile"
  - "bun check"
  - "bun lint"
  - "bun fmt"
  - "bun compile --trim"
  - "Bun 1.5.0 release notes"
  - "Bun 1.5 breaking changes"
  - "Upgrading to Bun 1.5"
  - "unsettled top-level await"
  - "exit code 13"
  - "duplicate Host header"
  - "RFC 9112 Host"
  - "ICU 79.1 Unicode 18"
  - "U+A7DD U+A7E2 U+AB6C U+AB6D"
  - "SQLite FTS5 case folding"
  - "CLDR 49"
  - "Bun.serve production mode"
  - "reusePort"
  - "vi.mock hoisting"
  - "--allow-overwrite"
  - "--css-target"
  - "bunx"
  - "bun workspaces"
  - "trustedDependencies"
  - "bun pm -g trust"
  - "TimeoutOverflowWarning"
  - "fast-glob replacement"
  - "js-yaml replacement"
  - "semver package replacement"
  - "tree-kill replacement"
  - "nanoid replacement"
  - "lodash.clonedeep replacement"
  - "dotenv replacement"
  - "better-sqlite3 replacement"
  - "execa replacement"
  - "bcrypt replacement"

  # Imperative/task forms
  - "Use a Bun built-in instead of an npm package"
  - "Replace a Node-era dependency with Bun"
  - "Glob files with Bun.Glob"
  - "Parse YAML with Bun.YAML"
  - "Run a command with Bun.spawn or the Bun shell"
  - "Serve HTTP with Bun.serve"
  - "Query Postgres or SQLite with Bun.SQL"
  - "Hash a password with Bun.password"
  - "Compile a standalone binary with bun build --compile"
  - "Replace a running binary safely on macOS"
  - "Trust a global package's postinstall in Bun"
  - "Wait longer than 24.8 days in Bun"
  - "Refresh the Bun built-ins map for a new Bun version"
  - "Upgrade a project to Bun 1.5"
  - "Keep a Bun process alive without awaiting a forever promise"
  - "Restore development mode in Bun.serve"
  - "Make lowercase matching agree between JS and SQLite FTS5"

  # Symptoms
  - "TimeoutOverflowWarning: does not fit into a 32-bit signed integer"
  - "Timeout duration was set to 1"
  - "Blocked 1 postinstall. Run `bun pm -g untrusted` for details."
  - "exit 137 after replacing a binary"
  - "Killed: 9"
  - "Bun.YAML parsed a version or zip code as a number"
  - "Snapshot creation is disabled in CI environments"
  - "Bun.Archive ReadError"
  - "EADDRINUSE from Bun.serve"
  - "ShellError: Failed with exit code"
  - "SQLite integer lost precision in Bun"
  - "formats.validate is not a function"
  - "How does input schema validation work on the Bun runtime?"
  - "Warning: Detected unsettled top-level await"
  - "400 Bad Request with two Host headers"
  - "Refusing to overwrite input file"
  - "Unclosed double quote"
  - "No \"x\" export is defined on the mock"
  - "server.development is false"
  - "toLowerCase gives a different result on Linux"
  - "EADDRINUSE with several Bun.serve processes after upgrading"
  - "password must be a string, ArrayBuffer or ArrayBufferView"
---

# Bun's built-ins

Fresh as of **Bun 1.5.0** (`bun --version`, revision `9749a871a`), checked on macOS arm64 on
2026-12-19 and 2026-12-20, and on Linux in the `oven/bun:1.5.0` image (`oven/bun:1.4.5` for a
before and after). Each sharp edge below was checked with a `bun -e` probe on 1.5.0 unless it
says "per the Bun docs" or "per the release notes".

**Refresh it** when the Bun version changes. Before each release of the CLI, the version pinned
in its workflows (`bun-version:` under `.github/workflows/`) is compared with the latest
(`npm view bun version`). When it moves: list the globals again
(`bun -e 'console.log(Object.keys(Bun).sort())'`), re-run the probes of the edges below, read
the release notes, and change the version line above.

## Why built-ins first

Flownet and Atom (avioos) are developed on Bun. Flownet's runtimes are Bun and Rust only, for
flow (`fnet`) and node (`fnode`) projects alike. The Node.js runtime is removed in 1.x, with no
compatibility layer (the owner's decision of 2026-12-20). An old project that breaks on Bun is reported as a
fnetai/cli issue and fixed on Bun. So the first question before a dependency is: does Bun
already do it?

- **One runtime.** A built-in is there wherever Bun is: in `bun test`, in `fnode cli`, in a
  binary from `fbin compile`, in an Atom.
- **Fewer dependencies.** No package to install, pin, audit, trust or bundle.
- **Speed.** Most are native code (Zig, C++, Rust).
- **Parity.** What we test is what we ship: the compiled binary carries the same Bun.

Keep a package when the built-in lacks what you need (e.g. `semver.inc`), and say why. Flownet
and Atom code calls the built-ins directly. Only a library that is also published for use
outside Bun guards the call: `globalThis.Bun?.YAML ? Bun.YAML.parse(t) : fallback(t)`.

## New in 1.5.0

What changed in Bun 1.5 (released 2026-12-18). No 1.5.x patch is out yet: on 2026-12-20
`npm view bun versions` ends at `1.5.0` and a `1.5.0-canary`. When a patch ships, add it here and
rename this section "New in 1.5.x". The 1.5.0 post also rolls up 1.4.1 to 1.4.5; an item from
one of those carries its version. "Probed" means run on macOS arm64 and, where it says so, in the
Linux images; everything else is per the release notes:
<https://bun.com/blog/bun-v1.5.0> (its "Upgrading to 1.5" part lists the breaking changes).

### Three changes Atom hit

1. **`toLowerCase` gives different results on Linux and macOS for four code points.** Linux Bun
   1.5.0 ships its own ICU 79.1 (`process.versions.unicode` is `18.0`). On macOS, Bun uses the
   system ICU and SQLite (ICU 78.1, Unicode `17.0` on this Mac). Probed: on Linux 1.5.0, U+A7DD,
   U+A7E2, U+AB6C and U+AB6D lowercase to U+0277, U+027C, U+AB4B and U+AB4C. On macOS, and on
   Linux 1.4.5 (ICU 78.3), they stay unchanged. SQLite FTS5's own case folding leaves them
   unchanged on both systems. So on Linux, an FTS5 `MATCH` with a query lowered by `toLowerCase`
   found 0 rows where the stored text was the original (macOS: 1 row).
   For Flownet/Atom: don't lowercase a search query in JS and then match it against
   SQLite-folded text. Let one side do the folding for both, and run search tests on Linux as
   well as macOS.
2. **A request with two `Host:` lines gets 400 before the handler runs.** RFC 9112 §3.2 allows
   exactly one Host. Probed with `Bun.serve({ port: 0 })` and a raw `Bun.connect` socket. With
   two `Host` lines, 1.5.0 answered `400 Bad Request` on macOS and Linux, and the handler never
   ran. Linux 1.4.5 answered 200 and the handler saw `a, b`. A single `Host: a, b` line still
   reaches the handler as `a, b`. A request with no Host was 400 in both versions. The release
   notes don't list this change on its own; it is part of their HTTP/1.1 security fixes.
   For Flownet: the A2A server's Host allow-list (`refused` in
   `template/fnet/bun/src/cli/v2/modes/a2a/server.njk`) never sees a doubled Host. When that
   list is on (by default on loopback, or with `hosts:`), a single `a, b` still reaches it,
   matches no allowed name, and is refused with 403.
3. **A top-level `await` that can never settle exits with code 13.** Before, the process hung.
   Now Bun prints `Warning: Detected unsettled top-level await at <file>:<line>` and exits 13,
   as Node does. Probed: `await new Promise(() => {})` exited 13 within 0.01 s; Linux 1.4.5 hung
   until `timeout` killed it (124). Only a live handle keeps the process up. A
   `process.on("SIGTERM")` listener alone did not (13). A pending timer did only until it fired
   (13 after 300 ms). A listening `Bun.serve` did. A module that ran `await import()` on such a
   file exited 13 too, and its `finally` block did not run. A parent that spawned such a file
   and allowed it 5 s saw `exited` resolve to 13 after 12 ms. `--watch` and `--hot` don't change
   this (per the release notes). To stay alive on purpose, hold a handle
   (`setInterval(() => {}, 60_000)`), not a promise.
   For Flownet/Atom: a loader that waits for a child with a timeout now sees an immediate exit
   13, not a timeout; read 13 as "its top-level await could not finish". Where our generated
   code parks a run on `new Promise(() => {})` (`template/common/end-tree.js` during SIGINT/SIGTERM
   shutdown, `questions.njk` while a question waits), something else already holds the event
   loop: the children being shut down, or the server/caller waiting for the answer. The
   call-bin, pipeline and receive-ask tests pass on 1.5.0. New code that parks must keep such a
   handle too.

### New APIs

- `Bun.diff`: `lines`, `words`, `chars`, `arrays`, `hunks`, `createPatch`, `parsePatch` and
  `applyPatch`. Probed: `Bun.diff.lines("a\nb\n", "a\nc\n")` gave an unchanged, a removed and an
  added part.
- `Promise.allKeyed(obj)` and `Promise.allSettledKeyed(obj)` work like `Promise.all` and
  `allSettled` over an object's values and return an object with the same keys. Probed.
- `import.meta.glob("./m/*.js", { eager: true })` returns modules keyed by path; without
  `eager`, it returns a loader function per path. Probed. `import source` for WebAssembly is new
  too (per the release notes).
- `Bun.Archive` reads and writes zip (`Bun.Archive.write("a.zip", files)`, or
  `new Bun.Archive(Bun.file(p))`), with a `password` option.
- `Bun.Glob` understands extglobs (`+(a|b).js`) and brace ranges (`f{1..3}.js`). Probed: both
  matched.
- `Bun.redis` returns binary replies with `{ buffer: true }`. `Bun.SQL` adds query cancel,
  `COPY` streams and camelCase transforms (1.4.4 and 1.5.0). WebSockets get `pause()` and
  `resume()`.
- Smaller additions: `--disallow-code-generation-from-strings=strict`, a `level` option on
  `CompressionStream`, `If-Range`, Happy Eyeballs in `fetch`, and `development.allowedHosts` in
  `Bun.serve`.
- Rolled up from 1.4.x: HTTP/2 in `Bun.serve` (`http2: true`, 1.4.1; no WebSockets, server push
  or trailers), `Bun.FetchSession` (1.4.3), `Bun.write(path, response)` streaming to disk
  (1.4.1), user-defined functions in `bun:sqlite` (1.4.4), and `Bun.ModuleGraph` (1.4.3,
  experimental, not a sandbox).
- Node.js: Bun reports Node 26.12.1 (`process.version` was `v26.12.1` in the probe), and
  `NODE_MODULE_VERSION` is still 147, so native addons need no rebuild. New: `util.diff()`,
  `crypto.argon2()`, zip in `node:zlib`, `perf_hooks` histograms, and `undici:*` diagnostics
  channels.

### Tooling: `bun check`, `bun lint`, `bun fmt`, `bun compile`

- `bun check` is a built-in type checker (a port of typescript-go) that follows TypeScript 7.1,
  with no way back to older rules. Its default `target` is `es2026`. `-i` checks incrementally.
  With `incremental` or `composite` in `tsconfig.json`, it writes
  `tsconfig.bun-check.tsbuildinfo`, so add `*.tsbuildinfo` to `.gitignore`. Since 1.4.3,
  `--check` on `bun run`, `bun test` and `bun build` stops on a type error.
- `bun lint` has 1,048 rules and reads existing ESLint and oxlint configs. It supports
  `--type-aware`, `--fix`, `--doctor` and a `[lint]` section in `bunfig.toml`, and exits 2 when
  a rule needs type information it lacks.
- `bun fmt` accepts Prettier and oxfmt configs. It supports `--check`, `--staged`, `--changed`
  and a `[fmt]` section in `bunfig.toml`.
- `bun compile` (or `Bun.build({ compile: { aot: true } })`) compiles JS and TS ahead of time
  into a native executable. A type error fails the build. Probed: a hello world came to 53.3 MB,
  and 19.5 MB with `--trim`. Unlike `bun build --compile`, it does not read `.env` or
  `bunfig.toml`. In the probe, a `.env` in the working folder set `FOO` for a
  `bun build --compile` binary but not for a `bun compile` binary;
  `--compile-autoload-dotenv` (`compile.autoloadDotenv: true`) makes it read `.env` again, with
  the same variables. The file does not depend on the processor of the build machine: the same
  program was byte for byte the same from six x64 processors, with and without AVX-512, and ran on
  an emulated Haswell. `--explain` lists slow lines,
  and `--no-compile-runtime` writes only the compiled code (it needs the same Bun to run).
- `bun check`, `bun fmt`, `bun lint` and `bun compile` now run Bun's own commands. A
  `package.json` script with one of those names runs only through `bun run <name>`. The CLI has
  no scripts with those names.

### `bun test`

- Async assertions (`.resolves`, `.rejects`, async `toThrow()`) return a promise and must be
  `await`ed. Probed: the assertion returned a `Promise`, and the next line ran first.
- Vitest files run without Vitest installed, and the `vi` API grew to 45 functions. `vi.mock`
  and `jest.mock` are hoisted above the imports. Probed: reading an export that the factory did
  not return threw `No "other" export is defined on the mock of "./dep.js"`. `mock.module` is
  not hoisted. Module mocks, spies and fake timers no longer leak into other test files; put
  shared setup in a `--preload` script.
- Importing from `"vitest"` now behaves like Vitest, not like an alias of `bun:test`: the first
  test argument is a context, mocks are cleared before each test, and hooks time out after 10 s.
  Import from `bun:test` to keep the old behaviour.
- New: `test.extend` fixtures, `expect.poll`, `expect.soft`, `--environment` (jsdom or
  happy-dom), `--isolate=modules`, `--files-from` and JUnit reporter options. `--parallel`
  workers get the runtime flags, and `--coverage` no longer counts skipped branches as covered.

### `bun build`

- Production by default, even without `NODE_ENV` and even with `--watch`. Probed:
  `process.env.NODE_ENV` was inlined as `"production"`. Use `--development` or
  `development: true` for a dev build.
- A build refuses to overwrite one of its own input files. Probed: `Refusing to overwrite input
  file "e.js"`. Pass `--allow-overwrite` to allow it.
- New: `--dts` (type checks first and needs `--outdir`), `--library` (writes a `package.json`
  ready to publish), the loaders `binary`, `base64`, `dataurl`, `copy`, `empty`, `local-css` and
  `global-css`, glob entry points, and plugin APIs (`build.resolve()`, `pluginData`,
  `onDispose()` ...).
- Changed: the default CSS target is now Chrome 111, Firefox 114 and Safari 16.4 (set
  `--css-target` for older browsers). A bundled `import * as` object is read-only and throws on
  assignment. `onResolve` compares namespaces the way esbuild does. Macros run on their own
  thread. Output and hashes differ. Top-level `this` is `undefined`. Since 1.4.1, bundles are up
  to 79% smaller.
- `bun build --compile` executables are bigger. Probed: a hello world came to 139.5 MB, and
  71.5 MB with `--trim`.

### `bun install`

Per the release notes:

- 133 install issues are fixed. Hoisted installs from a warm cache are up to 3.8x faster on
  Linux (1.4.4).
- `bun.lock` can be migrated from a Yarn Berry lockfile (1.4.4).
- New: `bun pm fetch`, `--offline`, `bun publish --recursive`/`--filter`, `packageExtensions`,
  and retries with backoff that respect `Retry-After` (1.4.x).
- On Linux, only the libc build of the current system is installed. Pass `--libc musl` or
  `--libc '*'` when `node_modules` is copied to a system with a different libc.
- `"trustedDependencies": []` turns off Bun's default trusted list. `--frozen-lockfile` fails
  when a direct dependency is out of range. Git 2.24 or newer is required.
- From 1.4.x: unknown flags are rejected, `bun publish` needs `--tag` for a prerelease, and
  `--provenance` errors.

### Other behaviour changes

- **`Bun.serve`**: production by default. Probed: `server.development` was `false` even with
  `NODE_ENV=development`, and `true` with `development: true`. `development: false` no longer
  turns on `reusePort`; set `reusePort: true` for several processes on one port, or they get
  `EADDRINUSE`. Probed: a missing `Bun.file` answered 404 (it was 500) and an unknown method
  (`LIST`) answered 501. Per the release notes: a forbidden file answers 403; streamed responses
  are chunked; `idleTimeout` closes a connection after 10 to 14 s; `server.stop()` waits for
  HTTP/2 and HTTP/3 connections (`stop(true)` doesn't).
- **`fetch`**: it sends the method you ask for. Probed on Linux: 1.4.5 sent `LIST` and `Delete`
  as `GET`; 1.5.0 sent `Delete` as `DELETE`, and `LIST` reached the server. Per the release notes: it
  tries the next address after 250 ms; `localhost` skips the system resolver; a truncated
  compressed body resolves with partial data (use `decompress: false` to be strict); `ca: []`
  trusts no certificate. From 1.4.x: error codes are errno names (`ECONNREFUSED`); TLS is
  checked against the URL, not a custom `Host` header; mutual TLS needs `requestCert: true`.
- **Bun Shell**: `A=1 cmd` sets `A` only for that command (probed: a later `echo $A` printed
  nothing), so use `export A=1` for the commands after it. An unclosed quote is an error.
  Probed: `Unclosed double quote`. Per the release notes, this applies to `package.json`
  scripts on Windows as well.
- **`os.userInfo()`** on macOS and Linux reads the system user database. Probed with
  `HOME=/tmp/fakehome USER=nobodyx`: `userInfo()` still gave the real user and home, while
  `os.homedir()` gave `/tmp/fakehome`.
- **Intl** uses CLDR 49 on Linux and Windows. Probed:
  `new Date(0).toLocaleDateString("ko", { timeZone: "UTC" })` gave `1970/1/1` on Linux 1.5.0,
  and `1970. 1. 1.` on macOS and on Linux 1.4.5. For Flownet: an expected string built with
  `toLocale*` can pass on macOS and fail in the Docker Linux preflight. Keep locale output out
  of assertions.
- **Compression**: gzip, deflate, Brotli and zstd produce different bytes, so hashes of
  compressed data change, including the `bun pm pack` shasum. Decompressed data is the same.
  Probed: `Bun.gunzipSync` now decompresses every member of concatenated gzip data (`"ab"` +
  `"cd"` gave `abcd`).
- **Bun APIs**: `Bun.password` rejects non-string input. Probed: a number threw `TypeError:
  password must be a string, ArrayBuffer or ArrayBufferView`. `Bun.color("currentColor")` gives
  `null` (probed). Per the release notes: `Bun.write(fd, "")` no longer truncates, `Bun.Archive`
  keeps permissions and mtimes, and S3 keys keep a trailing slash.
- **SQL and SQLite**: Linux Bun has SQLite 3.54.1; macOS uses the system SQLite (3.54.0 in the
  probe). SQLite now refuses to add, rename or drop a column named `rowid`, `oid` or `_rowid_`.
  `sql.array()` needs an explicit type, and `PASSWORD` is ignored (use `PGPASSWORD` or
  `MYSQL_PASSWORD`). From 1.4.x: `db.run("a; b; c")` throws at the first failing statement.
- **Redis**: Bun resubscribes on its own, so don't subscribe in `onconnect`. Retries can delay a
  failure by almost 4 minutes; lower `maxRetries` to fail sooner.
- **Runtime and CLI**: flag values are no longer taken for commands (`bun --cwd build server.ts`
  runs `server.ts`). On macOS and Linux, `\` is part of a file name. `console.log` skips
  non-enumerable properties. Preloads that start async work must be awaited. More invalid JS is
  a syntax error. The `"module-sync"` export condition is honoured. JSX options given to Bun now
  win over `tsconfig.json`. `BUN_JSC_useSharedArrayBuffer` is now
  `BUN_JSC_alwaysUseSharedArrayBuffer`, and Bun won't start with the old name.
  `child_process.fork("./x.js")` inside a compiled program runs that file.

### Performance

Per the release notes:

- 16 C and C++ libraries were replaced with Rust: the compression and image codecs, the HTTP
  parsers, c-ares, ICU, mimalloc, and libuv on Windows. Bun also has a new
  Rust allocator, about 4% faster and smaller on average.
- gzip is about 5.7x faster and Brotli up to 30x. `structuredClone` is up to 18x faster.
  `JSON.stringify` on arrays of objects is up to 2.3x faster, and `Bun.YAML.parse` up to 4.6x on
  long text. An idle server uses 71% to 91% less CPU.
- Some things got slower: streams that flush every few bytes, decompression on CPUs without
  AVX2, and on Windows, bursts of IPC messages (5.5x) and `fs.read`/localhost `fetch` (15% to
  17%).

### Windows

Per the release notes:

- Bun no longer uses libuv on Windows; it uses I/O completion ports directly. Native addons that
  call libuv outside the supported set end the process: `zeromq` 6, `deasync`, and `koffi`'s
  poll API. Addons that use only Node-API are fine.
- IPC sockets work only between Bun 1.5 and Node. Freezing or sealing `process.env` throws.
  `fs.watch` can report two or three events for one save.
- `bun install` works in drive roots and on exFAT, and bin shims work across drives.

### Security

Per the release notes: 1.5.0 fixes security issues across TLS, HTTP/1.1, HTTP/2, HTTP/3,
WebSocket, the decompressors, `Bun.serve`, `Bun.listen`/`connect`, `Bun.Archive`, `Bun.Image`,
`Bun.SQL`, Redis, S3, `Bun.cron` and the package commands. No CVEs are listed, and the post
recommends that everyone upgrade. Two certificate changes: emSign Root CA - G1 certificates
issued after 2026-11-16 or expiring after 2027-06-04 are rejected, and seven root certificates
were removed.

---

## Files: `Bun.file`, `Bun.write`, `Bun.stdin/stdout/stderr`

`Bun.file(path)` is a lazy `Blob` with `.text()`, `.json()`, `.bytes()`, `.stream()`, `.exists()`,
`.slice()`, `.writer()`, `.delete()` and `.stat()`. `Bun.write(dest, data)` takes a string, bytes,
a `Blob`, a `Response` or another `Bun.file` (a copy). It creates the missing parent folders and
gives the number of bytes. `Bun.stdin`, `Bun.stdout` and `Bun.stderr` are file handles of the
same kind (`Bun.write(Bun.stdout, text)`). Replaces `fs.readFile`/`writeFile`, `fs-extra`,
`mkdirp` and `cp` for simple copies.

- `Bun.write` replaces the file; there is no append. Use `.writer()` or `node:fs` `appendFile`.
- A missing file is not an error until it is read: `.text()` throws `ENOENT`.
  `Bun.file(dir).exists()` is `false` for a folder.
- **Never write over a running binary in place on macOS.** It is killed at its next start: exit
  137, `Killed: 9`. In the probe the binary was overwritten with `Bun.write` while running and the
  next run exited 137. Written to `name.new` and then `rename`d over it, the next run worked.
  Linux refuses with `Text file busy`. (`reference/fbin.md`.)

<https://bun.com/docs/runtime/file-io>

## Processes: `Bun.spawn`, `Bun.spawnSync`, `Bun.$`

`Bun.spawn([cmd, ...args], { cwd, env, stdin, stdout, stderr, timeout, signal, ipc, terminal })`
gives a subprocess with `.exited`, `.kill()` and readable streams. `spawnSync` blocks and gives
`{ exitCode, success, stdout, stderr }`. `$` from `"bun"` is a cross-platform shell in a
template literal: `` await $`ls ${dir}`.text() ``, with `.quiet()`, `.nothrow()`, `.cwd()`,
`.env()`, `.lines()` and `.json()`. A `terminal` option (and `Bun.Terminal`) gives a PTY.
Replaces `child_process`, `execa`, `cross-spawn`, `shelljs`, `zx` and `node-pty`.

- `$` escapes what is interpolated: `${"a; echo x"}` stays one argument. It throws `ShellError` on
  a non-zero exit; use `.nothrow()` to read `exitCode` instead.
- `Bun.spawn` of a command that does not exist throws `ENOENT` at once, not on `exited`.
- `.kill()` reaches only the child (exit 143, `SIGTERM`); its children live on. To stop the
  tree, as `tree-kill` did: spawn with `detached: true` and `process.kill(-proc.pid)` (POSIX).
- `.lines()` yields a last empty line when the output ends with a newline.
- Since 1.5.0, `` $`A=1 cmd` `` sets `A` only for `cmd`: a later `echo $A` printed nothing. Use
  `export A=1` for the commands after it. An unclosed quote throws `Unclosed double quote`
  instead of running.
- Per the release notes, `spawnSync` kills a child whose output exceeds `maxBuffer` since 1.5.0.

<https://bun.com/docs/runtime/child-process> · <https://bun.com/docs/runtime/shell>

## HTTP and WebSocket server: `Bun.serve`

One call serves HTTP: `routes` (static `Response`s, `:params` in `req.params`, `*` wildcards,
per-method objects), a `fetch` fallback, an `error` handler, `websocket` handlers with
`server.upgrade(req, { data })`, and pub/sub (`ws.subscribe`, `server.publish`). `port: 0` picks a
free port; `server.url`, `server.reload()` and `server.stop()`. It serves HTML imports with their
bundled assets as well. Replaces `node:http`, `express`, `fastify`, `ws` and `serve-static`.

- A route that has only `GET` does not answer a `POST`: the request falls to the next route that
  matches (here a `/api/*` wildcard), then to `fetch`.
- A handler that throws, with no `error` handler, answers 500. A busy port throws `EADDRINUSE`.
- Since 1.5.0, `Bun.serve()` runs in production mode unless started with `--hot`/`--watch` or
  given `development: true`. `NODE_ENV=development` no longer turns development on: the probe
  showed `server.development` as `false`. Production mode has no error page, minifies HTML
  imports, and has no hot reload or source maps. `development: false` no longer implies
  `reusePort`; set `reusePort: true` for several processes on one port.
- Since 1.5.0, a request with two `Host:` lines gets `400 Bad Request` and never reaches
  `fetch` (in 1.4.5 the handler saw `a, b`). A single `Host: a, b` still reaches it. A missing
  `Bun.file` answers 404 (was 500) and an unknown method answers 501. All probed.
- HTTP/2 since 1.4.1 with `http2: true`, without WebSockets, server push or trailers (per the
  release notes).
- Per the Bun docs, a connection with no bytes for 10 s is closed (`idleTimeout`, at most 255,
  `0` off). Since 1.5.0 the close comes after 10 to 14 s (per the release notes). A slow handler
  that writes nothing gets a reset.

<https://bun.com/docs/runtime/http/server> · <https://bun.com/docs/runtime/http/websockets>

## SQL: `Bun.SQL`, `Bun.sql` and `bun:sqlite`

`new Bun.SQL(url)` is one tagged-template client for PostgreSQL, MySQL/MariaDB and SQLite
(`sqlite://:memory:`): pooling, `sql.begin` transactions, bulk insert with `sql(arrayOfObjects)`.
`Bun.sql` reads `DATABASE_URL`. `bun:sqlite` is the synchronous SQLite driver: `new Database(path,
{ strict: true })`, `prepare`, `query().get/all`, `transaction`. Replaces `pg`, `postgres`,
`mysql2`, `better-sqlite3` and `sqlite3`.

- Values in the template are parameters, not text: an injection string matched nothing.
- `Bun.SQL` connects on the first query; that is where a bad URL fails
  (`ERR_POSTGRES_CONNECTION_REFUSED`).
- `bun:sqlite` rounds integers above 2^53 (2^60 came back `1152921504606847000`). Open with
  `safeIntegers: true` to get `bigint`.
- Per the Bun docs, a multi-statement `sql.unsafe` is one transaction only on PostgreSQL.
- On macOS `bun:sqlite` is the system SQLite (3.54.0 in the probe); on Linux it is Bun's own
  (3.54.1). FTS5 folds case with its own tables, which don't match JS `toLowerCase` on Linux for
  some code points (see "Three changes Atom hit").
- Since 1.4.x, `db.run("a; b; c")` throws at the first failing statement (per the release notes).

<https://bun.com/docs/runtime/sql> · <https://bun.com/docs/runtime/sqlite>

## Redis: `Bun.redis`, `Bun.RedisClient`

A built-in Redis/Valkey client. `Bun.redis` reads `REDIS_URL` or `VALKEY_URL`. It has methods for
the common commands and `send(cmd, args)` for the rest, plus pub/sub. Replaces `ioredis` and
`redis`.

- An unreachable server fails the command with `ERR_REDIS_CONNECTION_CLOSED`.
- Per the Bun docs, a connection that subscribes can only do subscription commands; take
  another with `.duplicate()`. `send` does not take a `Bun.file`; pass its bytes.
- Per the release notes, since 1.5.0 Bun resubscribes after a reconnect on its own, so don't
  subscribe in `onconnect`. Retries can delay a failure by almost 4 minutes; lower `maxRetries`
  to fail sooner. `{ buffer: true }` gives binary replies.

<https://bun.com/docs/runtime/redis>

## S3: `Bun.s3`, `Bun.S3Client`

S3 and compatible stores (R2, MinIO, GCS through its S3 interface): `s3.file(key)` is a lazy
`Blob` like `Bun.file`, plus `write`, `exists`, `delete`, `list`, `stat` and `presign`. The
credentials come from `S3_*` or `AWS_*` variables. Replaces `@aws-sdk/client-s3` and
`@aws-sdk/s3-request-presigner`.

- `presign()` works offline; nothing is sent until a read or a write.
- Per the release notes, since 1.5.0 a key keeps its trailing slash. To read an object that an
  older Bun wrote, drop the slash from the key.

<https://bun.com/docs/runtime/s3>

## Data formats: `Bun.YAML`, `Bun.TOML`, `Bun.JSON5`, `Bun.JSONC`, `Bun.JSONL`, `Bun.XML`, imports

Each has `parse`; YAML, TOML, JSON5 and XML also have `stringify`; JSONL has `parseChunk` for
streams. `import cfg from "./c.yaml"` (and `.toml`, `.json`, `.jsonc`, `.json5`, `.xml`,
`with { type: "text" }`) works, named imports too. Replaces `yaml`, `js-yaml`, `@iarna/toml`,
`smol-toml`, `json5`, `strip-json-comments`, `jsonc-parser`, `ndjson` and `fast-xml-parser`.

- **`Bun.YAML` makes numbers of unquoted `0123`, `0x1F`, `1e3`, `0o17` and `08`** (123, 31, 1000,
  15, 8). Long integers are rounded. Quote a version, a code or a secret. Flownet's `secrets:`
  refuses such values for this reason.
- `yes`, `on` and `no` stay strings; dates stay strings (not `Date`); a repeated key keeps the
  last value with no error.
- A text with `---` between documents gives an array, not the first document.
- `Bun.YAML.stringify(v)` writes flow style (`{a: 1,b: [1,2]}`). Pass an indent for block YAML:
  `Bun.YAML.stringify(v, null, 2)`.
- `Bun.XML` keeps every value a string. A child that appears once is a value and twice an array:
  normalise before reading.
- An imported file is inlined at build time: a compiled binary did not see a later edit of its
  `.yaml`. Read it with `Bun.file` when it must stay editable.

<https://bun.com/docs/runtime/yaml> · <https://bun.com/docs/runtime/toml> ·
<https://bun.com/docs/runtime/json5> · <https://bun.com/docs/runtime/jsonl> ·
<https://bun.com/docs/runtime/xml> · <https://bun.com/docs/runtime/file-types>

## Glob: `Bun.Glob`

`new Bun.Glob("**/*.{js,ts}")` with `.scan({ cwd, dot, absolute, onlyFiles, followSymlinks })`
(async iterator), `.scanSync()` and `.match(path)`. Replaces `fast-glob`, `glob`, `globby`,
`minimatch` and `micromatch`.

- It does not skip `node_modules`; no `ignore` option. Filter the paths yourself.
- Dotfiles are skipped unless `dot: true`. One pattern per `Glob`: an array throws.
- `*.js` does not match `src/a.js`; `match` compares the whole path.
- Since 1.5.0, extglobs (`+(a|b).js`) and brace ranges (`f{1..3}.js`) match (probed).
  `import.meta.glob` imports by pattern at build time.

<https://bun.com/docs/runtime/glob>

## Hashing and tokens: `Bun.password`, `Bun.hash`, `Bun.CryptoHasher`, `Bun.CSRF`, UUIDs

`Bun.password.hash/verify` (argon2id by default, bcrypt on request) for passwords.
`Bun.CryptoHasher("sha256", key?)` and one-shot `Bun.SHA256.hash(data, "hex")` for crypto digests
and HMAC. `Bun.hash` (wyhash, plus `crc32`, `xxHash3` ...) for fast non-crypto hashes.
`Bun.CSRF.generate/verify` for CSRF tokens. `crypto.randomUUID()` and `Bun.randomUUIDv7()`
(time-ordered) for ids. Replaces `bcrypt`, `bcryptjs`, `argon2`, `crypto-js`, `xxhash`,
`csrf`/`csurf`, `uuid` and `nanoid`.

- `Bun.hash` gives a `bigint` and is not cryptographic: never for passwords or signatures.
- bcrypt cuts at 72 bytes; per the Bun docs Bun pre-hashes longer input, and in the probe a
  changed tail after byte 72 did not verify.
- Since 1.5.0, `Bun.password` throws a `TypeError` on a number or another non-string; it accepts
  a string, an `ArrayBuffer` or a view (probed).

<https://bun.com/docs/runtime/hashing> · <https://bun.com/docs/runtime/csrf> ·
<https://bun.com/docs/runtime/utils>

## Bundling and binaries: `Bun.build`, `bun build --compile`

`Bun.build({ entrypoints, outdir, target, format, minify, sourcemap, plugins })` bundles JS, TS,
JSX, CSS and HTML. `compile: { outfile }` (or `bun build --compile`) makes one standalone
executable, cross-compiled with `--target=bun-linux-x64` and friends, with `--bytecode` and
embedded assets. Replaces `esbuild`, `rollup`, `webpack`, `tsup`, `pkg` and `nexe`. Flownet's
`fbin compile` builds on it (`reference/fbin.md`).

- A failed build throws an `AggregateError`; with `throw: false` it gives `success: false` and
  `logs`.
- Since 1.5.0, `bun build` defaults to production mode regardless of `NODE_ENV` (pass
  `--development` or `development: true` for dev builds).
- Since 1.5.0, a build refuses to overwrite one of its inputs (`Refusing to overwrite input
  file`) unless `--allow-overwrite` is passed. The default CSS target is Chrome 111 / Firefox 114
  / Safari 16.4, and a bundled `import * as` object throws on assignment.
- A compiled hello world was 139.5 MB on macOS arm64 in 1.5.0, and 71.5 MB with `--trim` (the
  runtime is inside; `--trim` drops unused built-ins). `bun compile` (`compile: { aot: true }`)
  compiles ahead of time: 53.3 MB, or 19.5 MB with `--trim`.
- Per the Bun docs, a `bun build --compile` program loads a `.env` (and `bunfig.toml`) from its
  working folder unless built with `--no-compile-autoload-dotenv`. A `bun compile` (AOT) program
  does not, unless built with `--compile-autoload-dotenv`. Probed: the same `.env` set `FOO` for
  the first and left it `undefined` for the second.

<https://bun.com/docs/bundler> · <https://bun.com/docs/compiler/executables>

## Tests: `bun:test`

`bun test` runs `*.test.*`, `*_test.*` and `*.spec.*` files with a Jest-style API: `test`,
`describe`, `expect`, `mock`, `spyOn`, `test.each`, snapshots, `--coverage`, `--bail`, `-t`.
Replaces `jest`, `vitest`, `mocha`, `chai` and `sinon` for most uses.

- `toEqual` ignores `undefined` properties; `toStrictEqual` does not.
- Since 1.5.0, async assertions (`.resolves`, `.rejects`, async `toThrow()`) return a promise and
  must be `await`ed. In the probe, the line after an un-awaited one ran first.
- Since 1.5.0, `vi.mock` and `jest.mock` are hoisted above the imports, and a mocked module
  exports only what the factory returns. Reading any other export throws
  `No "x" export is defined on the mock`. Module mocks, spies and fake timers stay in their file.
  An import from `"vitest"` now behaves like Vitest (context argument, mocks cleared before each
  test, 10 s hook timeout); `bun:test` keeps Bun's behaviour.
- A new snapshot fails under `CI=true` ("Snapshot creation is disabled in CI environments") until
  `--update-snapshots`. Commit the `__snapshots__` folder.
- The default timeout per test is 5000 ms (`--timeout`).

<https://bun.com/docs/test>

## TypeScript: `Bun.Transpiler`, `bun check`

Bun runs `.ts` and `.tsx` as they are. `new Bun.Transpiler({ loader: "ts" })` gives
`transformSync` (TS/JSX to JS, no type check) and `scanImports`. `bun check` type checks a
project. Replaces `ts-node`, `tsx`, `@babel/core` for stripping types, and `es-module-lexer`.

- `scanImports` leaves out `import type`. A syntax error throws an `AggregateError`.
- Per the release notes, since 1.5.0 `bun check` follows TypeScript 7.1 (default target
  `es2026`), and JSX options given to Bun win over `tsconfig.json`.

<https://bun.com/docs/runtime/transpiler> · <https://bun.com/docs/runtime/check>

## Versions: `Bun.semver`

`Bun.semver.satisfies(version, range)` and `Bun.semver.order(a, b)` (-1, 0, 1). Replaces
`semver` for these two uses only.

- No `parse`, `valid`, `inc`, `coerce` or `diff`. Keep `semver` when you need them.
- An invalid version does not throw: `satisfies` gives `false`, and `order("x", "1.0.0")` gave 1.
  Check the shape first.
- A prerelease does not satisfy a caret range (`1.5.0-beta.1` against `^1.4.0`); a leading `v` is
  accepted.

<https://bun.com/docs/runtime/semver>

## Values: `Bun.inspect`, `Bun.deepEquals`, `Bun.deepMatch`, `Bun.peek`, `structuredClone`

`Bun.inspect(v, { depth })` is `console.log`'s formatting as a string, with `Bun.inspect.custom`
and `Bun.inspect.table`. `Bun.deepEquals(a, b, strict?)` and `Bun.deepMatch(subset, obj)` compare.
`Bun.peek(promise)` reads a settled promise synchronously. `structuredClone` (a web standard)
deep-copies `Date`, `Map`, `Set` and `RegExp`. Replaces `util.inspect`, `fast-deep-equal`,
`lodash.isequal`, `lodash.clonedeep` and `rfdc`.

- Without `strict`, `{ b: undefined }` equals `{}` and a hole equals `undefined`; with `true`
  they differ.
- `structuredClone` throws `DataCloneError` on a function.

<https://bun.com/docs/runtime/utils>

## Time: `Bun.sleep`, `Bun.sleepSync`, `Bun.nanoseconds`, timers

`await Bun.sleep(ms | Date)`, `Bun.sleepSync(ms)` (blocks the thread), and `Bun.nanoseconds()` (a
number since the process started). Replaces `delay`, `sleep-promise` and `process.hrtime`.

- **`setTimeout` and `setInterval` take a delay above 2^31−1 ms (about 24.8 days) as 1 ms.**
  `setTimeout(fn, 2 ** 31)` fired after 4 ms, with `TimeoutOverflowWarning`. A long wait (a run
  that waits 30 days) is armed in steps and fires only when its time has come, as Flownet's
  `receive: until` does since 1.52.1 (#226).
- `Bun.sleep(2 ** 31)` did not fire early in the probe; still chain shorter waits for days.

<https://bun.com/docs/runtime/utils>

## Scheduling: `Bun.cron`

`Bun.cron(expr, fn)` runs a callback in the process (the result has `stop`, `ref`, `unref`).
`Bun.cron.parse(expr, from?, { tz })` gives the next `Date`. `Bun.cron(script, expr, name)`
registers an operating system job (launchd, crontab, Task Scheduler) that outlives the process.
Replaces `node-cron`, `cron` and `cron-parser`. Flownet's `schedule:` on a step is the flow-level
way (`run-a-step-on-a-schedule.md`).

- Five fields only; anything else throws. An impossible date (`0 0 30 2 *`) gives `null`.
- Per the Bun docs, the OS form writes a system job: remove it with `Bun.cron.remove(name)`.

<https://bun.com/docs/runtime/cron>

## Finding programs: `Bun.which`

`Bun.which("git", { PATH, cwd })` gives the path or `null`. Replaces `which` and
`command-exists`.

<https://bun.com/docs/runtime/utils>

## Environment: `Bun.env`, `.env` files

`Bun.env` is `process.env` (and `import.meta.env`). Bun loads `.env`, `.env.<NODE_ENV>` and
`.env.local` by itself, with `${VAR}` expansion; `--env-file` and `--no-env-file` change that.
Replaces `dotenv` and `dotenv-expand`.

- The shell wins over the files; `.env.local` wins over `.env`.
- Every value is a string (`0123` stays `"0123"`), unlike YAML.
- A `.env` in the working folder is read without being asked, by a `bun build --compile`
  binary too, but not by a `bun compile` (AOT) binary (probed in 1.5.0). Flownet turns it on
  for its own `--aot` programs, so a Flownet program reads `.env` either way.
- `os.userInfo()` no longer reflects `$USER`/`$HOME` since 1.5.0 (it reads the user database);
  `os.homedir()` still follows `HOME` (probed).

<https://bun.com/docs/runtime/environment-variables>

## Markdown: `Bun.markdown`

`Bun.markdown.html(md, options)`, `.render(md, callbacks)`, `.ansi(md)` for the terminal, and
`.react(md)`. GitHub-flavoured: tables, task lists, strikethrough. Replaces `marked`,
`markdown-it`, `remark` for rendering, and `marked-terminal`.

- Raw HTML passes through by default: a `<script>` came out as is. `tagFilter: true` escapes only
  a few tags; `noHtmlBlocks` and `noHtmlSpans` escape all. Sanitize text from users.
- Marked unstable in the Bun docs.

<https://bun.com/docs/runtime/markdown>

## Native code: `bun:ffi`

`dlopen(path, { symbol: { args, returns } })` calls a C ABI library (Rust, Zig, C) with no
compile step; `cc` compiles C inline. Replaces `ffi-napi`, `node-ffi` and many small N-API
addons (Node-API addons load as well).

- Experimental per the Bun docs. Nothing checks a signature against the library: a wrong one
  is memory corruption, not an exception.

<https://bun.com/docs/runtime/ffi>

## Cookies: `Bun.Cookie`, `Bun.CookieMap`

`new Bun.Cookie(name, value, { httpOnly, secure, sameSite, maxAge })` with `.serialize()`;
`new Bun.CookieMap(header)` with `get`, `set`, `delete`, `toSetCookieHeaders()`. In `Bun.serve`,
`req.cookies` is a `CookieMap`. Replaces `cookie`, `cookie-parser` and `tough-cookie` for server
use.

- The defaults are `Path=/` and `SameSite=Lax`. `delete` writes an expired cookie, which must
  reach the client in a header.

<https://bun.com/docs/runtime/cookies>

## Secrets: `Bun.secrets`

`get`, `set` and `delete` a credential in the OS store (macOS Keychain, libsecret on Linux,
Windows Credential Manager). Replaces `keytar`. A possible home for Flownet's `secrets:` on a
developer machine (`declare-and-read-the-secrets-a-project-needs.md`).

- Experimental per the Bun docs. Not probed, so as not to write into the keychain.

<https://bun.com/docs/runtime/secrets>

## Archives and compression: `Bun.Archive`, `Bun.gzipSync`, `Bun.zstdCompress`

`new Bun.Archive({ "path": data })` makes a tar (`compress: "gzip"` for `.tar.gz`) or a zip
(`Bun.Archive.write("a.zip", files)` since 1.5.0); `.bytes()`, `.files()` and `.extract(dir)`
read one (including directly from `new Bun.Archive(Bun.file(p))`). `gzipSync`/`gunzipSync`,
`deflateSync`/`inflateSync` and `zstdCompress(Sync)`/`zstdDecompress(Sync)` compress bytes.
Replaces `tar`, `tar-stream`, `pako`, `zstd`, and zip packages.

- Since 1.5.0, the compressors produce different bytes than before, so a hash of compressed
  output changes; the decompressed data is the same (per the release notes).
  `Bun.gunzipSync` reads every member of concatenated gzip data (probed: `"ab"` + `"cd"` gave
  `abcd`). Per the release notes, `Bun.Archive` keeps permissions and mtimes, and zip takes a
  `password`.

<https://bun.com/docs/runtime/archive> · <https://bun.com/docs/runtime/utils>

## Images: `Bun.Image`

Decode, resize, rotate, flip, modulate, and encode as PNG, JPEG, WebP, AVIF or HEIC; `metadata()`
and placeholders. Replaces `sharp` and `jimp` for common work. A HEIC wallpaper became a 64 px
WebP in the probe.

- Per the Bun docs, HEIC and AVIF output are macOS and Windows only.

<https://bun.com/docs/runtime/image>

## Headless browser: `Bun.WebView`

`navigate`, `evaluate`, `click`, `type`, `screenshot` and `cdp`. On macOS it uses the system
WebKit with nothing to install; elsewhere it drives an installed Chrome, Edge or Brave. Replaces
`puppeteer` and `playwright` for simple looks at a page (a form's screens, a page of a build).

- Experimental per the Bun docs. On macOS it renders with WebKit, not Chrome.

<https://bun.com/docs/runtime/webview>

## Terminal text: `Bun.color`, `Bun.stringWidth`, `Bun.stripANSI`, `Bun.wrapAnsi`, `Bun.sliceAnsi`, `Bun.escapeHTML`

Colour conversion (to hex, CSS, ANSI ...), the display width of a string (CJK, emoji, escape codes),
removing, wrapping and slicing ANSI text, and HTML escaping. Replaces `chalk` for colour codes,
`string-width`, `strip-ansi`, `wrap-ansi`, `slice-ansi`, `color` and `escape-html`.

- Since 1.5.0, `Bun.color("currentColor")` and system colours give `null` (probed).

<https://bun.com/docs/runtime/color> · <https://bun.com/docs/runtime/utils>

## Network and more

- `fetch` with `proxy`, `unix` sockets, `tls` options and `Bun.FetchSession` (a pool with its own
  TLS and proxy settings); a `WebSocket` client. Replaces `node-fetch`, `undici`, `axios` for
  most calls, and `ws` as a client. Since 1.5.0 `fetch` sends the method it is given. Probed
  on Linux: 1.4.5 sent `LIST` and `Delete` as `GET`; 1.5.0 sent `DELETE`, and `LIST` reached
  the server (which answered 501). Per the release notes, it
  also tries the next address after 250 ms, and `ca: []` trusts nothing.
  <https://bun.com/docs/runtime/networking/fetch>
- `Bun.listen` / `Bun.connect` (TCP), `Bun.udpSocket`, `Bun.dns`.
  <https://bun.com/docs/runtime/networking/tcp>
- `Worker`, `HTMLRewriter` (streaming HTML edits; replaces `cheerio` for transforms),
  `Bun.FileSystemRouter`, `Bun.plugin`, `Bun.ModuleGraph` (experimental: many app instances in one
  process). <https://bun.com/docs/runtime/bun-apis>

## Packages: `bunx`, workspaces, lifecycle scripts

`bunx <pkg>` (`bun x`) runs a package's command, fetched into a shared cache when missing;
replaces `npx`. A `workspaces` field, `workspace:*` versions, catalogs, and `bun run --filter` or
`--workspaces` run scripts across packages; replaces `lerna` and `pnpm -r` for most repos.

- **`bun install -g` does not run a package's `postinstall` unless it is trusted.** It prints
  `` Blocked 1 postinstall. Run `bun pm -g untrusted` for details. `` Run `bun pm -g trust <name>`
  afterwards, or install with `bun install -g --trust <pkg>`. In a project, list the package in
  `trustedDependencies`. Per the Bun docs, a curated list of popular packages is trusted by
  default. `@fnet/cli` downloads its native binaries in its postinstall: without trust its
  JavaScript commands still work (`install-the-flownet-cli.md`).
- In this repo use `bun install --ignore-scripts` when only the lockfile or modules are needed.

<https://bun.com/docs/pm/bunx> · <https://bun.com/docs/pm/workspaces> · <https://bun.com/docs/pm/lifecycle>

## Input schema validation

When a Bun project declares an `input:` JSON Schema 2020-12 schema, Flownet generates a standalone validator (`src/default/validate_input.js`) at build time from Flownet's own schema model (`src/builder/schema/`). It requires **no Ajv compiler**, **no `ajv-formats` package dependency**, and **no runtime `eval`**, so generated projects and single-file executables stay small and self-contained.

### Which JSON Schema keywords does `input:` support?

- `type` (single or list), `nullable`, `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern`, `format` (all `ajv-formats` `"full"` formats are built in; unknown formats are ignored), `items`, `prefixItems`, `contains`, `minContains`, `maxContains`, `minItems`, `maxItems`, `uniqueItems`, `properties`, `required`, `additionalProperties`, `patternProperties`, `propertyNames`, `minProperties`, `maxProperties`, `dependentRequired`, `dependentSchemas`, `dependencies`, `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, local JSON Pointer `$ref` and `$anchor` (including recursive schemas), boolean schemas (`input: true` and `input: false`, both exporting `schema`), and `default`.
- MCP SDK v2 tool input/output schemas, prompt argument schemas, and flat elicitation forms are also validated with Flownet's own validator (`src/cli/mcp_validators.js`, with `useDefaults: false` and raw schemas preserved verbatim for `tools/list` and `prompts/list`). When `fbin compile` (or `fnode install` / `fnet install`) compiles a Flownet MCP SDK v2 program's own CLI entry (`dist/cli/esm/index.js` or `src/cli/index.js`), it analyzes `<workspace>/src/cli/index.js` (`packages: 'external'`) and the compiled entry (packages bundled) in one child `bun` process (with an empty `--config`) and redirects `@modelcontextprotocol/server/_shims` to a throwing stub so the SDK's unused default Ajv validator is left out of the binary; if Core, `cli.extend`, a re-export, or any package imported from it also imports `@modelcontextprotocol/server`, Flownet prints a short `Note:` and compiles normally with `bun build --compile`. `@modelcontextprotocol/client` and non-MCP scripts are untouched.

### How it differs from Ajv

- `required` and `dependentRequired` check own properties only (prototype keys such as `toString` never satisfy a requirement).
- `multipleOf` accepts a value when **either** exact decimal arithmetic (`BigInt`) **or** Ajv's floating-point division (`d / m === parseInt(d / m)`) says it is a multiple, so `0.3` / `0.1` passes while nothing accepted by Ajv is refused.
- `default` values fill missing or `undefined` properties (not `null`) in `properties`, `allOf`, `then`, `else`, `items`, `prefixItems`, `additionalProperties`, and `patternProperties`, and are cloned (`structuredClone`) for object/array defaults. Inside `anyOf` and `oneOf`, defaults are not filled inline, except when a `$ref` targets a schema that itself contains a `$ref` or is `#` (matching Ajv's compiled function behavior). Inside `if` and `not`, defaults are never filled — not even inside a `$ref` target — because those keywords only ask a question (an intentional difference from Ajv). To match Ajv's branch execution for those defaults, `anyOf` evaluates every branch (even after one matches) and `oneOf` stops at the second match.
- When a `$ref` target lies on a cycle and can be reached from more than one branch or rule of the same value, Flownet memoizes `(place, value) -> errors` per run (guarded by a defaults-written counter) so deep recursive combinators stay fast instead of blowing up exponentially.
- **1,000-error cap:** `anyOf` and `oneOf` collect at most `1,000` errors from failing branches before appending the combinator summary line (`1,001` errors total). Memoized places also stop appending into the caller's error list once it reaches `1,000` errors (so in `then`/`else` on an already-full list, the extra `if` summary line may be omitted). This is an intentional difference from Ajv above `1,000` errors to prevent exponential error growth on servers.
- Unguarded self-recursive cycles that re-enter the root schema on the same value (for example `not: { anyOf: [{ $ref: '#' }] }`) are undefined in JSON Schema and can overflow the stack; Ajv overflows on the same values, though it may sometimes stop at an earlier failing rule inside `if` or `not`.

### What happens with a keyword Flownet does not support?

Flownet no longer falls back to Ajv for `input:` or MCP SDK v2 schemas. If a reachable schema uses a keyword Flownet's check does not cover (`unevaluatedItems`, `unevaluatedProperties`, `$dynamicRef`, `$dynamicAnchor`, `$recursiveRef`, `$recursiveAnchor`, `$async`, `discriminator`, `formatMinimum`, `formatMaximum`, `formatExclusiveMinimum`, `formatExclusiveMaximum`, subschema `$id`, or external/non-pointer `$ref`), the build fails with an error naming the JSON Pointer path, the keyword, and `features.runtime.validate_input: false`. Invalid schemas also fail the build naming every fault and its JSON Pointer path. Unused `$defs`/`definitions` entries skip uncovered-keyword, pattern, and `$ref` resolution checks while still enforcing meta-schema shape rules.

### How to turn input validation off

Validation and schema `default` filling run by default across `default`, `call/1`, `pipeline` (`--pipeline-format json`, both `lines` and `full`), `http`, `webhook`, and `websocket` modes. Server/pipeline validation errors name only the field path and keyword/message and never echo the client-sent value (`400` on `http`/`webhook`, `type: "validation_error"` on `websocket`). Set `features.runtime.validate_input: false` to disable input validation across all modes.

## Related

- `move-a-project-from-the-node-runtime-to-bun.md`
- `run-npm-node-or-bun-inside-a-project.md`
- `reference/fbin.md`
- `which-runtimes-does-flownet-support.md`
