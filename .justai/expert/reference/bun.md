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
  test is the code the compiled binary runs.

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
---

# Bun's built-ins

Fresh as of **Bun 1.5.0** (`bun --version`, revision `9749a871a`), checked on macOS arm64 on
2026-12-19. Each sharp edge below was checked with a `bun -e` probe on 1.5.0 unless it says
"per the Bun docs".

**Refresh it** when the Bun version changes. Before each release of the CLI, the version pinned
in its workflows (`bun-version:` under `.github/workflows/`) is compared with the latest
(`npm view bun version`). When it moves: list the globals again
(`bun -e 'console.log(Object.keys(Bun).sort())'`), re-run the probes of the edges below, read
the release notes, and change the version line above.

## Why built-ins first

Flownet builds on Bun (the node runtime is deprecated and leaves in 2.0) and Atom runs on Bun.
So the first question before a dependency is: does Bun already do it?

- **One runtime.** A built-in is there wherever Bun is: in `bun test`, in `fnode cli`, in a
  binary from `fbin compile`, in an Atom.
- **Fewer dependencies.** No package to install, pin, audit, trust or bundle.
- **Speed.** Most are native code (Zig, C++, Rust).
- **Parity.** What we test is what we ship: the compiled binary carries the same Bun.

Keep a package when the built-in lacks what you need (e.g. `semver.inc`), and say why. Code that
may still run under node guards the call: `globalThis.Bun?.YAML ? Bun.YAML.parse(t) : fallback(t)`.

## New in 1.5.0

The features that were missing in 1.4.5 are all present in 1.5.0:

- `Bun.diff` (`lines`, `words`, `chars`, `arrays`, `hunks`, `createPatch`, `parsePatch`, `applyPatch`).
- `bun lint` (ESLint/oxlint-compatible linter), `bun fmt` (Prettier-compatible formatter), `bun check` (type checker), and `bun compile` (experimental ahead-of-time native compiler).
- `Bun.Archive` zip support (`Bun.Archive.write("a.zip", files)` writes a zip archive, and `new Bun.Archive(Bun.file(p))` reads it directly).

Notable 1.5.0 breaking changes to keep in mind:

- `Bun.serve()` and `bun build` default to production mode (use `--hot` / `--watch` or `development: true` for dev mode).
- Async assertions in `bun test` (`.resolves`, `.rejects`, async `toThrow()`) require an explicit `await`.
- A top-level `await` with nothing keeping the event loop alive exits with code `13` (a signal listener alone does not keep the process open).
- `os.userInfo()` on macOS and Linux reads the system user database instead of `$USER`/`$HOME`/`$SHELL`; `os.homedir()` still reads `HOME` at process start and caches it.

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
- Since 1.5.0, `Bun.serve()` defaults to production mode unless run with `--hot`/`--watch` (or
  `development: true`), and supports HTTP/2.
- Per the Bun docs, a connection with no bytes for 10 s is closed (`idleTimeout`, at most 255,
  `0` off). A slow handler that writes nothing gets a reset.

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

<https://bun.com/docs/runtime/sql> · <https://bun.com/docs/runtime/sqlite>

## Redis: `Bun.redis`, `Bun.RedisClient`

A built-in Redis/Valkey client. `Bun.redis` reads `REDIS_URL` or `VALKEY_URL`. It has methods for
the common commands and `send(cmd, args)` for the rest, plus pub/sub. Replaces `ioredis` and
`redis`.

- An unreachable server fails the command with `ERR_REDIS_CONNECTION_CLOSED`.
- Per the Bun docs, a connection that subscribes can only do subscription commands; take
  another with `.duplicate()`. `send` does not take a `Bun.file`; pass its bytes.

<https://bun.com/docs/runtime/redis>

## S3: `Bun.s3`, `Bun.S3Client`

S3 and compatible stores (R2, MinIO, GCS through its S3 interface): `s3.file(key)` is a lazy
`Blob` like `Bun.file`, plus `write`, `exists`, `delete`, `list`, `stat` and `presign`. The
credentials come from `S3_*` or `AWS_*` variables. Replaces `@aws-sdk/client-s3` and
`@aws-sdk/s3-request-presigner`.

- `presign()` works offline; nothing is sent until a read or a write.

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
- A compiled hello-world was ~139 MB on macOS arm64 in 1.5.0 (the runtime is inside; `--trim`
  drops unused built-ins). `bun compile` (`compile: { aot: true }`) compiles ahead of time.
- Per the Bun docs, a compiled program loads a `.env` (and `bunfig.toml`) from its working folder
  unless built with `--no-compile-autoload-dotenv`.

<https://bun.com/docs/bundler> · <https://bun.com/docs/compiler/executables>

## Tests: `bun:test`

`bun test` runs `*.test.*`, `*_test.*` and `*.spec.*` files with a Jest-style API: `test`,
`describe`, `expect`, `mock`, `spyOn`, `test.each`, snapshots, `--coverage`, `--bail`, `-t`.
Replaces `jest`, `vitest`, `mocha`, `chai` and `sinon` for most uses.

- `toEqual` ignores `undefined` properties; `toStrictEqual` does not.
- Since 1.5.0, async assertions (`.resolves`, `.rejects`, async `toThrow()`) return a promise and
  must be `await`ed.
- A new snapshot fails under `CI=true` ("Snapshot creation is disabled in CI environments") until
  `--update-snapshots`. Commit the `__snapshots__` folder.
- The default timeout per test is 5000 ms (`--timeout`).

<https://bun.com/docs/test>

## TypeScript: `Bun.Transpiler`, `bun check`

Bun runs `.ts` and `.tsx` as they are. `new Bun.Transpiler({ loader: "ts" })` gives
`transformSync` (TS/JSX to JS, no type check) and `scanImports`. `bun check` type checks a
project. Replaces `ts-node`, `tsx`, `@babel/core` for stripping types, and `es-module-lexer`.

- `scanImports` leaves out `import type`. A syntax error throws an `AggregateError`.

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
- A `.env` in the working folder is read without being asked, by a compiled binary too.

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

<https://bun.com/docs/runtime/color> · <https://bun.com/docs/runtime/utils>

## Network and more

- `fetch` with `proxy`, `unix` sockets, `tls` options and `Bun.FetchSession` (a pool with its own
  TLS and proxy settings); a `WebSocket` client. Replaces `node-fetch`, `undici`, `axios` for
  most calls, and `ws` as a client. <https://bun.com/docs/runtime/networking/fetch>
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

## Input schema validation (Ajv standalone)

When a Bun project declares an `input:` JSON Schema, Flownet compiles a standalone validator (`src/default/validate_input.js`) with **Ajv 2020-12** (`useDefaults: true`, `allErrors: true`) and **`ajv-formats` `"full"` mode**. Regex-only formats (`email`, `uuid`, `ipv4`, `hostname`, etc.) are inlined as regular expressions with zero runtime imports; `ajv-formats` is imported (from `ajv-formats/dist/formats.js`) and added to the generated `.workspace/package.json` **only** when the schema uses a function-based format (`date`, `time`, `date-time`, `iso-time`, `iso-date-time`, `uri`, `byte`, `int32`, `int64`, `float`, `double`, `regex`).

## Related

- `move-a-project-from-the-node-runtime-to-bun.md`
- `run-npm-node-or-bun-inside-a-project.md`
- `reference/fbin.md`
- `which-runtimes-does-flownet-support.md`
