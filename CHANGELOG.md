# Changelog

## [1.77.1](https://github.com/fnetai/cli/compare/v1.77.0...v1.77.1) (2026-12-31)

Two faults of 1.77.0 are fixed. Nothing in a project file has to change.

### Look at your copied files if you exclude a secret

If a Bun project **without** a page leaves a file out of a copied folder with `!`, for example `src: ["./assets", "!./assets/.env"]`, versions up to 1.77.0 copied that file all the same. It then went out with the rest of `dist/`: into the npm package of a `type: npm` target and into the bucket of a `type: gcs` target. If this is your case:

1. Look for the file in what you published, uploaded or passed on. For an npm package: `npm pack <name>@<version> --dry-run` lists its files.
2. If it held a secret and left your machine, change the secret. Taking the file away afterwards is not enough.
3. Build again with 1.77.1. The build removes the old copy from `dist/`.

A project with a page could miss the exclusion too when its folder was opened under another spelling, such as a short path name on Windows.

### Fixed

- `!` in `features.copy` now leaves files out of a copied folder in every build, on Bun and on Rust, with or without a page ([#664](https://github.com/fnetai/cli/issues/664)).
- A page program (`--cli-mode app`) on Bun stops at once when a browser holds a connection it has not used; it took 7.5 seconds. Answers that are being sent are still finished ([#663](https://github.com/fnetai/cli/issues/663)).
- On Rust, a page program that is told to stop no longer cuts off a large answer that is still being sent ([#663](https://github.com/fnetai/cli/issues/663)).

### Changed

- `type: gcs` on Bun looks through `dist/`, `bin/` and `test/` before the upload and refuses `.env`, `.env.*` (except `.env.example`), `.npmrc`, `.git` and `*.fnet`. A single file that `src` lists by its own name still goes. If a deploy is refused, the message names the file: leave it out with `!` and build again. `type: npm` does not have this check; look at the list of files before you publish.

### Bug Fixes

* **app:** stop promptly on idle sockets and preserve slow 30 MB answers ([#663](https://github.com/fnetai/cli/issues/663)) ([#667](https://github.com/fnetai/cli/issues/667)) ([ad664de](https://github.com/fnetai/cli/commit/ad664de3deec42f6de18a734332d37677ff26beb))
* **copy,gcs:** leave out what ! excludes in every Bun build, and check what gcs uploads ([#664](https://github.com/fnetai/cli/issues/664)) ([#665](https://github.com/fnetai/cli/issues/665)) ([2b291c2](https://github.com/fnetai/cli/commit/2b291c2028e693ac680c3bead6cc93a3d83e84e4))


### Documentation

* **changelog:** add upgrade, fixed-issue and limit notes to 1.77.0 ([#660](https://github.com/fnetai/cli/issues/660)) ([7cacfc1](https://github.com/fnetai/cli/commit/7cacfc1a4e91ea6f23eb667379e0f1de309e77cd))

## [1.77.0](https://github.com/fnetai/cli/compare/v1.76.0...v1.77.0) (2026-12-31)

A flow now carries its own page inside its program, on Bun and on Rust. It shows it in the browser or in a small desktop window, and goes out as an archive, an installer or a container image. Rust projects catch up with Bun in most of what was still missing.

### Before you upgrade

- **The deploy targets `docker`, `rust-warp` and `rust` are gone.** A target of these types that is turned on stops the deploy before any target runs, and the message says what to use. One that is turned off changes nothing, and `build` is not stopped. Use `type: image` instead of `docker`. It does not build in Google Cloud, does not log in to AWS, does not read a `Dockerfile` of your own, and leaves `config:` out of the image, with a warning. `what-to-use-instead-of-the-docker-deploy-target.md` has the change for each template. A project that cannot change yet stays on 1.76.0. (`fnetai/cli#650`)
- **`dry_run: true`, and either spelling under `params`, now holds back every deploy target.** `npm`, `crates`, `atom` and `binary` looked only at `dryRun` on the target itself and went on with the deploy. `gcs` with `dryRun: true` uploaded; it no longer does. (`fnetai/cli#650`)
- **A Rust program reads the `.env` files of the folder it starts in,** as a Bun program does: `.env`, `.env.local`, and the two for the mode that `BUN_ENV` or `NODE_ENV` names. What the program was given in its environment still wins, also when it is empty. There is no switch to turn it off. (`fnetai/cli#655`)
- **A step gets an empty standard input in `--cli-mode pipeline` and in an MCP server over stdio.** A step such as `shell: cat` took lines and messages that belonged to other runs. (`fnetai/cli#645`)
- **`gcs` refuses secret files.** A `.env`, `.env.*`, `.npmrc`, `.git` or `*.fnet` that a copied folder or a wildcard brings along stops the deploy, with its path; so does a link that leaves the project. `.env.example` may go. Move such a file out of the copied folder. (`fnetai/cli#650`)
- **A `!` pattern of `features.copy` now also works inside a copied folder,** in a Rust project and in a Bun project with a page. It left out only what a pattern matched directly. (`fnetai/cli#650`)
- **An MCP call that still runs when the client is gone gets 5 seconds, on Bun too.** It had no limit there when the client closed the output. `cli.mcp.sdk: 1` stays as it was. (`fnetai/cli#645`)
- **A Bun project without `version:` says `0.1.0` over MCP and A2A,** as its `--version` does. It said `0.0.1`. With both `npm::version` and `version:`, all three now say `npm::version`. (`fnetai/cli#650`)
- **`type: crates` takes a source folder named `target` along.** It leaves out only the one beside a `Cargo.toml`. (`fnetai/cli#650`)

### New

- **A program with its own page.** In a flow project, `features.cli.app.enabled: true` puts the page of the `app` flow inside the program, and `--cli-mode app` serves it. A step `call: api:<flow>` runs a flow of the program from the page; nobody writes a `fetch` or a route. There is no login, so the program listens on this machine alone unless told otherwise. In a Rust project the page is built with Bun, which the finished program does not need. (`fnetai/cli#640`)
- **The page in a desktop window.** `features.cli.app.window.enabled: true` turns it on. `fnet window` opens it, and `fnet window:compile` makes an `.app` on macOS, an installer on Windows, and a `.deb` on Linux, for Rust also an AppImage. No port is open. Building it needs Rust 1.92 or later, on Linux also WebKitGTK 4.1. (`fnetai/cli#642`)
- **Release archives for every kind of project.** `type: binary` takes Bun and Rust, nodes and flows. It writes an archive for each system, checksums, a manifest and, when asked, a Homebrew formula. Files of `features.copy` go along. (`fnetai/cli#650`)
- **Container images.** `type: image` puts the compiled program into a small Debian or Alpine image, without Node.js, npm or Bun. An example with a page program is about 14 MB for Rust and 147 MB for Bun on Alpine. (`fnetai/cli#650`)
- **`fnet deploy` works for Rust flows,** with `binary`, `image` and `gcs`. (`fnetai/cli#650`)
- **`features.cli.aot: true`** compiles a Bun program ahead of time, so that it starts faster. It is off by default, and works only for the system it is compiled on. (`fnetai/cli#650`)
- **More on Rust:** a flow named `cli`, `features.copy`, and `fnet play` for a program with a page. (`fnetai/cli#639`)

### Fixed in this release

- **A pipeline no longer loses lines, and an MCP client no longer waits for an answer,** when a step reads standard input. (`fnetai/cli#645`)
- **An MCP server over stdio ends when the client closes its output,** on both runtimes. Calls that run get 5 seconds. (`fnetai/cli#645`, `fnetai/cli#646`)
- **`package.json` is put back when a `gcs` upload fails.** (`fnetai/cli#650`)
- **Mistakes that were passed over are said:** a `try:` without `except:` beside another action, and on Bun a flag that `cli:compile` does not know. The build goes on. (`fnetai/cli#639`)

### Known limits

- **In a Bun project without a page, a `!` pattern does not leave out a file inside a copied folder,** and `gcs` and `npm` send that file along. The same happens on Windows when the project is opened through a short path such as `RUNNER~1`. Keep a secret outside the folder that you copy. (`fnetai/cli#664`) **Fixed in 1.77.1.**
- **A Bun program with a page may need up to 7.5 seconds to stop** while a browser holds an unused connection. (`fnetai/cli#663`) **Fixed in 1.77.1.**
- Nothing is signed. macOS and Windows warn before they open an app from somebody else.
- A window or an ahead-of-time compiled program is made on the system it is for.
- On Windows a program that the project's own code started may live on after its parent. (`fnetai/cli#652`)
- `cli.fargs`, `cli.extend` and `context:` on a `call:` stay refused on Rust; the message says what to do instead. `type: atom` does not take Rust projects yet.
- Every known difference between the two runtimes is listed in `reference/rust.md`.

### Features

* a program carries its own page, on Bun and on Rust ([#640](https://github.com/fnetai/cli/issues/640)) ([#641](https://github.com/fnetai/cli/issues/641)) ([3e987ff](https://github.com/fnetai/cli/commit/3e987ff26e1e512ff37af81dea7b5567b1daaef3))
* **app:** reach a program with a page without a port, over standard input and output ([#642](https://github.com/fnetai/cli/issues/642)) ([#644](https://github.com/fnetai/cli/issues/644)) ([fd86583](https://github.com/fnetai/cli/commit/fd865835e7ff4073c51851525873d4ae9c81a8fd))
* **deploy:** binary archives for all four kinds of project, and features.cli.aot ([#650](https://github.com/fnetai/cli/issues/650)) ([#653](https://github.com/fnetai/cli/issues/653)) ([93bb262](https://github.com/fnetai/cli/commit/93bb2627f7aeac4135e11a7161f63d0824c42841))
* **deploy:** container images, gcs for Rust, and the old docker and rust-warp targets go ([#650](https://github.com/fnetai/cli/issues/650)) ([#656](https://github.com/fnetai/cli/issues/656)) ([d03301f](https://github.com/fnetai/cli/commit/d03301fcd6ca5384389b33d76dd393c9905fe550))
* **rust:** read .env files as programs on Bun do ([#655](https://github.com/fnetai/cli/issues/655)) ([#657](https://github.com/fnetai/cli/issues/657)) ([fedd3fb](https://github.com/fnetai/cli/commit/fedd3fbfcc89664d41f0193baa56b36e1bc7a38d))
* **rust:** the cli flow, features.copy and fnet play on Rust; mistakes passed over are said ([#639](https://github.com/fnetai/cli/issues/639)) ([#643](https://github.com/fnetai/cli/issues/643)) ([bd44687](https://github.com/fnetai/cli/commit/bd44687c70da8c7c3c3f52dc558ee05f5e1a275f))
* **window:** open a program's page in a desktop window, for Bun and Rust ([#642](https://github.com/fnetai/cli/issues/642)) ([#649](https://github.com/fnetai/cli/issues/649)) ([56eb58e](https://github.com/fnetai/cli/commit/56eb58e3fd77bd5e90ee3eca468042863cfc2761))


### Bug Fixes

* **cli:** a step no longer takes the lines of a pipeline or the messages of an MCP client ([#645](https://github.com/fnetai/cli/issues/645)) ([#647](https://github.com/fnetai/cli/issues/647)) ([b8fbfef](https://github.com/fnetai/cli/commit/b8fbfef9fa28a1036f90837e63f6b6e78e64585e))
* **preflight:** add window suite with WebKitGTK, print skipped names, scope __fnetIsMac, split window expert doc ([#642](https://github.com/fnetai/cli/issues/642)) ([#651](https://github.com/fnetai/cli/issues/651)) ([af0c243](https://github.com/fnetai/cli/commit/af0c243076d8e3e355afadc70d0d5205ee883a0e))
* **rust:** an MCP server over stdio ends when the client closes its output ([#646](https://github.com/fnetai/cli/issues/646)) ([#648](https://github.com/fnetai/cli/issues/648)) ([b53b25d](https://github.com/fnetai/cli/commit/b53b25dc9b54374b7ac4804591b6f71673918a65))
* **window:** back on the page of a Rust project, and a data folder for packaged apps ([#642](https://github.com/fnetai/cli/issues/642)) ([#654](https://github.com/fnetai/cli/issues/654)) ([5c16113](https://github.com/fnetai/cli/commit/5c1611342eba054bb8ca2266d2b59beeb88f721b))


### Documentation

* **changelog:** add upgrade, fixed-issue and limit notes to 1.76.0 ([#638](https://github.com/fnetai/cli/issues/638)) ([35e2d16](https://github.com/fnetai/cli/commit/35e2d16b1416c4e47c5c70156d59c2cd609bac58))
* **deploy:** upload a page to a Google Cloud Storage bucket ([#639](https://github.com/fnetai/cli/issues/639)) ([#658](https://github.com/fnetai/cli/issues/658)) ([b5780aa](https://github.com/fnetai/cli/commit/b5780aac1d3469226c6f25369f9023a9823a4217))

## [1.76.0](https://github.com/fnetai/cli/compare/v1.75.0...v1.76.0) (2026-12-29)

This release makes the Flownet commands start fast, and gives a program an input check of its own. The five commands are compiled ahead of time for each system. A program reads its flags, prints its help and checks its input with code that Flownet writes, the same on Bun and on Rust. Ajv, `jsonschema` and `@fnet/args` are no longer part of a generated program.

### Before you upgrade

- **The text of an input error is new.** It is one line per fault, such as `--port: must be an integer` or `--name: is required`, instead of a block with `instancePath` and `schemaPath`. `--cli-error-format json`, the servers (`http`, `webhook`, `websocket`) and a `ValidationError` in `except:` give the same lines; where the input is not a command line, the name stands without dashes (`port: must be an integer`). The JSON shape, the error name and the exit codes stay. Change a program that reads the old text. MCP messages stay as they were on Bun; 14 of them on Rust now have the words of Bun. (`fnetai/cli#619`)
- **`--help` of a Bun program prints a page** with usage, input and options, as Rust did. The schema that it printed before is under `--help=schema`, as JSON. (`fnetai/cli#619`)
- **Flags are read more strictly on Bun.** `--verbose yes` is refused, only `true` and `false` are taken; a flag without its value says so instead of giving an empty text; `--two-words` for a declared `twoWords` gives the program only `twoWords`, not both spellings. `flags.md` has every rule with an example. (`fnetai/cli#619`)
- **A schema keyword that Flownet cannot check stops the build,** with its place and its name. These are `unevaluatedItems`, `unevaluatedProperties`, `$dynamicRef`, `$dynamicAnchor`, `$recursiveRef`, `$recursiveAnchor`, `$async`, `discriminator`, `formatMinimum`, `formatMaximum`, their `formatExclusive…` forms, an `$id` inside the schema, the old `id` of draft-04, and a `$ref` to another document. On Rust also a `multipleOf` above the 64-bit range. For `input:` without MCP, `features.runtime.validate_input: false` builds as before, without the check. (`fnetai/cli#612`)
- **`require()` of a package with only a default function gives the function itself.** `require('pkg').default` works as before. (`fnetai/cli#630`)
- **A Rust flow refuses a `for:` without `in:` and a `try:` with an empty `except:`** when it is built, as a Bun flow does. The first failed when it ran; the second swallowed the error and skipped the steps after it. (`fnetai/cli#599`)

### New

- **The commands from Homebrew and the GitHub release are compiled ahead of time,** each on a machine of its own system. They start 2.5 to 5 times faster, and a small `fnet build` takes about half the time. A build with hundreds of steps takes about as long as before. `fnet` and `fnode` are 4 to 10 percent larger to download, `frun`, `fbin` and `fservice` a little smaller. `.env` is read as before. (`fnetai/cli#611`)
- **The input check covers more on both runtimes:** `contains`, `propertyNames`, `dependentSchemas`, `nullable`, `$anchor` and others, and on Rust every pattern that JavaScript takes. A Rust MCP server is smaller: 9.4 MB instead of 14.2 for a small node. (`fnetai/cli#612`)
- **An unknown `strategy:` of `parallel:` gets a warning.** `allSettled` and `all-settled` are told the right name, `allsettled`. The step still runs as `all`. `reference/flows.md` has a table of the four strategies. (`fnetai/cli#600`)
- **An `npm` target can give a package more than one command name:** `params.bin` takes a list. (`fnetai/cli#630`)
- **A compiled Bun program with an MCP server leaves out the Ajv copy of the MCP SDK.** When the project uses the SDK itself, the copy stays and `fbin compile` says so. (`fnetai/cli#624`)

### Fixed in this release

- **A large constant list or object in a Rust flow no longer makes the release build take minutes.** 540 KB of constants build in 3 seconds. (`fnetai/cli#598`)
- **A `prompt:` in a terminal on Bun ends when the run is stopped from outside,** and leaves the terminal as it was. (`fnetai/cli#605`)
- **The steps after a `parallel:` in a called flow keep their turn on Bun.** They lost the shared queue after the first `parallel:` there. (`fnetai/cli#601`)
- **A compiled Bun program could stop at its start** because the generated input check asked for a package with `require()`. (`fnetai/cli#610`)
- **A value refused by `not` names what is forbidden:** `--name: must not be one of: "admin", "root"`. (`fnetai/cli#629`)

### Known limits

- A function of your own that is running cannot always be stopped. On Bun it goes on unless it listens to the signal; on Rust only an `async` one stops, at its next `.await`. Its result is thrown away.
- `require()` of a package inside an ES module Core works from the project folder, but not in a compiled Bun program. Use `import`.
- Every known difference between the two runtimes is listed in `reference/rust.md`, and those of flags in `flags.md`.

### Features

* **bun:** read flags and print --help from the shared table, without @fnet/args and Ajv ([#619](https://github.com/fnetai/cli/issues/619)) ([#627](https://github.com/fnetai/cli/issues/627)) ([3795cd6](https://github.com/fnetai/cli/commit/3795cd667bb569054ffda8375a370445c3955344))
* **cli:** no @fnet/args and no Ajv at runtime, and lines that name a forbidden value ([#619](https://github.com/fnetai/cli/issues/619), [#629](https://github.com/fnetai/cli/issues/629), [#630](https://github.com/fnetai/cli/issues/630)) ([#631](https://github.com/fnetai/cli/issues/631)) ([21bd913](https://github.com/fnetai/cli/commit/21bd9134f29b5c4afe62b7f99fe9ecb86b13f7b2))
* **cli:** one line per fault, the same on Bun and Rust ([#619](https://github.com/fnetai/cli/issues/619)) ([#628](https://github.com/fnetai/cli/issues/628)) ([f7fa969](https://github.com/fnetai/cli/commit/f7fa9694199d3bf9fed184bd92b57d8522929ffc))
* **fbin:** leave the MCP SDK's unused Ajv out of compiled programs ([#624](https://github.com/fnetai/cli/issues/624)) ([#634](https://github.com/fnetai/cli/issues/634)) ([4e7008f](https://github.com/fnetai/cli/commit/4e7008fbe9bad3148d4547823fa26d447e5b6318))
* **release:** a switch for ahead-of-time compiled binaries, and a trial on every release target ([#611](https://github.com/fnetai/cli/issues/611)) ([#633](https://github.com/fnetai/cli/issues/633)) ([b474ba4](https://github.com/fnetai/cli/commit/b474ba4b9c3737b540c5b0a46de70059a910dcf5))
* **release:** compile the release binaries ahead of time ([#611](https://github.com/fnetai/cli/issues/611)) ([#635](https://github.com/fnetai/cli/issues/635)) ([f95a3fe](https://github.com/fnetai/cli/commit/f95a3fed0558a36b54a995476c21d1536f51f02a))
* **rust:** check input: with Flownet's own templates, and bound deep schemas on both runtimes ([#612](https://github.com/fnetai/cli/issues/612)) ([#618](https://github.com/fnetai/cli/issues/618)) ([ac9002f](https://github.com/fnetai/cli/commit/ac9002fa973b05dd490603e67a09608ef8df1a9e))
* **schema:** check input: with Flownet's own templates on Bun ([#612](https://github.com/fnetai/cli/issues/612)) ([#617](https://github.com/fnetai/cli/issues/617)) ([66387f0](https://github.com/fnetai/cli/commit/66387f07d29a04700d464eee899dcad23ab2a743))
* **schema:** one check of our own for input: and MCP, Ajv and jsonschema are gone ([#612](https://github.com/fnetai/cli/issues/612)) ([#623](https://github.com/fnetai/cli/issues/623)) ([a92a98a](https://github.com/fnetai/cli/commit/a92a98a43d912a706eae57137efbfaeffb49570e))
* **schema:** one table for flags and --help, and one set of rules for reading them on Rust ([#619](https://github.com/fnetai/cli/issues/619)) ([#626](https://github.com/fnetai/cli/issues/626)) ([6291a1d](https://github.com/fnetai/cli/commit/6291a1df5dce08231b77dc4a2b860b047f68c8a5))


### Bug Fixes

* **bun:** rewrite Ajv runtime require() helpers to static ESM imports ([#610](https://github.com/fnetai/cli/issues/610)) ([#615](https://github.com/fnetai/cli/issues/615)) ([2d31fc4](https://github.com/fnetai/cli/commit/2d31fc4579850571759b3402296299f317ad7f9e))
* **cli:** fast builds of large Rust constants, the same refusals on both runtimes, and prompts that hear the stop signal ([#598](https://github.com/fnetai/cli/issues/598), [#599](https://github.com/fnetai/cli/issues/599), [#600](https://github.com/fnetai/cli/issues/600), [#605](https://github.com/fnetai/cli/issues/605)) ([#636](https://github.com/fnetai/cli/issues/636)) ([b3bc9ef](https://github.com/fnetai/cli/commit/b3bc9efd9e1e021ba310e9f2706ffe557e38cd1d))
* **flows:** reuse the run queue across called flows on Bun ([#601](https://github.com/fnetai/cli/issues/601)) ([#614](https://github.com/fnetai/cli/issues/614)) ([26568f3](https://github.com/fnetai/cli/commit/26568f39fd015670c2d4ca4cc344725df865487f))


### Documentation

* **changelog:** add upgrade, fixed-issue and limit notes to 1.75.0 ([#609](https://github.com/fnetai/cli/issues/609)) ([d490d36](https://github.com/fnetai/cli/commit/d490d36b01dbdd4b86b86e4d1dc637fb07633c39))
* **expert:** what a wrong value prints, and what require() of a package gives ([#619](https://github.com/fnetai/cli/issues/619), [#630](https://github.com/fnetai/cli/issues/630)) ([#632](https://github.com/fnetai/cli/issues/632)) ([d3ddd1d](https://github.com/fnetai/cli/commit/d3ddd1dccd200abc605b93ecadacdc5ecfac33f2))


### Code Refactoring

* **schema:** route Bun and Rust input validation behind schemaView switch ([#612](https://github.com/fnetai/cli/issues/612)) ([#616](https://github.com/fnetai/cli/issues/616)) ([7e7582d](https://github.com/fnetai/cli/commit/7e7582d282e392a932ee3174324d52ab7f1468c6))

## [1.75.0](https://github.com/fnetai/cli/compare/v1.74.0...v1.75.0) (2026-12-27)

This release makes a Flownet program safe to host. A server has a limit on what it takes, a stopped run ends at once, `parallel:` can cancel the branches nobody needs any more, a secret stays out of questions and crash texts, and a host can read an error without matching words. All of it works in Bun and in Rust flows.

### Before you upgrade

- **Servers take request bodies up to 128 MiB.** `http`, `webhook` and the A2A server of a Rust flow had no limit before; a larger body now gets `413`. Raise or lower it with `features.cli.max_body` or `--cli-max-body <size>`. MCP over HTTP now takes 128 MiB too, where Rust stopped at 4 MiB and Bun with `sdk: 1` at 100 KiB. The defaults of websockets stay: 100 MiB for `websocket`, 16 MiB for MCP. The setting changes these too. (`fnetai/cli#277`)
- **An MCP server on Bun signs `requestState`,** as Rust does. A client that hands it back unchanged sees no difference. A client that changes it is refused, and so is a question that is still open when the server restarts. Set `FNET_MCP_STATE_KEY` to keep open questions over a restart, or to share them between instances. It needs 32 bytes or more; the server does not start with a shorter one. (`fnetai/cli#557`)
- **`features.cli.pipeline: false` takes the pipeline mode away from a Rust program.** It was ignored before. (`fnetai/cli#584`)
- **Deploy targets are checked before the build.** A target that cannot run is refused before anything is built or published. A `token:` that was ignored until now, such as one written as plain text, is refused as well. (`fnetai/cli#298`)
- **A program with `secrets:` that crashes on Bun** prints the same error, without the last line `Bun v…`. (`fnetai/cli#593`)

### New

- **`cancel: true` on `parallel:`** ends the branches that are no longer needed: with `race` at the first end, with `any` at the first success, with `all` at the first error. Their waits and requests end at once, and their programs are told to end, then killed after 5 seconds. (`fnetai/cli#439`)
- **`--cli-error-format json`,** or `features.cli.error_format: json`, writes the error of a program as one JSON line on stderr: `{"error":{"message":"…","name":"…","code":"…","status":404}}`. What an error does not have is left out. The default stays `text`. (`fnetai/cli#271`)
- **`fnet check` and `fnode check`** check the types of a project without building it. `features.check: true` does it in every build. A Bun project needs Bun 1.5.0. (`fnetai/cli#469`)
- **`token: secret:<name>` on `npm`, `crates` and `atom` targets** reads the token where the project keeps its secrets: the environment, then `.fnet/secrets.fnet`. A host that hands out secrets is the only one asked. (`fnetai/cli#298`)
- **`env:` in a play list** sets variables for the program that `fnet play` starts. `<tmp>` gives it a new, empty folder in each round, and removes it afterwards. `null` takes a variable away. (`fnetai/cli#587`)

### Fixed in this release

- **A stop from outside ends the run at once.** An `http:` request in flight no longer runs to its end, on both runtimes. On Rust the same holds for `sleep:`, `wait:` and `parallel:`, and the branches of an `unordered: true` group no longer go on after an MCP call was cancelled. (`fnetai/cli#595`)
- **A stopped run is not taken for a finished or a failed one.** On Bun, a stop inside `strategy: any` or an `unordered: true` group now ends with `RUN_STOPPED`; on Rust, so does a flow whose last step is an `unordered: true` group. (`fnetai/cli#439`, `fnetai/cli#595`)
- **Two cases on Bun where steps of a background branch were lost** without a word: an ordered `parallel:` inside an `unordered: true` one, and a called module inside a branch. (`fnetai/cli#439`)
- **A secret in a question stays out of what MCP and A2A send,** and out of the history and the log. (`fnetai/cli#557`)
- **A crash on Bun no longer prints a declared secret.** (`fnetai/cli#593`)
- **The npm token is no longer written into `.workspace/<name>/.npmrc`.** Files from earlier deploys stay where they are; delete them if they hold a token. (`fnetai/cli#298`)
- **An A2A task on Bun ends also when the client of its stream has gone.** It stayed `WORKING` for good. (`fnetai/cli#556`)
- **`fbin install` keeps every record when several run at once.** On Windows some were lost. (`fnetai/cli#596`)
- **`--cli-mode http --help` on Bun prints the help.** It started the server. (`fnetai/cli#277`)
- **A `parallel:`, `steps:` or `switch:` that is not a list** stops the build with the name of the step and what belongs there. (`fnetai/cli#584`)

### Known limits

- A `prompt:` in a terminal on Bun does not end when the run is stopped from outside. MCP and A2A questions do. (`fnetai/cli#605`)
- A function of your own that is running cannot always be stopped. On Bun it goes on unless it listens to the signal; on Rust only an `async` one stops, at its next `.await`. Its result is thrown away.
- An unknown `strategy:` without `cancel:` still runs as `all`. (`fnetai/cli#600`)
- A written list of a few hundred numbers or texts in a Rust flow makes the release build take minutes. A dev build is not affected. (`fnetai/cli#598`)
- Every known difference between the two runtimes is listed in `reference/rust.md`.

### Features

* **cli:** --cli-error-format json, errors with their facts on stderr ([#271](https://github.com/fnetai/cli/issues/271)) ([#594](https://github.com/fnetai/cli/issues/594)) ([524a22d](https://github.com/fnetai/cli/commit/524a22da36d783e9dfde5b4a317b6f8f04b113c5))
* **cli:** request body limits and fnode/fnet check ([#277](https://github.com/fnetai/cli/issues/277), [#469](https://github.com/fnetai/cli/issues/469)) ([#592](https://github.com/fnetai/cli/issues/592)) ([8c71f9c](https://github.com/fnetai/cli/commit/8c71f9cb1f3f16f9e22d2ad45de049c4c0860406))
* **deploy:** support token: secret:&lt;name&gt; lookup across npm, crates, and atom ([#298](https://github.com/fnetai/cli/issues/298)) ([#597](https://github.com/fnetai/cli/issues/597)) ([a0bb8cd](https://github.com/fnetai/cli/commit/a0bb8cd1932bec7165bf3b957e6b69a05d85b347))
* **flows:** cancel: true on parallel: for Bun and Rust ([#439](https://github.com/fnetai/cli/issues/439)) ([#603](https://github.com/fnetai/cli/issues/603)) ([a97f8d1](https://github.com/fnetai/cli/commit/a97f8d10ef63b5f971e917778f33b026bb6cbe25))
* **mcp:** sign Bun requestState and add FNET_MCP_STATE_KEY ([#586](https://github.com/fnetai/cli/issues/586)) ([2977779](https://github.com/fnetai/cli/commit/2977779fa43437cb6d73e9b5273d13072f1113a9))
* **play:** env: in a play list, a Rust pipeline switch and clearer build errors ([#584](https://github.com/fnetai/cli/issues/584), [#587](https://github.com/fnetai/cli/issues/587)) ([#589](https://github.com/fnetai/cli/issues/589)) ([304c3ff](https://github.com/fnetai/cli/commit/304c3ffd002103840eab7602f8637bc7a92e200b))


### Bug Fixes

* **a2a:** keep draining Bun SendStreamingMessage on disconnect ([#556](https://github.com/fnetai/cli/issues/556)) ([#588](https://github.com/fnetai/cli/issues/588)) ([1331230](https://github.com/fnetai/cli/commit/13312305b0ad91d51f29fa293169283677a237a1))
* **fbin:** serialize registry lock with bun:sqlite BEGIN EXCLUSIVE ([#596](https://github.com/fnetai/cli/issues/596)) ([#602](https://github.com/fnetai/cli/issues/602)) ([b0fc0f5](https://github.com/fnetai/cli/commit/b0fc0f55cf2a5617ea93d456d7fac4b31b79c79e))
* **flows:** stop in-flight http, sleep, wait, and parallel groups on outer stop ([#595](https://github.com/fnetai/cli/issues/595)) ([#606](https://github.com/fnetai/cli/issues/606)) ([416189d](https://github.com/fnetai/cli/commit/416189d160d4a0a6c7b752def17d19e99d1de3db))
* **mcp,a2a:** redact secrets in prompt elicitation with safe initial and choice mapping ([#585](https://github.com/fnetai/cli/issues/585)) ([a8d9897](https://github.com/fnetai/cli/commit/a8d989783201457f5a028711d9f50575621b48a3))
* **secrets:** a crash on Bun no longer prints a declared secret ([#593](https://github.com/fnetai/cli/issues/593)) ([#604](https://github.com/fnetai/cli/issues/604)) ([0422c23](https://github.com/fnetai/cli/commit/0422c23a686a8cc3c9698ee2001db22cc2b71d21))


### Documentation

* **changelog:** add upgrade, fixed-issue and limit notes to 1.74.0 ([#583](https://github.com/fnetai/cli/issues/583)) ([ce8e809](https://github.com/fnetai/cli/commit/ce8e8090da03cf233776c9be44a08ecac45d14cc))

## [1.74.0](https://github.com/fnetai/cli/compare/v1.73.0...v1.74.0) (2026-12-26)

This release completes the Rust flow. A flow with `features.runtime.type: rust` now schedules, asks questions, serves an A2A agent and runs the built-in operations of `shell:`, as a Bun flow does. The branches of `parallel:` run in the same written order on both runtimes, and a run that is stopped takes its programs with it.

### Before you upgrade

- **The branches of `parallel:` run in a fixed order.** They take turns, step by step, in the order they are written, on both runtimes. Two things can change in your flows:
  - On Rust, branches that calculate no longer spread over the cores by themselves. Write `unordered: true` on the step to have that back.
  - A flow where a step sends a `signal:` and only the *next* step waits for the answer can now miss it. Write `wait:` on the step that signals. (`fnetai/cli#468`)
- **A question that nobody can answer is refused on Bun.** `prompt:`, `prompt::` and `pause:` fail at once with the code `PROMPT_NOT_ASKED` in `pipeline`, in `call`, in MCP over stdio, and in a server that was not started in a terminal. Before, such a flow waited without an end, or took the next message of the protocol for the answer. Answers piped into a server (`echo Ada | <server>`) are no longer read. A server in a terminal asks as before, and an MCP or A2A client is asked as before. (`fnetai/cli#553`)
- **`env:` in `shell:` adds up.** The variables of a group are laid over those of the group around it, no longer put in their place. `null` unsets a variable for that group. `env::set` and `env::delete` change the run, never your process. (`fnetai/shell-flow#27`, `fnetai/cli#558`)
- **In a Rust flow, only a path may follow `v::` and `for::`.** `v::k == 'a'` and `v::n + 1` gave an empty value without a word; now the build stops and says to write an `e::` expression. A few rare keys need quotes: `v::o['@type']`, not `v::o.@type`. Names with a dash (`v::first-name`) go on working, and `v::n-1` warns, because it reads a variable named `n-1`. Bun does not change. (`fnetai/cli#578`)
- **`retry: { delay: 0 }` waits 0 seconds,** and `attempts: 0` stops the build. Both were read as if nothing had been written. (`fnetai/cli#545`)
- **A `call:` with `from:` or `import:` calls that module,** also when a flow of the project has the same name. (`fnetai/cli#548`)
- **A literal cron or time zone that can never run stops the build,** with the name of the step. (`fnetai/cli#559`)
- **`--cli-port`, `<BIN>_PORT`, `cli.port` and `--ws-heartbeat` take whole numbers only.** Anything else ends the program with exit code `1` and names the value. (`fnetai/cli#571`)
- **`return: null` in a Rust flow prints `null`,** as on Bun. Before, it printed nothing without `--stdout-format json`. (`fnetai/cli#569`)

### New

- **Rust flows run what they refused before:**
  - `schedule:`, with cron nicknames, seconds and time zones. (`fnetai/cli#559`)
  - `prompt:` steps, eleven types, with `validate:` and `skip:` as Rust closures. (`fnetai/cli#561`)
  - `skill:`, `agent:` and `--cli-mode a2a`: an A2A agent in one program. (`fnetai/cli#564`)
  - Questions through MCP: a `prompt:` step asks the client in a flow with `tool:`, `resource:` or `prompt-template:`. (`fnetai/cli#565`, `fnetai/cli#563`)
  - `receive: { ask }` in a terminal, through MCP and through A2A. (`fnetai/cli#566`)
  - the built-in operations of `shell:`: `json::`, `txt::`, `encode::`, `decode::`, `hash::`, `time::`, `assert::`, `env::`, `file::`, `http::` and `prompt::`, and `pause:`. (`fnetai/cli#558`, `fnetai/cli#560`)

  A program holds the code and the crates of these only when its flow uses them.
- **`v::` on Rust reads `?.` and a letter of a text:** `v::order?.id`, `v::name[0]`, `v::o['any key']`. (`fnetai/cli#578`)
- **`unordered: true` on `parallel:`** lets the branches run each on its own. (`fnetai/cli#468`)
- **`page: { title }` on a step sets the title of the browser page.** (`fnetai/cli#549`)
- **A build on Bun warns about `prompt: [q1, q2]`,** which asks `q1` only. Several questions are written as a list in the list: `prompt: [[q1, q2]]`. (`fnetai/cli#554`)
- **Two more warnings when a Bun project is built:** `from:` without `import:`, and `steps:` in a `shell:` step in place of `commands:`. Both did nothing without a word. (`fnetai/cli#572`, `fnetai/cli#573`)

### Fixed in this release

- **A cancelled run ends the programs of its `shell:` step,** and no program of another run. (`fnetai/cli#555`, `fnetai/cli#575`)
- **On macOS, a system program left in the background ends with its flow,** also when the shell that started it ends at once. (`fnetai/cli#551`, `fnetai/cli#568`)
- **A Rust run that is cancelled between two steps, or while `retry:` waits, stops,** when the flow has a step that starts a program, waits or asks. (`fnetai/cli#552`)
- **Stopping a run on Bun wakes a `sleep:` and a `wait:`** with `RUN_STOPPED`. (`fnetai/cli#468`)
- **The MCP server of a Bun project answers the calls that still run when its input ends,** and stays open on a line over 10 MiB. The limit is 16 MiB, as on Rust. `cli.mcp.session_idle` counts from the end of the last call. (`fnetai/cli#570`)
- **`schedule:` on Bun:** a written `timezone:` works, `enabled:` may be an expression, and a step with `enabled: false` gives its `return:`. (`fnetai/cli#559`)
- **`receive: { ask }` on Bun:** a question after an `until:` that had passed is asked once, a later question is not ended by the deadline of an earlier one, and an optional field may stay empty in a terminal. (`fnetai/cli#566`)
- **A program that the system cannot start** (too many open files, for example) fails its step with a name and a code such as `EMFILE`. (`fnetai/cli#567`)
- **`--cli-port 0` prints the real port** in A2A and in MCP over HTTP with `sdk: 1`. (`fnetai/cli#553`)
- **`frun` no longer warns** about the `description` and `usage` of a group. (`fnetai/cli#543`)

### Known limits

- `form:`, `page:`, `new:`, `features.app` and `filemap:` are refused in a Rust flow. So are `fnet deploy` and `fnet play`.
- A Rust flow does not run in an Atom: `features.host`, `type: atom`, and `receive:` with `message:` or with `until:` alone are refused. That is an epic of its own now. (`fnetai/cli#581`)
- On Rust, `http`, `webhook` and `websocket` refuse a question also when the server runs in a terminal, where Bun asks. So do `prompt::` and `pause:` in every server mode. MCP and A2A clients are asked by a `prompt:` step on both.
- Every known difference between the two runtimes is listed in `reference/rust.md`.

### Features

* a question that nobody can answer is refused on Bun, and a prompt: list with several questions warns ([#553](https://github.com/fnetai/cli/issues/553), [#554](https://github.com/fnetai/cli/issues/554)) ([#579](https://github.com/fnetai/cli/issues/579)) ([74ad52e](https://github.com/fnetai/cli/commit/74ad52ec11de7ce2d92e100190cfb8e9cfdd6475))
* **rust-flow:** a prompt: step in an MCP tool asks the client ([#565](https://github.com/fnetai/cli/issues/565)) ([c84961b](https://github.com/fnetai/cli/commit/c84961ba7deb5d7188b9bf9c413b44bac8515532))
* **rust-flow:** A2A, skill: and agent: in a Rust flow ([#564](https://github.com/fnetai/cli/issues/564)) ([51b2464](https://github.com/fnetai/cli/commit/51b2464aed9f0e095c74ca8c617f9c554b6bd054))
* **rust-flow:** prompt: steps, eleven types with validate: and skip: ([#561](https://github.com/fnetai/cli/issues/561)) ([d0b3ebe](https://github.com/fnetai/cli/commit/d0b3ebe6e927a9e08ed6ebbee68c309f9d05cd33))
* **rust-flow:** prompt:: and pause: in a shell: step ([#560](https://github.com/fnetai/cli/issues/560)) ([37d193a](https://github.com/fnetai/cli/commit/37d193a1ec905cc0c912b1c2dc7dfb1293a7df4d))
* **rust-flow:** receive: { ask } without a host asks in the terminal, through MCP and A2A ([#566](https://github.com/fnetai/cli/issues/566)) ([1251f35](https://github.com/fnetai/cli/commit/1251f35029e9156813dc25043836f4f69c28171a))
* **rust-flow:** schedule: in a Rust flow, and timezone: and enabled: that work on Bun ([#559](https://github.com/fnetai/cli/issues/559)) ([db88ae9](https://github.com/fnetai/cli/commit/db88ae9eeb2fb564c52085d565f08b038f567ebc))
* **rust-flow:** the built-in operations of a shell: step, and env: that adds up ([#558](https://github.com/fnetai/cli/issues/558)) ([01bb9d4](https://github.com/fnetai/cli/commit/01bb9d4320e0bf1b53513f0fc41bc3679fd423f2))
* **rust:** a prompt: step asks the MCP client in resource: and prompt-template: flows too ([#577](https://github.com/fnetai/cli/issues/577)) ([cce1d9a](https://github.com/fnetai/cli/commit/cce1d9a62844b7c9009671295362c2b1a117a2de))
* **rust:** v:: reads ?. and s[0], and what is not a path stops the build ([#578](https://github.com/fnetai/cli/issues/578)) ([#580](https://github.com/fnetai/cli/issues/580)) ([1245867](https://github.com/fnetai/cli/commit/124586734122e9164ced0388546c568781f69703))
* the branches of parallel: run in a fixed order, unordered: true turns that off ([#550](https://github.com/fnetai/cli/issues/550)) ([db0ec8c](https://github.com/fnetai/cli/commit/db0ec8c4614e396ee079e946a193a3291366e859))


### Bug Fixes

* a cancelled run ends the programs of its shell: step, and no program of another run ([#555](https://github.com/fnetai/cli/issues/555), [#575](https://github.com/fnetai/cli/issues/575)) ([#576](https://github.com/fnetai/cli/issues/576)) ([1e2bb24](https://github.com/fnetai/cli/commit/1e2bb24c57f843cd46880431500c8996421048f9))
* a step with a module calls that module, not the flow of the same name ([#548](https://github.com/fnetai/cli/issues/548)) ([64b91c3](https://github.com/fnetai/cli/commit/64b91c3c8cf077ce78ce45e919512b53440734df))
* five small faults found while 1.73.0 was made ([#547](https://github.com/fnetai/cli/issues/547)) ([03743b2](https://github.com/fnetai/cli/commit/03743b2e3efb6af76e86b1286cec3a4b66980615))
* **flow:** page: { title } on a step sets the title of the browser page ([#549](https://github.com/fnetai/cli/issues/549)) ([ebe6899](https://github.com/fnetai/cli/commit/ebe689961a5d16331691e88e14e605bcdae62607)), refs [#546](https://github.com/fnetai/cli/issues/546)
* on macOS no program outlives a step whose shell ends at once (pipeline:, call: bin:, play, build) ([#568](https://github.com/fnetai/cli/issues/568)) ([97e8208](https://github.com/fnetai/cli/commit/97e8208a21dec89189f40132a727f66bba5b5e11))
* return: null prints null in a Rust flow, and a step names the error when a program cannot start ([#569](https://github.com/fnetai/cli/issues/569)) ([e18a0ed](https://github.com/fnetai/cli/commit/e18a0edc3bd9655b59519604c94b8ffbc94cde67))
* **rust:** a run that is cancelled between two steps stops ([#552](https://github.com/fnetai/cli/issues/552)) ([b40ea8e](https://github.com/fnetai/cli/commit/b40ea8e679bdb449c9da7f5c299ab73e5d8a2f25))
* **rust:** a system program left in the background ends with the flow on macOS ([#551](https://github.com/fnetai/cli/issues/551)) ([d9600a9](https://github.com/fnetai/cli/commit/d9600a9dd18cebf09e5d770cc74cef78c8cfa77b))
* the MCP server of a Bun project answers what runs before it ends, and stays open on a long line ([#570](https://github.com/fnetai/cli/issues/570), [#571](https://github.com/fnetai/cli/issues/571), [#572](https://github.com/fnetai/cli/issues/572), [#573](https://github.com/fnetai/cli/issues/573)) ([#574](https://github.com/fnetai/cli/issues/574)) ([c248b64](https://github.com/fnetai/cli/commit/c248b6485f63c1727b3f052c6c88382dc65d66fd))


### Documentation

* **changelog:** add upgrade, fixed-issue and limit notes to 1.73.0 ([#541](https://github.com/fnetai/cli/issues/541)) ([cf76abd](https://github.com/fnetai/cli/commit/cf76abd73f40ed9b80a368b11b9ce6a256d62e64))
* **expert:** answer four questions about templates, forks and picked versions ([#542](https://github.com/fnetai/cli/issues/542)) ([f5a4283](https://github.com/fnetai/cli/commit/f5a428393ffeb4ad2b055159b5b19724daaa8e64))

## [1.73.0](https://github.com/fnetai/cli/compare/v1.72.0...v1.73.0) (2026-12-24)

This release makes every program started by Flownet end cleanly when its step finishes or times out, gives each runtime its own `.workspace/<name>/` folder, and removes silent differences between Bun and Rust. Projects that already match their declared settings keep working; where something was quietly ignored before, the CLI now says so clearly or refuses to build.

### Before you upgrade

- **Input validation is now on by default in server and pipeline modes.** When a project declares an `input:` schema, `http`, `webhook`, `websocket`, and JSON `pipeline` modes validate incoming data and fill `default:` values on both Bun and Rust. Validation errors name only the field path and rule, never the value sent. On Rust this requires Rust `1.88+` and adds the `jsonschema` crate: for a node with `input:`, the program grows because it now validates its input, and the new `[profile.dist]` profile only softens that growth (small Rust node with `input:`, macOS arm64):

  | Build | `fnode build` | `cli:compile` |
  | --- | ---: | ---: |
  | `1.72.0` | `0.66 MB` | `0.66 MB` |
  | this release | `8.40 MB` | `5.75 MB` |
  | `validate_input: false` | `0.79 MB` | `0.63 MB` |

  To restore the older, smaller, unvalidated behavior, set `features.runtime.validate_input: false`. (`fnetai/cli#269`, `fnetai/cli#531`)
- **Workspaces moved to `.workspace/<name>/`.** Bun builds live in `.workspace/bun/` and Rust builds live in `.workspace/rust/`. Existing `.workspace/.bin/` binaries and unrecognized files are kept, and `.cache/` (plus `Cargo.lock` on Rust) is carried over automatically. Update any scripts pointing at `.workspace/dist/...`, re-run `bun link` from inside `.workspace/<name>/`, update `file:` / `link:` / `path:` dependencies, and check relative `CARGO_TARGET_DIR` paths. Older `../` paths in `fnode.yml` / `fnet.yml` that only resolve from the old flat layout now fail with a hint to run `fnode migrate` / `fnet migrate`; Rust `#[path = "..."]` references now resolve directly from your source folder. Running an older `1.72.x` CLI after upgrading will wipe nested folders. (`fnetai/cli#484`)
- **A program runs one folder deeper.** Its working directory is `.workspace/<name>/`, so the project is `../../` from there, no longer `../`. This matters for relative paths in your own code and for `updates: { watch: ... }` of an MCP resource. Paths in the project file, and `write:` in a play list, count from the project root. (`fnetai/cli#484`)
- **Give the run command the same `--ftag` as the build when the tag changes the runtime.** After `fnode build --ftag x`, a plain `fnode cli` looks in the workspace of the untagged project. If that is another runtime, it stops and lists the workspaces that exist, or runs what was built there earlier. (`fnetai/cli#484`)
- **Compiled binaries are now trimmed by default.** On Bun, `fbin compile`, `cli:compile`, `cli:install`, `fnode install`, and `fnet install` shrink executables from about `140 MB` to `69–72 MB` on macOS (`85–86 MB` on Windows). Under trim, Bun does **not** load `bunfig.toml` unless `--autoload-bunfig` is passed; if a program calls a removed runtime API, it fails with `ERR_FEATURE_REMOVED` and prints the opt-out hint. `cli:compile:dev` stays untrimmed unless `features.cli.trim` is set explicitly. On Rust, `cli:compile`, `cli:install`, `fnode install`, `fnet install`, and `binary` deploy build with the new stripped `dist` profile while plain `fnode build` and `--dev` stay unchanged. To turn trimming off, set `features.cli.trim: false` or pass `fbin compile --no-trim`. (`fnetai/cli#478`, `fnetai/cli#531`)
- **The `gitlab` deploy target has been removed.** `npm` and `gcs` are unchanged; a project that needs to push to GitLab can run `git push` in its own script. (`fnetai/cli#531`)
- **Child processes your own code starts and leaves behind now end with your program.** Pass `detached: true` to keep them running after your program exits. (`fnetai/cli#515`, `fnetai/cli#531`)
- **`timeout:` on a group in `shell:` or `frun` now stops the group and fails with exit code `124`.** Up to `1.72.0`, commands in the group kept running in the background. (`fnetai/cli#515`, `fnetai/cli#531`)
- **In a Rust flow, a bare number in `timeout:` now means seconds everywhere.** Previously it meant milliseconds on `command:` and top-level `shell:`; use an explicit duration string such as `"500ms"` or `"5s"` to avoid ambiguity. (`fnetai/cli#512`)
- **Single-dash CLI flags are now errors.** `-ftag`, `-fargs`, and `-fworkspace` fail with exit code `1` on CLI commands and warn once before passing through on pass-through commands (`bun`, `cargo`, `run`, and others). Use `--ftag`, `--fargs`, and `--fworkspace`. (`fnetai/cli#531`)
- **Unsupported Rust settings now stop the build.** Rust builds refuse `fnet deploy`, `fnet play`, a `cli:` entry flow, `call:` with `new:` / `context:`, and enabled `features.host`, `features.app`, `features.copy`, `features.form`, `features.cli.extend`, `features.cli.fargs`, and `features.back` instead of silently ignoring them. Each error names the per-runtime opt-out (for example `t::rust::s::features.copy: false`). Disabling-only settings (`false`) never trigger a warning or error. (`fnetai/cli#531`)
- **A `docker` deploy with `template: gcloud` needs `gcloud.project_id` in its config.** Without it the deploy now stops before anything is written, and names the config; before, it wrote a build script with an empty project. (`fnetai/cli#531`)
- **`project.format` accepts only `esm` or `cjs`.** Values such as `umd` previously succeeded and wrote an empty file; they are now rejected at build time. (`fnetai/cli#531`)

### New

- **Multiple workspaces in one project.** Pick a custom workspace folder with `--fworkspace <name>` or `features.workspace`. Each workspace carries a marker file (`.fnet-workspace.json`) so commands run from inside `.workspace/<name>/` find the right project root without leaking machine paths into published packages. (`fnetai/cli#484`)
- **Renew chosen package versions with `build --update`.** Unpinned npm version ranges stay in `.workspace/<name>/.cache/` across ordinary builds (while `bun.lock` / `bun.lockb` are dropped on every Bun build so patch updates inside the range still arrive), and `Cargo.lock` stays on Rust. Run `fnode build --update` or `fnet build --update` to renew them: Bun prints each range change (for example `ms ^1.0 -> ^2.1`), Rust runs `cargo update`, and a failed registry lookup leaves previous choices untouched. (`fnetai/cli#531`)
- **Clean process-tree shutdown on macOS, Linux, and Windows.** Every child process started by `call: bin:`, `pipeline:`, `shell:`, and the CLI is tracked and ended together when a step finishes, times out, receives `SIGINT`/`SIGTERM`, or calls `exit:` (including Windows Job Objects). (`fnetai/cli#515`, `fnetai/cli#527`, `fnetai/cli#531`)
- **Smaller shipped Rust binaries with `[profile.dist]`.** `cli:compile`, `cli:install`, `fnode install`, `fnet install`, and `binary` deploy strip symbols and compile with `codegen-units = 1` at full `opt-level = 3` (no LTO, which measured smaller and faster to rebuild than thin LTO on both `input:` nodes and `http:` flows). Plain `fnode build` and `--dev` are untouched. (`fnetai/cli#531`)
- **Warnings for mistyped `when:`, unknown step keys, and unused flow keys.** Unknown keys in `when:`, multiple keys, lists, and objects/lists under `not:`, unknown keys in shell steps, and ignored flow options (`retry.on`, `except.as`, `http.{responseType,followRedirects,validateStatus}`) now print warnings naming only the key (never a value). On Bun, repeated warnings inside a loop print once per run. (`fnetai/cli#531`)
- **`retry.onRetry` on Bun.** Flows on Bun now run `retry.onRetry` after each failed attempt and before waiting, propagating errors to match Rust. (`fnetai/cli#531`)
- **Extra Rust build-time checks and error support.** Rust builds now check `Context::secret("...")` reads and MCP tool `$schema` dialects, accept `Box<dyn std::error::Error + Send + Sync>` returned from Rust Core functions while preserving downcasted errors, and verify `rustc 1.88+` before running Cargo when input validation is enabled. (`fnetai/cli#531`)
- **Explicit `react_version` pinning.** `app.react: true` with an explicit `react_version` (such as `16` or `17`) now installs the matching `react` and `react-dom` major version instead of React 19. (`fnetai/cli#531`)

### Fixed in this release

- **Commands inside `each::` inside `steps:`, `parallel:`, or another `each::` ran with an empty value.** On `@fnet/shell-flow` `0.7.0` and older (and earlier Rust builds), loop variables were cleared before running nested bodies. Both Bun (`0.8.0`) and Rust now keep all loop variables in scope at every depth. (`fnetai/cli#531`)
- **Windows `useScript: true` hung, broke on spaces, and printed the commands into the output.** Both Bun and Rust now run generated `.bat` scripts with `cmd.exe /d /s /c ""...""` and start them with `@echo off` so commands never echo into stdout or `captureName` values. (`fnetai/cli#531`)
- **A failed `pipeline:` step says why.** When the program prints nothing, ends with 0 and has said something on its standard error, the error of the step is now `Pipeline '<binary>' printed no output: <what it said>`, with secrets removed. Before, it was `Failed to parse pipeline output as JSON`. `format: text` is unchanged. (`fnetai/cli#267`)
- **An object's own `context:` now merges over the outer context** instead of replacing it on both Bun and Rust. (`fnetai/cli#531`)
- **Missing required template variables (`{{name!}}`) now print their error** (`Required template variable not found: name`) even under `onError: stop`, on both Bun and Rust. (`fnetai/cli#531`)
- **`sleep:`, `echo:`, and `pause:` work on Windows and Linux in `@fnet/shell-flow`.** `sleep:` uses a cancellable timer (supporting waits longer than 24.8 days), `echo:` avoids POSIX escaping on Windows, and `pause:` now works cleanly in Linux `dash` (prompting once via `read REPLY`), uses `terminal: false` on Windows so `Ctrl+C` stays a console event, and fails with a clear message (`Pause operation failed: the input ended before Enter was pressed`) through `onError` when input ends before Enter. (`fnetai/cli#531`)
- **On Windows, flow step names in error messages and generated code are now `/main/step` instead of `\main\step`.** Using POSIX separators for logical step keys also fixes `params: [json]` on Windows and removes backslash corruption across flow diagnostics and IR snapshots. (`fnetai/cli#531`)
- **`exit:` cleanly parks concurrent `fork:` and `parallel:` branches** instead of rejecting them during shutdown. (`fnetai/cli#531`)
- **Block `timeout:` in `shell:` uses seconds everywhere** and ends the whole child process tree in one grace period (exit code `124`). (`fnetai/cli#512`, `fnetai/cli#531`)
- **`fnode create` and `fnet create` build with the same CLI that ran `create`**, ignoring any older copy earlier on `PATH`. (`fnetai/cli#324`)
- **Built `dist/fnet` can build Rust flows with `http:` steps again**, fixing a missing `package.json` error when reading the CLI version. (`fnetai/cli#531`)
- **`features.cli.fargs: true` boolean shorthand** no longer throws a `Reflect.has` error. (`fnetai/cli#531`)
- **Stricter template rendering and lookup.** Templates now fail loudly on undefined values, ignore stray `template/` folders inside the user's current directory (while keeping explicit user Docker deploy templates), and check escaped Windows backslashes when verifying host bundles do not leak local paths. (`fnetai/cli#531`)
- **Legacy `fnet/flow.bpmn` cleanup and unified validation errors.** Rust flows now remove generated legacy `fnet/flow.bpmn` files like Bun, and Bun CLI modes share one validation error format. (`fnetai/cli#531`)

### Known limits

- `fnet deploy` and `fnet play` are not supported on Rust flows yet (use `fnet cli:install` to install locally). (`fnetai/cli#532`)
- Built-in `shell:` operations (`json::`, `txt::`, `file::`, `http::`, `encode::`, `decode::`, `hash::`, `time::`, `assert::`, `env::`, `prompt::`, `filemap:`, `pause:`) are Bun-only and refused on Rust. (`fnetai/cli#531`)
- Default stdout without `--stdout-format json` differs slightly between Bun (`null` / `util.inspect`) and Rust (empty / pretty JSON). (`fnetai/cli#532`)
- After `wait:`/`signal:` releases a branch inside `parallel:`, continuation order can still differ between Bun and Rust. (`fnetai/cli#468`)
- Rust `http:` validates TLS only against bundled `webpki-roots` (private CAs via `NODE_EXTRA_CA_CERTS` or `SSL_CERT_FILE` are not trusted). (`fnetai/cli#531`)
- `gcloud` Docker deploy does not forward `env:` or `args:`, and `gcs` `dryRun: true` still uploads (`dry_run: true` passes `--dryRun`); deploy redesign is tracked separately. (`fnetai/cli#537`)
- Generating the Rust input validator at build time (so `input:` nodes no longer need the `jsonschema` crate) is planned separately. (`fnetai/cli#532`)
- Two projects with the same crate name and version that are built at the same time with one `CARGO_TARGET_DIR` can still get each other's program. A workspace with a name of its own is kept apart. (`fnetai/cli#513`)
- `filemap:` cannot be stopped in the middle. (`fnetai/cli#515`)
- A program started with `Bun.spawn`, `Bun.$`, or a synchronous call stays running when the parent ends by a signal nobody hears. (`fnetai/cli#515`)
- On Windows, typed-ahead or piped lines after a `pause:` step are consumed by the first `node:readline` reader and lost for a second `pause:` or later command. (`fnetai/cli#531`)



### Features

* **build:** build --update renews the chosen package versions ([#531](https://github.com/fnetai/cli/issues/531)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **compile:** compiled programs are trimmed by default ([#531](https://github.com/fnetai/cli/issues/531)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **deploy:** remove the gitlab deploy target ([#531](https://github.com/fnetai/cli/issues/531)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **input:** input is validated by default in the server and JSON pipeline modes ([#269](https://github.com/fnetai/cli/issues/269)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **pipeline:** a JSON pipeline step that prints nothing says why ([#267](https://github.com/fnetai/cli/issues/267)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **process:** all that a flow, frun or the CLI starts ends with it, in order, on Bun, Rust and Windows ([#515](https://github.com/fnetai/cli/issues/515), [#527](https://github.com/fnetai/cli/issues/527)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **rust:** shell: in Rust flows follows the rules of Bun ([#531](https://github.com/fnetai/cli/issues/531)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **workspace:** each runtime builds in its own .workspace/&lt;name&gt;/, and --fworkspace names one ([#484](https://github.com/fnetai/cli/issues/484)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))


### Bug Fixes

* **build:** a setting that a runtime does not support stops the build and names the way out ([#531](https://github.com/fnetai/cli/issues/531)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))
* **templates:** undefined values fail, dead and doubled templates are gone ([#499](https://github.com/fnetai/cli/issues/499), [#518](https://github.com/fnetai/cli/issues/518)) ([ddc9b06](https://github.com/fnetai/cli/commit/ddc9b0628b291ca6082424392f3509859395c4fc))


### Documentation

* **changelog:** add visible-behaviour, fixed-issue and limit notes to 1.72.0 ([#530](https://github.com/fnetai/cli/issues/530)) ([6bc12f5](https://github.com/fnetai/cli/commit/6bc12f51e75bc24fbe8af8b294b8b81d2a79327d))

## [1.72.0](https://github.com/fnetai/cli/compare/v1.71.0...v1.72.0) (2026-12-22)


### Changed (visible behaviour)

`frun` and a flow are the root process of all that they start. When they end, whatever the reason, everything below them ends, in order (#515).

* **What a step leaves in the background ends with the flow.** `server &` in a command is there for the steps after it, and ends when the flow or the `frun` group is done, fails, says `exit:` or is told to end. Before, it stayed behind. To let something live on, make it a service (`fservice`) or start it with a session of its own (`setsid`).
* **Every program has five seconds to end** after Ctrl+C, SIGTERM or a `timeout:`, and is then killed. Before, a program inside a flow that ran under `frun`, or in a flow built with Rust, could be cut off at once. Under `shell:` the time is `gracefulTimeout`, in milliseconds; Rust flows follow it now, too.
* **A second Ctrl+C,** half a second later or more, kills at once. One Ctrl+C is one, also for a flow inside a flow.
* **Exit codes:** `frun`, `fnet`, `fnode` and a flow end by the signal that ended them: 130 after Ctrl+C, 143 after SIGTERM. `frun` gave 1 before.
* **A `timeout:` goes on when the program is gone,** so a program that ignores SIGTERM makes the step up to five seconds longer.
* **A closed terminal** ends a flow in the same way, unless it was started with `nohup`.
* **Paths of `copy:` and of `dependencies:` in a folder** (`file:`, `link:`, `./`, and `path:` of Rust crates) are read from the project root (#484): `assets` instead of `../assets`. The old form still works and is named in a warning; `fnode migrate` and `fnet migrate` rewrite it.
* A command in a project that is not built says so, instead of that `bun` is missing.


### Fixed in 1.71.0's known issues

All three are closed: a background process that stayed behind after the flow, a program that was cut off in a flow inside a flow, and the background process of a `pipeline:` step that rarely outlived Ctrl+C on Linux.


### Known limits

* **Windows:** programs are ended at once, also after Ctrl+C in a console, as before (#527).
* **macOS:** a program of the system (`sleep 60 &`, `ssh -N … &`) whose shell ends in the moment in which it starts it can stay behind when the flow itself runs inside a script. Typed in a terminal or run by a service, the flow ends it.
* `kill -9` of the flow itself cannot be handled.


### Features

* **process:** pipeline: and call: bin: end their programs by the one contract ([#515](https://github.com/fnetai/cli/issues/515)) ([#526](https://github.com/fnetai/cli/issues/526)) ([a5500bc](https://github.com/fnetai/cli/commit/a5500bca472078be9e19f8f050e7174f23cc9581))
* **project:** read the paths of copy: and dependencies: from the project root ([#484](https://github.com/fnetai/cli/issues/484)) ([#522](https://github.com/fnetai/cli/issues/522)) ([37aa33b](https://github.com/fnetai/cli/commit/37aa33bef4fdee56362521ffbe5de1b61a70d8e6))
* **rust:** a flow is the root of all that it starts, and ends it by the one contract ([#515](https://github.com/fnetai/cli/issues/515)) ([#528](https://github.com/fnetai/cli/issues/528)) ([9abba81](https://github.com/fnetai/cli/commit/9abba81e44b19787078dcb03cc9d3486c555ac48))


### Bug Fixes

* **cli:** frun, fnode and fnet end as the program they run ([#515](https://github.com/fnetai/cli/issues/515)) ([#523](https://github.com/fnetai/cli/issues/523)) ([2961e7a](https://github.com/fnetai/cli/commit/2961e7ad45a4720e789976b794ebc86338548512))
* **pipeline:** end a step's children by a process list read after the event ([#515](https://github.com/fnetai/cli/issues/515)) ([#521](https://github.com/fnetai/cli/issues/521)) ([cc5dd59](https://github.com/fnetai/cli/commit/cc5dd59b15dd32157a207665d8418570d73075da))


### Documentation

* **changelog:** add removed, visible-behaviour, known-issue and build notes to 1.71.0 ([#520](https://github.com/fnetai/cli/issues/520)) ([a4f63e7](https://github.com/fnetai/cli/commit/a4f63e760722eaf18c23b738ad7bc3048f60b680))
* **expert:** say what happens to a flow's programs when an Atom ends it ([#519](https://github.com/fnetai/cli/issues/519)) ([c047cef](https://github.com/fnetai/cli/commit/c047cefae558dfed742a3c941b09a6f016e988c2))

## [1.71.0](https://github.com/fnetai/cli/compare/v1.70.0...v1.71.0) (2026-12-22)


### Removed

* **The Node.js runtime** (#470). Flownet builds Bun and Rust projects.
  * A project without `runtime.type` now builds with **Bun**. Before, it built with Node.js and Rollup.
  * A project that says `runtime.type: node` is refused, and the message names the fix: `fnode migrate` or `fnet migrate`. It tries the Bun build in a copy first and keeps CommonJS output unless you say `--no-cjs`.
  * `features:` that only Rollup knew (`babel`, `terser`, `polyfill` and others) are ignored with one warning.
* **The commands `fnode` / `fnet` `npm`, `node` and `npx`** (#500). Use Bun in the same place: `fnode bun pm ls`, `fnode bun test`, `fnode bun x <package>`.


### Changed (visible behaviour)

* **A build needs only Bun** (#500). It formats with `bun fmt` instead of a downloaded prettier, and no longer falls back to npm or npx. Without `bun` on the PATH it stops and says how to install it.
* **Rust flows, `shell:`** (#498): `captureName:` now includes the commands that failed, as Bun flows do. A Rust flow that read only the successful ones must look at the exit code.
* **Rust flows, `timeout:` on `command:` and on `shell:` itself** (#512): the build warns about a number without a unit (it means milliseconds there) and about a value that has no effect, such as `0`, `"307"` or `"5sec"`. Write `"500ms"` or `"5s"`. What the program does is unchanged.
* **Keys and secrets are looked for up to the root** (#494): the nearest `.fnet/` above the project wins, then `~/.fnet/`. Before, only four folders were tried. A `.fnet/` placed directly in a shared folder such as `/tmp` is not read.
* **`--ftag` on commands that run the built program** (#488), such as `fnode cli` and `fnode bun`, is read as one tag and not passed on. To pass it to your program, write it after `--`.


### Known issues

None of these is new in 1.71.0. We are working on them in #515.

* When the command of a `shell:` or `pipeline:` step starts a background process and ends first, that process can stay behind after the flow. Seen for `shell:` on Bun and Rust and for `pipeline:` on Bun, there also with `isolate: true`.
* When a flow runs another flow, Ctrl+C can cut off the program inside the inner flow before it has finished its own cleanup: the inner flow counts one Ctrl+C as two.
* Rarely, a background process of a `pipeline:` step has outlived Ctrl+C on Linux: seen once in our own tests.


### Features

* **deploy:** atom target says who answers the asks and binds the secrets ([#486](https://github.com/fnetai/cli/issues/486)) ([#490](https://github.com/fnetai/cli/issues/490)) ([ae5c2b1](https://github.com/fnetai/cli/commit/ae5c2b1b80547d1c14a2c330a420578354bb3d7f))
* **deploy:** atom target writes triggers ([#487](https://github.com/fnetai/cli/issues/487)) ([#493](https://github.com/fnetai/cli/issues/493)) ([140c183](https://github.com/fnetai/cli/commit/140c18373b6fadfb65161f333e68d3fffd673c5e))
* **fbin:** trim compiled programs on request (--trim, features.cli.trim) ([#478](https://github.com/fnetai/cli/issues/478)) ([#489](https://github.com/fnetai/cli/issues/489)) ([902951b](https://github.com/fnetai/cli/commit/902951b0f468dc1cb20b1c03f1161c9f79f50bee))
* **rust/shell:** warn on bare-number timeout and close parity edges ([#501](https://github.com/fnetai/cli/issues/501)) ([#512](https://github.com/fnetai/cli/issues/512)) ([0d224eb](https://github.com/fnetai/cli/commit/0d224eb7fc78062786c2d6a206fe83b28ace7906))
* **rust:** support @fnet/shell-flow orchestration, templates, and npm alias ([#460](https://github.com/fnetai/cli/issues/460) Step 5a) ([#498](https://github.com/fnetai/cli/issues/498)) ([aa4e71d](https://github.com/fnetai/cli/commit/aa4e71dac26af73596a648a92483fe84764714c7))
* **secrets:** look up to the root as @fnet/config 0.3.2 does, skip shared folders ([#494](https://github.com/fnetai/cli/issues/494)) ([bec7ffb](https://github.com/fnetai/cli/commit/bec7ffb531ce1c6f50239e986a52e03fcb9cc48a))


### Bug Fixes

* **build:** finish the move from prettier and npm to Bun ([#500](https://github.com/fnetai/cli/issues/500)) ([#510](https://github.com/fnetai/cli/issues/510)) ([d747cbc](https://github.com/fnetai/cli/commit/d747cbcc169695342524a04b35d9de010c457faa))
* **build:** format the workspace in a git repository again ([#503](https://github.com/fnetai/cli/issues/503)) ([66efbda](https://github.com/fnetai/cli/commit/66efbda6569665a953e9395ea09885be9448e008))
* **cli:** read a pass-through --ftag as one tag and do not forward it ([#482](https://github.com/fnetai/cli/issues/482)) ([#488](https://github.com/fnetai/cli/issues/488)) ([f2d2c2b](https://github.com/fnetai/cli/commit/f2d2c2b8e47d7ef91d99139c0e5f2319d6327f03))


### Documentation

* **changelog:** add visible-behaviour and build notes to 1.70.0 ([#475](https://github.com/fnetai/cli/issues/475)) ([e991c9a](https://github.com/fnetai/cli/commit/e991c9aa5b53adcbc1b19eb12c3c55708504815d))
* **expert:** answer first, and say where the Rust Cores live ([#481](https://github.com/fnetai/cli/issues/481)) ([4a04933](https://github.com/fnetai/cli/commit/4a0493322fe4255c370c32d1e182e2c57a40535f))
* **expert:** answer why a compiled binary is 140 MB and how to trim it ([#492](https://github.com/fnetai/cli/issues/492)) ([ce959aa](https://github.com/fnetai/cli/commit/ce959aa59d982e47642d705efd84a2446974dca2))
* **expert:** build a Bun Core and a Rust Core from one project ([#485](https://github.com/fnetai/cli/issues/485)) ([e37d846](https://github.com/fnetai/cli/commit/e37d846f1e976586c4fa1b3de895875fc9b3aea2))
* **expert:** title the own command line and page document in the reader's words ([#506](https://github.com/fnetai/cli/issues/506)) ([4283fb4](https://github.com/fnetai/cli/commit/4283fb400bb523ead3e028ab232a90ff9ae152a4))
* **expert:** write down the plan to move frun, fbin and fservice to Rust ([#480](https://github.com/fnetai/cli/issues/480)) ([f767fcb](https://github.com/fnetai/cli/commit/f767fcbd3c42f69019b1be5f454c7803b4f968a2))
* **secrets:** the Rust reference and host/05 notes say the climb-to-root rule ([#495](https://github.com/fnetai/cli/issues/495)) ([3168adc](https://github.com/fnetai/cli/commit/3168adc31d6a674d7052a8b6e02beea9f8ff9e02))
* the golden rule, develop Flownet together with the Flownet expert ([#516](https://github.com/fnetai/cli/issues/516)) ([8489fac](https://github.com/fnetai/cli/commit/8489faca4d768fe017814449d42d65bc59bfbca4))


### Code Refactoring

* **build:** build on Bun alone; format with bun fmt; drop the npm, node and npx commands ([#500](https://github.com/fnetai/cli/issues/500)) ([1d4ccdb](https://github.com/fnetai/cli/commit/1d4ccdbddf647965d12b10ae3eea691348045a4e))
* **runtime:** remove Node.js runtime; support Bun and Rust only ([#470](https://github.com/fnetai/cli/issues/470)) ([#474](https://github.com/fnetai/cli/issues/474)) ([6313ea1](https://github.com/fnetai/cli/commit/6313ea152874a6b27839ce7b6c2e8c713498eb47))
* **workspace:** one place knows where the workspace is and how deep it lies ([#484](https://github.com/fnetai/cli/issues/484) step 1) ([#517](https://github.com/fnetai/cli/issues/517)) ([4723e00](https://github.com/fnetai/cli/commit/4723e0030e834ee6ccc6ab6f2339933ec75bf28c))


### Build

* The five release binaries are about half their size: 376 MB instead of 716 MB together on Apple Silicon, and 162 MB instead of 347 MB to download (#497). A check stops a release whose binaries grow without a reason (#509).


## [1.70.0](https://github.com/fnetai/cli/compare/v1.69.0...v1.70.0) (2026-12-20)


### Changed (visible behaviour)

* **Pipeline output order:** `--cli-mode pipeline` now emits results in **input order** by default on both Bun and Rust. Before, Bun emitted them in completion order. `--pipeline-order completion` restores the old Bun order. In-flight work is bounded to 256 lines; change it with `--pipeline-concurrency N` (1–65536).
* **`--` ends option parsing in Rust programs**, as it already did in Bun. Flags after `--` are passed to the program rather than read as `--pipeline-*`, `--cli-mode`, `--stdout-format`, `--json`, `--help`, `--version` or Core options. The `fnode`/`fnet` wrapper commands (`cli`, `cli:dev`, `serve`, `watch`, `app`, `compile`) drop one leading `--`, so `fnet cli -- --stdout-format json` reaches the program as written.
* **JSON pipeline `lines` mode** skips only empty lines and lines made of ASCII spaces or tabs, on both runtimes. A lone `\r` is kept. In Rust programs, a line that is only `\r`, U+2028, VT, FF or NBSP, or that starts with NBSP, is now an error instead of being trimmed.
* **Bare `--pipeline-mode`, `--pipeline-format`, `--pipeline-order` and `--pipeline-concurrency`** (given without a value) exit 1 on Bun, as they already did on Rust. When a flag is given more than once, the last one wins on both runtimes, whether it is spelled with hyphens or underscores.
* **Rust programs:**
  * Uncaught Core and flow errors no longer start with `Error:`, matching Bun.
  * `print_steps: true` writes its step markers to stdout in the default and server CLI modes, matching Bun. The `call`, `pipeline` and MCP stdio modes still write them to stderr.
  * The marker format is now deterministic (`/main/<step>`). Add `print_steps: { timestamp: true }` to get ISO-8601 UTC timestamps with milliseconds.
* **Rust flows fail at build** when they use a trigger, `page:` or `cli.a2a`, which Rust does not support yet (#461). Before, these were silently dropped.


### Features

* **cli:** emit pipeline output in input order by default (`--pipeline-order completion` restores the previous Bun completion order) and bound concurrency to 256 (`--pipeline-concurrency N`, 1..=65536) across Bun and Rust ([1692c87](https://github.com/fnetai/cli/commit/1692c874f4a395d62907b96b10705731747c9717))
* **conformance:** add runtime-agnostic conformance runner, CI leg, and Phase 1a corpus ([#451](https://github.com/fnetai/cli/issues/451)) ([#453](https://github.com/fnetai/cli/issues/453)) ([146292c](https://github.com/fnetai/cli/commit/146292c1545974b62a8dedc36e270873452a0369))
* **conformance:** Phase 1b corpus (streams, call-1, http, secrets), HTTP mode, and twin-test pruning ([#451](https://github.com/fnetai/cli/issues/451)) ([#454](https://github.com/fnetai/cli/issues/454)) ([91cd687](https://github.com/fnetai/cli/commit/91cd687ccbca4d7a60234b0997453e19bc4d397b))
* **flows:** deterministic `print_steps: true` format (`/main/<step>`) and opt-in ISO-8601 UTC ms `print_steps: { timestamp: true }` across Bun and Rust ([#452](https://github.com/fnetai/cli/issues/452)) ([6c881f9](https://github.com/fnetai/cli/commit/6c881f9d162f115c25929a5d7783aac02c21b1fe))
* **preflight:** add 3-OS local preflight harness and test-hygiene guard ([#472](https://github.com/fnetai/cli/issues/472)) ([4564e0e](https://github.com/fnetai/cli/commit/4564e0ef7da4bd3c284f6e7572f72186141a671a))
* **rust:** enable `tokio` `time` feature on standalone async Rust nodes (`Cargo.toml`) so `tokio::time::sleep` and `tokio::time::timeout` work out of the box without extra dependencies ([846ed28](https://github.com/fnetai/cli/commit/846ed281e95c6730dd873fa43833b83177c77db1))
* **rust:** implement flow-level MCP resource:, list:, complete:, changes:, and subscriptions ([#460](https://github.com/fnetai/cli/issues/460) Step 2) ([#464](https://github.com/fnetai/cli/issues/464)) ([5d1f275](https://github.com/fnetai/cli/commit/5d1f2758639aaafb3bba6dc90bdb23cbb73394da))
* **rust:** implement http: flow step with reqwest gating and conformance parity ([#460](https://github.com/fnetai/cli/issues/460) Step 1) ([#462](https://github.com/fnetai/cli/issues/462)) ([3fd8de4](https://github.com/fnetai/cli/commit/3fd8de41895004c2fd2672054888d121d5d3bf59))
* **rust:** support flow wait: and signal: steps and modifiers ([#460](https://github.com/fnetai/cli/issues/460) Step 4) ([#467](https://github.com/fnetai/cli/issues/467)) ([5e4a40a](https://github.com/fnetai/cli/commit/5e4a40af8f931aa2cb38e9865a5a10a31d6d1793))
* **rust:** support flow-level MCP prompt-template: ([#460](https://github.com/fnetai/cli/issues/460) Step 3) ([#466](https://github.com/fnetai/cli/issues/466)) ([b40d520](https://github.com/fnetai/cli/commit/b40d520e935d33f8899b4e113ff0736b9bda6706))
* **rust:** write `print_steps: true` step markers to stdout in default/server CLI modes to match Bun (protocol modes `call`, `pipeline`, and MCP stdio remain diverted to stderr) ([ce2a2cf](https://github.com/fnetai/cli/commit/ce2a2cff01e814df1c3ebc3309922a786332cd4b))


### Bug Fixes

* **cli:** drop a single leading `--` separator in `fnode`/`fnet` wrapper commands (`cli`, `cli:dev`, `serve`, `watch`, `app`, `compile`) so flags like `fnet cli -- --stdout-format json` reach the program cleanly on both Bun and Rust ([15992a6](https://github.com/fnetai/cli/commit/15992a655b25c146ab3bb231058672fb706ef82e))
* **cli:** reject bare `--pipeline-mode`, `--pipeline-format`, `--pipeline-order`, and `--pipeline-concurrency` flags with exit 1 on Bun (matching Rust) and make the last occurrence win across mixed hyphen/underscore spellings on both runtimes ([1692c87](https://github.com/fnetai/cli/commit/1692c874f4a395d62907b96b10705731747c9717))
* **cli:** skip only empty or ASCII space/tab blank lines in JSON pipeline `lines` mode and keep lone `\r` intact across Bun and Rust (on Rust, `\r`-only, U+2028, VT, FF, NBSP-only, and NBSP-prefixed JSON lines now error instead of being trimmed) ([1692c87](https://github.com/fnetai/cli/commit/1692c874f4a395d62907b96b10705731747c9717))
* **rust:** complete http: error-fact parity (TLS self-signed, ERR_INVALID_URL, TypeError name, empty reason phrase) ([#465](https://github.com/fnetai/cli/issues/465)) ([926ec43](https://github.com/fnetai/cli/commit/926ec43403f0e850e0df1fe1acaa71574dab38cb))
* **rust:** drop Error: prefix on default CLI uncaught Core/flow errors to match Bun ([#455](https://github.com/fnetai/cli/issues/455)) ([#458](https://github.com/fnetai/cli/issues/458)) ([b0ee89f](https://github.com/fnetai/cli/commit/b0ee89f9febcc349e0fb7cb7b8bde45473684581))
* **rust:** fail fast on unsupported flow triggers, page:, and cli.a2a ([#460](https://github.com/fnetai/cli/issues/460)) ([#461](https://github.com/fnetai/cli/issues/461)) ([8eb2cd3](https://github.com/fnetai/cli/commit/8eb2cd3b46659a1bbb49779bd733289e60466b36))
* **rust:** report panicking sync and async Rust Cores (including `Drop`-panicking errors) as per-line errors (`Error processing line: ...`) without stopping the pipeline ([1692c87](https://github.com/fnetai/cli/commit/1692c874f4a395d62907b96b10705731747c9717))
* **rust:** stop CLI option parsing at `--` in Rust binaries (matching Bun; flags after `--` are no longer parsed as `--pipeline-*`, `--cli-mode`, `--stdout-format`, `--json`, `--help`, `--version`, or Core options) ([15992a6](https://github.com/fnetai/cli/commit/15992a655b25c146ab3bb231058672fb706ef82e))


### Performance Improvements

* **rust:** poll only woken futures in async pipeline via std::task::Wake ([#444](https://github.com/fnetai/cli/issues/444)) ([#447](https://github.com/fnetai/cli/issues/447)) ([4e5d48d](https://github.com/fnetai/cli/commit/4e5d48de50fe06973fe38e0af3bf4f1c609364a8))


### Documentation

* **changelog:** add Removed, visible-behaviour and Bun 1.5.0 notes to 1.69.0 ([#441](https://github.com/fnetai/cli/issues/441)) ([e391835](https://github.com/fnetai/cli/commit/e391835243b4ecda7e8c76f55d02967023b0eddd))
* **expert:** cover Bun 1.5.x release in bun.md ([#471](https://github.com/fnetai/cli/issues/471)) ([1e8143f](https://github.com/fnetai/cli/commit/1e8143f8f25511983a38152b2eea2a3dff81104f))
* **flows:** document fire-and-forget parallel: sibling contract ([#347](https://github.com/fnetai/cli/issues/347)) ([#440](https://github.com/fnetai/cli/issues/440)) ([8cda5c3](https://github.com/fnetai/cli/commit/8cda5c30a6a9737355bca03908e352fe051e2a23))


### Build

* Contributors: `bun run preflight` runs the full suite locally before a push, on macOS, on Linux (Docker image `scripts/preflight/Dockerfile`) and on a Windows 11 ARM VM (#472).


## [1.69.0](https://github.com/fnetai/cli/compare/v1.68.1...v1.69.0) (2026-12-20)


### Features

* **rust:** add shared JS-parity JSON number serializer across all Rust output modes ([#276](https://github.com/fnetai/cli/issues/276), [#358](https://github.com/fnetai/cli/issues/358)) ([#428](https://github.com/fnetai/cli/issues/428)) ([b5f0be3](https://github.com/fnetai/cli/commit/b5f0be3fb213b9555c25ad9e3c4cb5bbf870d947))
* **rust:** enable serde_json preserve_order on Rust nodes to match Bun key insertion order ([#430](https://github.com/fnetai/cli/issues/430)) ([#433](https://github.com/fnetai/cli/issues/433)) ([ef276dd](https://github.com/fnetai/cli/commit/ef276dd3373f4d68b90f053f84fb26420d0ed4b0))


### Bug Fixes

* **bun:** emit null instead of undefined/empty body for no-return Core in server & pipeline modes ([#434](https://github.com/fnetai/cli/issues/434)) ([15429e0](https://github.com/fnetai/cli/commit/15429e068665beea166d3a9aa8519a4fbc9cdb02))
* **bun:** guard HTTP, webhook, WebSocket, MCP, and A2A against deeply nested JSON ([#278](https://github.com/fnetai/cli/issues/278)) ([#424](https://github.com/fnetai/cli/issues/424)) ([4cc4fff](https://github.com/fnetai/cli/commit/4cc4fffeb464d8d1c4d26bf116e68d561ef7c1cb))
* **bun:** require @fnet/args@^0.1.36 so validation errors write to stderr ([#265](https://github.com/fnetai/cli/issues/265)) ([#427](https://github.com/fnetai/cli/issues/427)) ([918df51](https://github.com/fnetai/cli/commit/918df51033abaad0a8c18a27b5066671c5166b77))
* **bun:** require @fnet/args@^0.1.38 for JSON object flag deep-merge and array flag parity ([#272](https://github.com/fnetai/cli/issues/272)) ([#429](https://github.com/fnetai/cli/issues/429)) ([d1a27f0](https://github.com/fnetai/cli/commit/d1a27f0ec01ca509736d7a7829661441e63292b4))
* **bun:** strip CLI-reserved --stdout-format and --cli-mode flags before validation ([#321](https://github.com/fnetai/cli/issues/321)) ([#425](https://github.com/fnetai/cli/issues/425)) ([380c17f](https://github.com/fnetai/cli/commit/380c17ff1fb12e5c05629d3fc3e4334e37215af9))
* **cli:** align print: stream rule across Bun and Rust and divert pipeline stdout ([#435](https://github.com/fnetai/cli/issues/435)) ([057537d](https://github.com/fnetai/cli/commit/057537dfaac0e0376430fc71f4c1cf970de9c944))
* **cli:** return HTTP 400 for invalid JSON on HTTP and MCP /input across Bun and Rust ([#426](https://github.com/fnetai/cli/issues/426)) ([#436](https://github.com/fnetai/cli/issues/436)) ([556a6e9](https://github.com/fnetai/cli/commit/556a6e9250c212f1d416f37782fbd1d506d71efe))
* **rust:** divert MCP stdio stdout to stderr on Windows reusing call/1 SetStdHandle helper ([#432](https://github.com/fnetai/cli/issues/432)) ([4e7e28b](https://github.com/fnetai/cli/commit/4e7e28b56e5b1dff26c8b4faba868004dd022200))
* **rust:** format default-mode --stdout-format json as 2-space pretty JSON matching Bun ([#322](https://github.com/fnetai/cli/issues/322)) ([#431](https://github.com/fnetai/cli/issues/431)) ([eb81f40](https://github.com/fnetai/cli/commit/eb81f40bd8391fd3d2e7d2422eb9db6e6204479c))


### Code Refactoring

* **cli:** remove all VS Code templates, flags, and editor launch behavior ([#420](https://github.com/fnetai/cli/issues/420)) ([6ab0928](https://github.com/fnetai/cli/commit/6ab0928b05c1b7f1979ef8ae953b1ef5624ee43e))

### Removed

* **cli:** All VS Code–specific behaviour is gone, with no compatibility layer: the `.vscode` project templates, `--vscode-files`, `--vscode` (open the editor after `create`), the VS Code / Insiders detection in `express`, and `express open`. Generated `.gitignore` files still ignore `.vscode`. ([#420](https://github.com/fnetai/cli/issues/420))

### Changed (visible behaviour)

* **rust:** `--stdout-format json` in default mode prints 2-space indented JSON, the same as Bun; a `null` result prints `null`. Before, Rust nodes printed compact single-line JSON and nothing for `null`. ([#431](https://github.com/fnetai/cli/issues/431))
* **rust:** JSON numbers are written as JavaScript writes them (`1` not `1.0`, `0` not `-0.0`, `1e+21`, `0.000001234`), and input floats parse exactly (`float_roundtrip`). Integers beyond 2^53 stay exact on purpose. Rust children reached through `call: bin:` / `pipeline:` now receive `1` rather than `1.0`. ([#428](https://github.com/fnetai/cli/issues/428))
* **rust:** Rust nodes keep object keys in insertion order (`preserve_order`), as Bun does. ([#433](https://github.com/fnetai/cli/issues/433))
* **cli:** `print:` goes to stdout in default and server modes and to stderr in protocol modes (`call`, `pipeline`, MCP stdio) on both runtimes. In pipeline mode stdout now carries only results: `print:`, Core logs (`console.log`, `println!`), `print_steps` lines and child-process stdout go to stderr. ([#435](https://github.com/fnetai/cli/issues/435))
* **cli:** Invalid JSON, an empty body and JSON nested deeper than 128 levels answer HTTP 400 (was 500) on HTTP, webhook and MCP `/input`, on both runtimes. Core errors stay 500. ([#436](https://github.com/fnetai/cli/issues/436))
* **bun:** Validation errors are written to stderr, not stdout (`@fnet/args` 0.1.36); exit code unchanged. ([#427](https://github.com/fnetai/cli/issues/427))

### Build

* **ci:** Bun 1.5.0 in every workflow and in the release binaries. ([#421](https://github.com/fnetai/cli/issues/421))

## [1.68.1](https://github.com/fnetai/cli/compare/v1.68.0...v1.68.1) (2026-12-19)


### Bug Fixes

* **builder,templates:** normalize Bun http.path/mcp.path leading slashes and move remaining CLI decisions into cliView ([#402](https://github.com/fnetai/cli/issues/402)) ([#407](https://github.com/fnetai/cli/issues/407)) ([e7d3f38](https://github.com/fnetai/cli/commit/e7d3f38093ce3a57108d1fa2eb09b47a6085839b))
* **builder:** validate cli.serves shape and env var names across Bun, Rust, and Docker deploy ([#409](https://github.com/fnetai/cli/issues/409)) ([#414](https://github.com/fnetai/cli/issues/414)) ([088ec38](https://github.com/fnetai/cli/commit/088ec38a4da3a1d7d2c5c979242d9146193426f6))
* **bun:** drain detached parallel siblings before exiting in --cli-mode call ([#354](https://github.com/fnetai/cli/issues/354)) ([#410](https://github.com/fnetai/cli/issues/410)) ([6a4f64f](https://github.com/fnetai/cli/commit/6a4f64fba11eb4ece06289bffefef2eac52eb09a))
* **call-bin:** redact crashError prefix only without re-redacting stderr tail in Bun and Rust ([#411](https://github.com/fnetai/cli/issues/411)) ([#416](https://github.com/fnetai/cli/issues/416)) ([ad747b6](https://github.com/fnetai/cli/commit/ad747b6c36a91a251e481cf24fd8ca4ccde14d9f))
* **cli:** enforce yargs strictCommands on fnode, fnet, and fbin ([#371](https://github.com/fnetai/cli/issues/371)) ([#406](https://github.com/fnetai/cli/issues/406)) ([d266e6c](https://github.com/fnetai/cli/commit/d266e6c262f290b3fe5f6f20c9ea6e62b72dcaa5))
* **flow:** lower plain-list shell: steps to commands: in Bun flows ([#351](https://github.com/fnetai/cli/issues/351)) ([#412](https://github.com/fnetai/cli/issues/412)) ([3273a33](https://github.com/fnetai/cli/commit/3273a335accf3b7a75421d0f01841b4bcd3b83fc))
* **flow:** lower YAML !!timestamp under e:: to UTC ISO string ([#348](https://github.com/fnetai/cli/issues/348)) ([#413](https://github.com/fnetai/cli/issues/413)) ([b1a8b46](https://github.com/fnetai/cli/commit/b1a8b46b24e36758a0018a330af9bfc217d31e63))
* **fnode:** omit raw stack traces before build/deploy errors unless debug or --verbose is set ([#370](https://github.com/fnetai/cli/issues/370)) ([#405](https://github.com/fnetai/cli/issues/405)) ([d10e916](https://github.com/fnetai/cli/commit/d10e9166daa4e0fc8b93a9b910b1600910182ddd))
* **rust:** align Rust dot-prop path parser, array creation, get_value_path, and unset nested params with dot-prop v10 ([#391](https://github.com/fnetai/cli/issues/391)) ([#399](https://github.com/fnetai/cli/issues/399)) ([090004a](https://github.com/fnetai/cli/commit/090004ae4e7123f11acf41850bb92bdcadd0d7e3))
* **security:** redact declared env secrets from pipeline and call:bin error messages and stderr in Bun and Rust ([#352](https://github.com/fnetai/cli/issues/352)) ([#408](https://github.com/fnetai/cli/issues/408)) ([56fb863](https://github.com/fnetai/cli/commit/56fb863373c8766685036cc27ee7af4b9d86ab82))


### Documentation

* **changelog:** note the Python runtime removal under 1.68.0 ([#396](https://github.com/fnetai/cli/issues/396)) ([767cf54](https://github.com/fnetai/cli/commit/767cf54451be34c839d2a0d9d82bfc16ea5c0a2a))


### Code Refactoring

* **builder,templates:** move MCP/HTTP path defaults and play constants to builder views ([#386](https://github.com/fnetai/cli/issues/386)) ([#395](https://github.com/fnetai/cli/issues/395)) ([fcf6fc5](https://github.com/fnetai/cli/commit/fcf6fc5f5d92d7aa7a92eeddc5e865779254b8ef))
* **builder,templates:** render Bun CLI through createPartialEnv and unify a2a execute partials ([#397](https://github.com/fnetai/cli/issues/397)) ([#403](https://github.com/fnetai/cli/issues/403)) ([516d696](https://github.com/fnetai/cli/commit/516d696775337da0b8905d0763972d384250b562))
* **templates,builder:** split modes/a2a/index.njk, add backEnabled flag, dedup constructor-init, unify BunFlowBuilder env ([#389](https://github.com/fnetai/cli/issues/389)) ([#394](https://github.com/fnetai/cli/issues/394)) ([b1f4950](https://github.com/fnetai/cli/commit/b1f49504088857ed628f1ef060658b205fd2650f))

## [1.68.0](https://github.com/fnetai/cli/compare/v1.67.0...v1.68.0) (2026-12-19)


### Removed

* **runtime:** the Python runtime has been removed: `runtime.type: python`, the PyPI deploy target, the `fnode python|python3|pip|pip3|bin` conda subcommands and the Windows Python launcher path in `call: bin:` ([#368](https://github.com/fnetai/cli/issues/368), [#372](https://github.com/fnetai/cli/issues/372)). A project that sets `runtime.type: python` now fails with `Unsupported runtime type: python. Supported: bun, rust, node (deprecated)`. Python programs can still use Flownet through the CLI binary, MCP, `call/1` or HTTP/WS, and a flow can run Python through `pipeline:`/`shell:`, for example `uv run --script`.

### Bug Fixes

* **rust,builder:** align Rust dot-prop path escaping with Bun, warn and document plain backslashes ([#383](https://github.com/fnetai/cli/issues/383)) ([#390](https://github.com/fnetai/cli/issues/390)) ([52697bf](https://github.com/fnetai/cli/commit/52697bf6359de004abd3f1e52cca01d2a75cd9e5))
* **rust:** escape step key via toRustStringLiteral in call/atom format! ([#374](https://github.com/fnetai/cli/issues/374)) ([#376](https://github.com/fnetai/cli/issues/376)) ([c34eae3](https://github.com/fnetai/cli/commit/c34eae396f60faa2f371a0324f34f1e196c8cc1a))
* **templates:** escape JS comments and string/template literals across Bun/Node templates ([#377](https://github.com/fnetai/cli/issues/377)) ([#379](https://github.com/fnetai/cli/issues/379)) ([fdf6e35](https://github.com/fnetai/cli/commit/fdf6e35f600785ce53a08f0a88c1c0f4b046fc2f))
* **templates:** escape remaining raw interpolations (index.html, call:, cli.port, package.json, rollup) ([#380](https://github.com/fnetai/cli/issues/380)) ([#382](https://github.com/fnetai/cli/issues/382)) ([4916c99](https://github.com/fnetai/cli/commit/4916c99db9696900ae8c8fef9e147b2335e6407f))


### Documentation

* **templates:** codify template rules in .justai and PR checklist ([#356](https://github.com/fnetai/cli/issues/356)) ([#378](https://github.com/fnetai/cli/issues/378)) ([35ff1a7](https://github.com/fnetai/cli/commit/35ff1a7adf6df0fdaf231fef805380507e7b4f73))


### Code Refactoring

* **call-bin:** remove Windows Python launcher branch and rust/python refusal text ([#372](https://github.com/fnetai/cli/issues/372)) ([ac5da7a](https://github.com/fnetai/cli/commit/ac5da7ab5195f58beef181e3ff770cb9c3f62fe0))
* **runtime:** remove Python runtime ([#368](https://github.com/fnetai/cli/issues/368)) ([8dd47da](https://github.com/fnetai/cli/commit/8dd47dae4b8797466f340d44e5d8959ff205b889))
* **templates:** call-bin.js.njk nits and split template/common/ask.js.njk into partials ([#375](https://github.com/fnetai/cli/issues/375) Step 2) ([#384](https://github.com/fnetai/cli/issues/384)) ([10be425](https://github.com/fnetai/cli/commit/10be4255983be837d4de6e612d3e512a698b12f3))
* **templates:** extract Rust cli.rs MCP mode partials ([#356](https://github.com/fnetai/cli/issues/356) Step 3a) ([#364](https://github.com/fnetai/cli/issues/364)) ([5217a23](https://github.com/fnetai/cli/commit/5217a2389722849b2f7952084c2e28bf4891fdd1))
* **templates:** finish Rust cli.rs split and deduplicate server helpers ([#356](https://github.com/fnetai/cli/issues/356) Step 3b) ([#365](https://github.com/fnetai/cli/issues/365)) ([2968938](https://github.com/fnetai/cli/commit/2968938b6df1167803f75a964417bec68974f72b))
* **templates:** proof tooling, PartialLoader & path-compiled rendering ([#356](https://github.com/fnetai/cli/issues/356) Steps 0+1) ([#359](https://github.com/fnetai/cli/issues/359)) ([f590e96](https://github.com/fnetai/cli/commit/f590e96a592b8235557ecc5549617a560dafcb1a))
* **templates:** rename Rust yaml-scalar to yaml-model and add template include/gitignore guard test ([#356](https://github.com/fnetai/cli/issues/356)) ([#367](https://github.com/fnetai/cli/issues/367)) ([83d20c5](https://github.com/fnetai/cli/commit/83d20c5bd6aa84f71104bca54d4759d04f303e52))
* **templates:** render Rust flow IR via flow-views.js and Nunjucks block templates ([#356](https://github.com/fnetai/cli/issues/356)) ([#373](https://github.com/fnetai/cli/issues/373)) ([2ec509f](https://github.com/fnetai/cli/commit/2ec509f5c0585cb760524669faf55c8d8cf438cc))
* **templates:** Rust & Python builder flags and rust context alias ([#356](https://github.com/fnetai/cli/issues/356) Step 2) ([#363](https://github.com/fnetai/cli/issues/363)) ([861062f](https://github.com/fnetai/cli/commit/861062fc557c4714b3ad8a9eccd0c287dc73f300))
* **templates:** split Rust flow_engine.rs.njk and call_bin.rs.njk into partials ([#356](https://github.com/fnetai/cli/issues/356)) ([#369](https://github.com/fnetai/cli/issues/369)) ([7f4da76](https://github.com/fnetai/cli/commit/7f4da769509d9b5dd6981d040d9ee715af4768ce))
* **templates:** split Rust lib.rs into focused partials ([#356](https://github.com/fnetai/cli/issues/356) Step 4) ([#366](https://github.com/fnetai/cli/issues/366)) ([1646180](https://github.com/fnetai/cli/commit/1646180e5be9685764c106b6d5088ea421640baf))
* **templates:** split template/{fnet,fnode}/bun/build.js.njk into 7 mirrored partials ([#375](https://github.com/fnetai/cli/issues/375) Step 5) ([#388](https://github.com/fnetai/cli/issues/388)) ([96c1419](https://github.com/fnetai/cli/commit/96c14193ecdc2ec588e4f8bb5692db59acf6341c))
* **templates:** split template/common/call-bin.js.njk into partials mirroring Rust call_bin/ ([#375](https://github.com/fnetai/cli/issues/375) Step 1) ([#381](https://github.com/fnetai/cli/issues/381)) ([4ad28ac](https://github.com/fnetai/cli/commit/4ad28acbc758af4bba6ba0f28dd70c50084160b3))
* **templates:** split template/fnet/bun/play/index.js.njk into core and entries partials ([#375](https://github.com/fnetai/cli/issues/375) Step 3) ([#385](https://github.com/fnetai/cli/issues/385)) ([ca4e169](https://github.com/fnetai/cli/commit/ca4e169371f9cbb7886dcb95cee7732ebee9ca4e))
* **templates:** split template/fnet/bun/src/default/workflow.js.njk into 6 domain partials ([#375](https://github.com/fnetai/cli/issues/375) Step 4) ([#387](https://github.com/fnetai/cli/issues/387)) ([a09dddc](https://github.com/fnetai/cli/commit/a09dddcdc63c690a9703752c0a4161f293211f2b))


### Miscellaneous Chores

* release 1.68.0 ([#392](https://github.com/fnetai/cli/issues/392)) ([574b6c2](https://github.com/fnetai/cli/commit/574b6c215f2e922029f3ae7bc7191cc74c3a2836))

## [1.67.0](https://github.com/fnetai/cli/compare/v1.66.0...v1.67.0) (2026-12-18)


### Features

* **bpmn:** emit additive flownet:step and flownet:flow YAML payloads ([#337](https://github.com/fnetai/cli/issues/337)) ([#341](https://github.com/fnetai/cli/issues/341)) ([8f85ca1](https://github.com/fnetai/cli/commit/8f85ca1a0df89a2724b4e754d8e381a433d1336d))
* **call/1:** implement call/1 protocol across Bun, Rust, and Python + fbin records & Python launcher (Phase 7.1, [#317](https://github.com/fnetai/cli/issues/317)) ([#327](https://github.com/fnetai/cli/issues/327)) ([8f00b69](https://github.com/fnetai/cli/commit/8f00b697a4c094883b3f64d121c37dc0c6c905ff))
* **flow:** runtime-independent ExprIR, FlowProgramIR, --emit-ir & JS backend hook separation ([#253](https://github.com/fnetai/cli/issues/253) Phase 8a.2) ([#345](https://github.com/fnetai/cli/issues/345)) ([7896aad](https://github.com/fnetai/cli/commit/7896aad1b853ccbb3ca5e23a8bcc766e93f257f9))
* **fnet:** call: bin:&lt;name&gt; caller in Bun flow builder (Phase 7.2, [#317](https://github.com/fnetai/cli/issues/317)) ([#329](https://github.com/fnetai/cli/issues/329)) ([4fd4dbf](https://github.com/fnetai/cli/commit/4fd4dbff37ff3712093535eab96aa4dc6b369151))
* **python:** add --cli-mode http and webhook with h11==0.16.0 hardening (Phase 6.2, [#253](https://github.com/fnetai/cli/issues/253)) ([#303](https://github.com/fnetai/cli/issues/303)) ([13e2207](https://github.com/fnetai/cli/commit/13e2207b17ad774d79e4784264e587b12024c162))
* **python:** add --cli-mode mcp --mcp-transport http Streamable HTTP server (Phase 6.4b, [#253](https://github.com/fnetai/cli/issues/253)) ([#312](https://github.com/fnetai/cli/issues/312)) ([8936992](https://github.com/fnetai/cli/commit/8936992f27bc75f9f0f3d0942fbf8669a3650402))
* **python:** add --cli-mode mcp stdio server (Phase 6.4a, [#253](https://github.com/fnetai/cli/issues/253)) ([#309](https://github.com/fnetai/cli/issues/309)) ([d29184f](https://github.com/fnetai/cli/commit/d29184fc14ea898fb51083ada388a64444b03896))
* **python:** add --cli-mode websocket with websockets==15.0.1 and [#283](https://github.com/fnetai/cli/issues/283) hardening (Phase 6.3, [#253](https://github.com/fnetai/cli/issues/253)) ([#307](https://github.com/fnetai/cli/issues/307)) ([5f192c5](https://github.com/fnetai/cli/commit/5f192c59487cb015bfc4eae286b691c34164422b))
* **python:** add secrets:, output: schema, and PEP 561 types (Phase 6.5, [#253](https://github.com/fnetai/cli/issues/253)) ([#313](https://github.com/fnetai/cli/issues/313)) ([b218b92](https://github.com/fnetai/cli/commit/b218b927784230464945a562aa45f28f4687256f))
* **reference:** add cross-runtime call: bin: showcase (Bun + Rust + Python) ([#332](https://github.com/fnetai/cli/issues/332)) ([f4b246d](https://github.com/fnetai/cli/commit/f4b246d2a304186add65217858399f05fb5709f1))
* **rust:** call: src:/crate:, call: bin: ([#317](https://github.com/fnetai/cli/issues/317)), pipeline: ([#335](https://github.com/fnetai/cli/issues/335)/[#339](https://github.com/fnetai/cli/issues/339)) & native shell: ([#253](https://github.com/fnetai/cli/issues/253) Phase 8b.2) ([#350](https://github.com/fnetai/cli/issues/350)) ([520c9b0](https://github.com/fnetai/cli/commit/520c9b081d586caad99b39f483b14cc5952244d1))
* **rust:** full Rust flow CLI, server modes, MCP resources & fnet create ([#253](https://github.com/fnetai/cli/issues/253) Phase 8c) ([#353](https://github.com/fnetai/cli/issues/353)) ([4b4a003](https://github.com/fnetai/cli/commit/4b4a003d800488448fff951775e8f4ec374096e3))
* **rust:** pretty JSON flow stdout, raw-byte reference twin suite, matrix & docs ([#253](https://github.com/fnetai/cli/issues/253) Phase 8d) ([#355](https://github.com/fnetai/cli/issues/355)) ([4490399](https://github.com/fnetai/cli/commit/4490399dcfb8e638150619626677598099feef3e))
* **rust:** Rust flow compiler backend, literal-safe ExprIR lowering & flow engine ([#253](https://github.com/fnetai/cli/issues/253) Phase 8b.1) ([#349](https://github.com/fnetai/cli/issues/349)) ([0bf89c2](https://github.com/fnetai/cli/commit/0bf89c27d5edae1c19de495cc35d70586dd20b81))


### Bug Fixes

* **bpmn:** attach boundary events to host perimeter with orthogonal waypoints ([#337](https://github.com/fnetai/cli/issues/337)) ([#340](https://github.com/fnetai/cli/issues/340)) ([1f5493a](https://github.com/fnetai/cli/commit/1f5493a07fc0bc5b437359edd2fbb0678115310a))
* **bpmn:** position boundary labels beside circle and route host normal edges orthogonally ([#337](https://github.com/fnetai/cli/issues/337)) ([#343](https://github.com/fnetai/cli/issues/343)) ([efb1ff0](https://github.com/fnetai/cli/commit/efb1ff0c1db939dd2c03f30ec3598dbdeb4f7cfb))
* **bpmn:** preserve single-step try:/except: tasks and attributes inside BPMN SubProcesses ([#331](https://github.com/fnetai/cli/issues/331)) ([#336](https://github.com/fnetai/cli/issues/336)) ([5b1b436](https://github.com/fnetai/cli/commit/5b1b4367ab3c6b2f3c2d6e07e83e03537235c80b))
* **bun:** collect stdin bytes before UTF-8 decoding in pipeline full mode ([#318](https://github.com/fnetai/cli/issues/318)) ([#334](https://github.com/fnetai/cli/issues/334)) ([9d26b32](https://github.com/fnetai/cli/commit/9d26b3256a9fab8016d38d725466445012c8f51e))
* **call-mode:** fix Node fallback stdout, cli.folder resolution, closed-fd1 docs, and InputError parity ([#330](https://github.com/fnetai/cli/issues/330)) ([#333](https://github.com/fnetai/cli/issues/333)) ([04be1af](https://github.com/fnetai/cli/commit/04be1af5a80609a8b1530443fbac94ad5d533eb9))
* **fnet:** harden pipeline descendant tree cleanup ([#338](https://github.com/fnetai/cli/issues/338)) ([#339](https://github.com/fnetai/cli/issues/339)) ([86021b0](https://github.com/fnetai/cli/commit/86021b0383323934ad1bcbcad099ddcd6bbbb82b))
* **fnet:** harden pipeline: flow block (UTF-8, EPIPE, timeout/signals, grandchild drain, stderr, literal binary & ~) ([#335](https://github.com/fnetai/cli/issues/335)) ([2a2c8d3](https://github.com/fnetai/cli/commit/2a2c8d3815c70279f477d9da67605ff9dde8d2bd))
* **pipeline:** defer settle on non-isolated SIGINT/SIGTERM so handleParentSignal runs first ([#342](https://github.com/fnetai/cli/issues/342)) ([4780c21](https://github.com/fnetai/cli/commit/4780c2105a1b15aecfca2adc94b01a0b4300774d))
* **python:** filter local project/sibling modules out of PyPI dependency detection ([#310](https://github.com/fnetai/cli/issues/310)) ([#311](https://github.com/fnetai/cli/issues/311)) ([424f9a9](https://github.com/fnetai/cli/commit/424f9a9a8b5e677e9038e5ef6f1a80c02572e733))
* **python:** use strict JSON parsing and non-finite null serialization in pipeline mode ([#320](https://github.com/fnetai/cli/issues/320)) ([#328](https://github.com/fnetai/cli/issues/328)) ([3d0243e](https://github.com/fnetai/cli/commit/3d0243e4a7c6dd8d6db215761e5d356c425f2223))
* **rust:** decode invalid-UTF-8 secret env values lossily and document flow-nesting limit ([#314](https://github.com/fnetai/cli/issues/314)) ([#316](https://github.com/fnetai/cli/issues/316)) ([5748b6f](https://github.com/fnetai/cli/commit/5748b6f359d1e04fd1e3ae71e5ab9175948a3e8c))
* **rust:** prevent server-mode panics on broken (EPIPE) stderr ([#305](https://github.com/fnetai/cli/issues/305)) ([#315](https://github.com/fnetai/cli/issues/315)) ([f7a4bf8](https://github.com/fnetai/cli/commit/f7a4bf84685c688f4595ce02ba9782260c82c457))


### Code Refactoring

* **flow:** extract runtime-independent flow-frontend and remove dead code ([#253](https://github.com/fnetai/cli/issues/253) Phase 8a.1) ([#344](https://github.com/fnetai/cli/issues/344)) ([2253833](https://github.com/fnetai/cli/commit/2253833b5d9dcccd5613040932e7c99dd318cd93))
