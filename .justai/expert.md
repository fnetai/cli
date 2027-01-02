---
tags:
  - flownet
  - index
  - cli
  - getting-started

summary: |
  The index for the Flownet CLI repo (`fnetai/cli`, package `@fnet/cli`) and the place where
  the first questions about Flownet are answered. Every document but the reference is short
  and answers one question. Each line below names one document and what it holds.

queries:
  # Questions
  - "What is the fnetai/cli repo?"
  - "Where do I start with Flownet?"
  - "Where is the Flownet getting started guide?"
  - "Which documents introduce Flownet?"

  # Noun/keyword phrases
  - "Index of the Flownet CLI documents"
  - "fnetai/cli"
  - "Flownet documentation"
  - "Flownet getting started"
  - "Flownet basics"

  # Imperative/task forms
  - "Start learning Flownet"
  - "Find the document for a Flownet topic"
  - "List the documents of the Flownet CLI repo"
---

# Flownet CLI

`fnetai/cli` is the home of `@fnet/cli`, the tool Flownet is used through. It is also where
Flownet introduces itself.

Every document here is short and answers one question, except the reference near the end. The
examples were run with the Flownet CLI 1.77.1, in projects made with `fnode create` and <!-- x-release-please-version -->
`fnet create`.

## What Flownet is

| Document | Holds |
| --- | --- |
| `what-is-flownet.md` | the short definition |
| `what-is-core-and-what-are-layers.md` | the two halves of a project |
| `why-does-flownet-exist.md` | the problem it takes over |
| `why-is-flownet-built-on-templates.md` | the idea: what follows from the Core is computed, not written |
| `why-does-flownet-ask-me-to-write-only-the-core.md` | one step and nine, in numbers and reasons |
| `is-flownet-a-scaffolding-tool.md` | generated on every build, not once |
| `why-templates-matter-for-ai-agents.md` | determinism, verification, speed, tokens, small and local models |
| `what-is-a-reference-core.md` | a Core without Layers, and why it moves to another language |
| `why-is-a-unit-of-software-built-as-a-flow-or-a-node.md` | the flow as the index of a unit: fast understanding, right operation |
| `who-is-flownet-for.md` | developers and agents |
| `what-one-function-becomes-after-a-build.md` | library, command line, HTTP, MCP from one function |
| `how-does-a-node-give-its-types-to-typescript.md` | `dts: true`: declarations from JavaScript and JSDoc, and how an importer finds them |
| `is-flownet-built-with-flownet.md` | the nodes the CLI itself runs on |
| `what-does-fnet-mean.md` | the short name and where it appears |

## Nodes and flows

| Document | Holds |
| --- | --- |
| `what-is-a-node.md` | one function as a project |
| `why-are-some-flownet-nodes-so-small.md` | Flownet is a Lego framework: a small node is a deliberate piece with a contract, never merged away for its size; npm is one channel, Atom another |
| `what-is-a-flow.md` | steps in YAML |
| `node-or-flow-which-one-do-i-make.md` | choosing between the two |
| `which-runtimes-does-flownet-support.md` | bun and rust |
| `move-a-project-from-the-node-runtime-to-bun.md` | `fnode migrate` / `fnet migrate` rewrite an old `runtime.type: node` project to bun and verify the bun build; since 1.72.0 they also write old `../` paths from the project root |
| `build-a-project-as-commonjs.md` | `project.format: cjs` and `cjs: true`: CommonJS libraries and programs on bun |
| `what-does-require-of-a-flownet-package-give.md` | `require('pkg')`: the function itself, the Engine class of a flow, or an object with `default` |
| `write-your-own-command-line-or-page-for-a-project.md` | your own command line or page instead of the generated one: `cli/index.js` and `app/index.js` of a project (`cli.extend`, `app.extend`, `app.export`, `app.react`) |
| `choose-the-entry-file-of-a-node.md` | `entry:` in `fnode.yml` and `--entry` on `fnode build` / `file` / `deploy` |
| `build-a-bun-core-and-a-rust-core-from-one-project.md` | `src/index.js` and `src/index.rs` in one project behind `t::rust::`; `.workspace/bun/` and `.workspace/rust/` coexist side by side |
| `keep-several-workspaces-in-one-project.md` | `--fworkspace`, `features.workspace`, runtime ownership, running inside `.workspace/<name>/`, why `--fworkspace` leaves `cargo --workspace` and `fnode cli --workspace` alone |
| `share-one-cargo-target-dir-across-workspaces.md` | `CARGO_TARGET_DIR`: default `rust` verbatim, named workspaces `<name>-<hash8>`, relative paths resolved from the workspace |
| `what-is-fnode-reference.md` | the reference `fnode` project exercising bun, rust and runtime switching |

## The CLI

| Document | Holds |
| --- | --- |
| `what-is-the-flownet-cli.md` | the package `@fnet/cli` and its purpose |
| `which-commands-does-the-flownet-cli-install.md` | the five commands, one line each |
| `what-is-fnode.md` | the command for node projects |
| `what-is-fnet.md` | the command for flow projects |
| `what-is-frun.md` | the runner of command groups |
| `what-is-fbin.md` | binaries in `~/.fnet/bin` |
| `what-is-fservice.md` | system services |
| `install-the-flownet-cli.md` | Homebrew, npm, Bun |
| `check-and-update-the-flownet-cli.md` | version and update |
| `will-the-flownet-cli-be-written-in-rust.md` | the five commands are separate binaries on purpose; frun, fbin and fservice move to Rust one at a time (#479), fnet and fnode much later; Rust Cores of @fnet/yaml, @fnet/shell-flow, @fnet/service in their own repos (`--ftag rust`); what stays the same |
| `develop-flownet-together-with-the-flownet-expert.md` | the golden rule for everyone who changes Flownet, people and agents: ask first, fix what is missing, ask again |
| `how-is-the-ending-of-processes-tested.md` | the process corpus: Ctrl+C, SIGTERM and `timeout:` in a real terminal and without one, what is left alive, the known failures |
| `what-does-flownet-guarantee-about-the-programs-it-starts.md` | the process-tree contract (`G1`–`G10`), `Bun.spawn`/`Bun.$`/sync limits, `detached: true` own-code rule, `filemap` exception, `#512` seconds reversal, and avioos boundary |
| `how-the-flownet-cli-is-released.md` | release trains (RT1–RT12): fast PR `ci`, merge queue full tier, nightly npm `next`, weekly `latest` via release-please, `main-red`, and workflow contract tests |
| `how-templates-are-structured.md` | eleven rules for Nunjucks templates under `template/`, the 11 view modules and `capabilities.json`, `[flowDir, nodeDir]` overlays (8 Bun / 0 Rust), `render-template.js` and 4-step template lookup (`isCliTemplatePath`), strict mode (`strictUndefined` + `sealStrictViews`), and `verify-templates-baseline.mjs` |

## A project

| Document | Holds |
| --- | --- |
| `which-files-of-a-flownet-project-do-i-write.md` | the layout of a node and a flow project |
| `what-does-create-write-into-a-new-project.md` | the files and steps of `create`, its options |
| `update-the-files-of-an-existing-project.md` | `project -u`: missing template files, never an overwrite |
| `upgrade-a-node-project-written-for-an-older-cli.md` | `node.yaml` and `node.devops.yaml`: what the CLI moves by itself, what is pinned and checked by hand |
| `what-is-the-workspace-folder.md` | `.workspace/<name>/` (`.workspace/bun/`, `.workspace/rust/`), `.fnet-workspace.json`, flat-layout cleanup |
| `what-is-the-workspace-folder-for.md` | its two jobs, depth-2 `cwd` (`../../file`), and why it is apart from your files |
| `is-it-safe-to-delete-the-workspace-folder.md` | why deleting `.workspace/` or `.workspace/<name>/` loses nothing, `1.72.x` note, no symlink advice |
| `does-the-same-project-build-to-the-same-bytes.md` | reproducible builds: the same files give the same `dist/` and the same archive; what the ids in the generated code are |
| `what-is-the-project-file-fnode-yml-or-fnet-yml.md` | `fnode.yml` and `fnet.yml` |
| `from-which-folder-are-the-paths-of-a-project-file-read.md` | paths in the project file (and `play` `write:`) count from the project root; old `../` is a hard error; `both` notice, bare `.workspace` check, `migrate` hints |
| `where-are-the-deploy-targets-of-a-project.md` | `targets:` in the project file, `fnet/targets.yaml`, where a deploy writes the new version |
| `put-a-flow-into-a-container-image.md` | `type: image`: build and push a minimal container image for a Bun or Rust flow or node (`base`, `params.env`, writable `/app`, `params.args`, `tini --`, `dryRun`/`dry_run`, `platforms`, `podman`, sizes) |
| `upload-a-page-to-a-google-cloud-storage-bucket.md` | `type: gcs`: upload a Bun or Rust flow's browser page to Google Cloud Storage (`GCS_PROJECT_ID`, `GCS_BUCKET_NAME`, `GCS_UPLOADER_KEY_FILE`, `config:`, `<name>/<version>`, `dryRun: true`, refused secrets, what it does not do) |
| `what-to-use-instead-of-the-docker-deploy-target.md` | migration from removed `type: docker`, `type: rust-warp`, and `type: rust` to `type: image` (including `gcloud` Artifact Registry / Cloud Run and `aws` ECR, what `type: image` does not do, and `1.76.0` fallback) |
| `run-npm-node-or-bun-inside-a-project.md` | `fnode bun …` inside `.workspace/<name>/`; `fnode npm`, `node` and `npx` removed; `--fworkspace` vs `--workspace` pass-through |
| `how-do-i-run-the-tests-of-my-project.md` | `fnode bun test ../../tests` (and why no `*.test.mjs` glob pattern) |
| `publish-a-project-into-an-atom.md` | `type: atom`: one version of a node or a flow into the registry of an Atom, with what it says of itself and the archive of the build; `ATOM_URL`, `ATOM_TOKEN` |
| `build-the-one-file-an-atom-runs.md` | `features: host: true`: `dist/host/esm/index.js`, one file with every flow and package inside for an Atom to run at an address; `new Engine({ request, signal })`, `engine.request` and `engine.trigger` in a step, a node as the flow `main`, `entries.host`, why the file is not built, `entry: host` in a play list; letting a version run in an Atom, what the Atom answers for what a flow does, a page and its flow from one project |
| `what-happens-to-the-programs-of-a-flow-when-it-is-told-to-end.md` | Ctrl+C, SIGTERM and `timeout:` for `pipeline:`, `call: bin:` and `shell:`: five seconds, a second Ctrl+C, exit codes, `isolate: true`, what lives on, Rust |
| `what-happens-to-the-programs-a-flow-started-when-an-atom-ends-it.md` | how an Atom ends a flow's process (SIGTERM, up to ten seconds, SIGKILL to the group), what the flow does with the programs of its steps in that time, measured times, what to look out for |
| `wait-for-a-message-in-a-run-an-atom-keeps.md` | a run that waits in an Atom: legs, `engine.thisRun` (`context.run`) and `engine.wait` (`context.wait`), `keep` and `tell`, a node's `run`/`wait`, playing legs with `run:` |
| `declare-and-read-the-secrets-a-project-needs.md` | `secrets:` in the project file (names, each with a `description`, never a value); `engine.secret(name)` in a step, `secret` in the second argument of a node's function; the order: the host (`context.secret`, an Atom) alone, else `PAYMENT_KEY`, else `.fnet/secrets.fnet` up from the working folder, then `~/.fnet`; what the build refuses; the guards (a wait or a form that holds a value, errors and the player redacted) and what they do not cover; `Engine.secrets` and `doc.secrets` of a deploy; `secrets:` of a play list |
| `ask-a-person-at-a-step-of-a-run.md` | `receive:` with `ask: { of, say, form, answers, about }`: a run waits for a person to answer in an Atom (an approval, a form); without `message:` the answers are what it waits for; `as:` gets `{ name, data, by, asked: true }` (check `asked`), a keyed message `{ name, data }`, `until` `null`; what the build and the wait refuse (Atom's AS1, AS2); no secret in an ask; a User Task in BPMN; `continue: { answer }`, `refused: ask.invalid` in a play list (since 1.51.0) |
| `receive-a-message-at-a-step-of-a-run.md` | `receive:` (`message`, `until`, `tell`, `ask`, `as`): a step where a run waits for a message or a time and goes on at the step after it in the next leg; BPMN's Receive Task with a timer boundary event; what the build refuses (inside a for, a branch, a try ...; a flow that receives being called); tell on the first leg only, until and the run's end, legs run again, 256 KiB, the fingerprint; `continue:` in a play list |
| `open-the-page-of-a-published-flow-at-an-address-of-an-atom.md` | a published flow with forms opened in a browser at an address of an Atom's gateway: the folder a host serves, which files the page asks for, why it runs under any host and path, a page that asks an API of its own project, what does not work there |
| `let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md` | `runs` and `address` of an atom target (1.41.0): one deploy publishes, lets the version run and writes the addresses of the gateway (a flow at a path, the page of the build); the token that names `flow.run`; what is found before anything is sent, what can fail after, the next deploy, `replace: true`, the dry run |
| `what-is-in-the-readme-of-a-published-package.md` | the parts of the package readme, and why its file is `README.md` |
| `ship-files-that-are-not-code-with-the-build.md` | `features.copy`: SQL files, templates and data in `dist/` and in the package, and how the code finds them |
| `bring-a-style-sheet-with-a-node.md` | `css: true`: the styles inside the code and into the page on load |
| `say-whether-a-build-writes-source-maps.md` | `features.sourcemap` (1.42.0): the bun build's maps kept, left out (`none`) or named by each output (`linked`); sizes and stack traces |
| `give-the-page-of-a-project-an-icon.md` | the icon of a page (1.42.0): Flownet's own mark by default, written into the page (`template/icon.svg`, one file); `features.app.icon`: a file copied beside the page and named by a relative address, an address (`/favicon.ico` for the server's own), or `false` for none |
| `why-is-react-a-peer-dependency-of-a-node.md` | React in a node is a peer: one React on a page; emotion only beside MUI; `peer:` in the project file |

## The first node

| Document | Holds |
| --- | --- |
| `create-your-first-node.md` | `fnode create`, the function, `fnode cli:dev` |
| `build-a-node-and-run-the-built-program.md` | `fnode build`, `fnode cli`, the output folders |
| `serve-a-node-over-http.md` | the HTTP mode |
| `use-a-flow-in-a-unix-pipeline.md` | `--cli-mode pipeline`: a run for every line of the standard input |
| `receive-a-webhook-with-a-flow.md` | `--cli-mode webhook`: a signed body runs the flow |
| `run-a-step-on-a-schedule.md` | `schedule:` on a step: a task by a cron |
| `expose-a-node-as-an-mcp-tool.md` | the MCP mode |
| `give-a-program-a-browser-page.md` | `--cli-mode app` and `call: api:<flow>`: an embedded browser page served by a flow project's program on Bun and Rust |
| `open-the-page-of-a-flow-in-a-desktop-window.md` | `fnet window` and `fnet window:compile`: open a flow's embedded page in a small Tauri 2 desktop window without a port, and package it for macOS, Linux, and Windows |
| `where-does-a-desktop-app-keep-its-files.md` | where a packaged desktop app writes relative files (the OS app data folder for its `identifier`; `.env` is read by both Bun and Rust programs), separate from WebView `localStorage` and dev `.workspace/<ws>/` |
| `does-my-program-read-a-dotenv-file.md` | how both Bun and Rust programs load `.env` files from the working directory (`BUN_ENV`/`NODE_ENV` mode, file order, quoting, `$` expansion, FIFOs, NUL bytes, Windows case-insensitivity) |
| `compile-a-project-to-a-single-binary.md` | `fnode cli:compile` |
| `give-a-compiled-program-to-someone-without-bun-or-rust.md` | `type: binary` release archives for Bun and Rust nodes and flows, `features.copy`, version rule, and `features.cli.aot` |

## The first flow

| Document | Holds |
| --- | --- |
| `create-your-first-flow.md` | `fnet create`, the `main` flow, `fnet cli` |
| `write-a-flow-in-rust.md` | `fnet create --runtime rust`, verbatim Rust `e::`, `src:`/`crate:`/`bin:`/`pipeline:`/`shell:`, multi-tool MCP, what is refused, and differences vs Bun |
| `what-does-a-rust-build-do-with-a-setting-it-does-not-support.md` | which `features:` stop a Rust build and which only warn (`app.extend`, `cli.node_options`, `symlinks`), the `t::rust::` line that turns one off, `cli.a2a` in a node project |
| `call-a-function-from-a-flow.md` | `call`, `args`, `result`, `params` |
| `call-a-published-node-from-a-flow.md` | `call: npm:<package>` |
| `call-a-node-binary-from-a-flow.md` | `call: bin:<name>`: call a Rust or Bun node binary from a Bun flow (`timeout:`, `maxBytes:`, `env:`, `cwd:`, `BinaryNotCallable`, `BinaryCallError`, Windows notes) |
| `what-do-v-and-e-mean-in-a-flow.md` | variables and expressions |
| `run-a-flow-of-a-package-from-a-program.md` | `engine.flow(name).run(params)`: any flow of the file from a program that imports the package; `Engine.flows`; a project with several operations as flows |
| `give-a-flow-project-more-than-one-mcp-tool.md` | `tool:` on a flow: a tool of the MCP server for each flow |
| `let-an-mcp-tool-ask-the-user.md` | a `prompt:` step in a tool asks the client (elicitation) |
| `let-a-json-schema-ask-the-agent.md` | `@fnet/object-from-schema` in a tool or a skill asks the agent for an object, one form per object; "A prompt needs a terminal" in a tool |
| `tell-which-error-a-flow-failed-with.md` | an error with a name: `raise: { name, code, status }`, `error.name` in `except`, and what a failed tool or skill says of itself beside its message |
| `give-an-mcp-client-a-resource-to-read.md` | `resource:` on a flow: a resource of the MCP server, read by its URI (a template's variables are params); `cli.mcp.resources`: the project's own readme, input, flows and BPMN |
| `give-an-mcp-client-a-prompt-template.md` | `prompt-template:` on a flow: a prompt of the MCP server, a ready-made request (its arguments are the params) |
| `tell-mcp-clients-when-a-resource-changes.md` | subscriptions: `changes:` on a tool (the resources a call changes) and `updates:` on a resource (`every:` reads it again at a pace, `watch:` follows a file or folder); which one to use |
| `publish-a-flow-as-an-a2a-agent.md` | `skill:` on a flow: the project as an A2A agent |
| `let-an-a2a-skill-ask-the-agent.md` | a `prompt:` step in a skill asks the agent that sent the task (input-required) |
| `route-messages-at-an-a2a-agent.md` | `agent:` on a flow: the front desk takes the messages that name no skill and routes them (`call:` a skill), answers, or asks |
| `follow-the-steps-of-an-a2a-skill.md` | each step of a skill is the status of its task (working): a stream shows each, GetTask the one the flow is at |
| `get-a-bpmn-diagram-of-a-flow.md` | `fnet build --bpmn`, where the diagram goes, `features.bpmn.dir` |
| `what-do-the-warnings-of-fnet-build-mean.md` | each `Warning:` line of the build, and what to change |
| `a-command-ended-without-a-message.md` | exit code 143 and nothing printed (up to 1.32.1); since 1.33.0 a template that fails is named and an uncaught error is printed, exit code 1 |

## The steps of a flow

| Document | Holds |
| --- | --- |
| `what-does-return-do-in-a-flow.md` | `return`: the result of a flow, and where it goes |
| `what-can-a-flow-return.md` | the values `return` takes |
| `does-return-end-the-whole-flow.md` | `return` in loops, branches, called flows, `parallel`, modules |
| `return-in-the-same-step-as-another-action.md` | `assign` or `call` together with `return` |
| `read-the-value-a-called-flow-returned.md` | `result?.value` |
| `keep-a-flow-in-a-file-of-its-own.md` | `call: <name>` runs `src/<name>.yml`; when the file is used and when it is not |
| `what-does-a-flow-give-back-without-return.md` | a flow with no `return` |

## The reference

Long documents instead of many short ones: the whole of a subject in one place, for
questions the short documents do not answer yet.

| Document | Holds |
| --- | --- |
| `reference/vision.md` | the bigger picture: Flownet takes the Layers off the maker, Atom CMS the schema off the one who stores; how the two relate; a system that builds its own tools; BPMN as the other way to write a flow; why local, what local AI models change and what it balances; four questions before something is added |
| `reference/flows.md` | flows: the flows file, params, steps and their keys, expressions, the order a step runs in, `next`, `return`, errors, building, the known limits |
| `reference/forms.md` | the form step: what a form gets, how the step waits, the answer of a form (`result:`), `m::` functions, `f::`; how far (a line, steps, dots, a count, a ring) and the way back for the screens of a flow (`features: progress`, `features: back`, `back: false`); how one screen changes into the next (`features: transition`: slide, fade, push, scroll, zoom, cards, flip, reveal, blur, none); a piece of flow shown inside a form (mount); the `main`, `cli` and `app` flows of a project; a server and its app in one project |
| `reference/play.md` | `fnet play`: checking a flow with forms by playing it; the lists in the flows file (`$play`), every step of a list, the page or the library, a project with its server; why the player is a layer and not a file of the project |
| `reference/mcp.md` | the MCP server of a project: the one tool of a project, a tool for each flow (`tool:`: name, title, description, input from params or written, output and structured content, annotations), what a call gives, the transports, questions of a tool (`prompt:` steps), progress and cancel, resources (`resource:`, templates, `list:`), prompts (`prompt-template:`), completion (`complete:`), subscriptions (`changes:`, `updates:`), the resources of the project itself (`cli.mcp.resources`), playing it (`entry: mcp`), the BPMN, the limits |
| `reference/a2a.md` | the A2A agent of a project (Agent2Agent 1.0): `skill:` on a flow, the agent card, which skill a message goes to, what a message becomes and what a task gives, the front desk (`agent:`), the questions of a skill (input-required), the steps of a skill (working), the server and its guards, a tool and a skill, playing it (`entry: a2a`), the BPMN of a skill, the limits |
| `reference/fbin.md` | `fbin`: compiling with Bun (targets, the embedded source map, bytecode, the `.env` a compiled program loads, assets, Windows metadata, the macOS signature), the record beside a binary, installing over a running copy, the registry and `fbin list`, the PATH on each system, `fnode install`, what changed, symptoms |
| `reference/program.md` | the command line program of a project and its modes: with arguments (exit codes, `--stdout-format`), `pipeline`, `http`, `webhook`, `websocket`, `--cli-port` and `--cli-host`, what these servers are not, playing them (`entry: program`) |
| `what-does-a-program-print-when-a-value-is-wrong.md` | the error lines of a wrong flag value, exit code 1, `--cli-error-format json`, why the value is not shown |
| `reference/flags.md` | command line flags and `--help` for both Bun and Rust: property matching, value reading, type lists, repeats, lists and objects, errors without echoed values, program-own options, `--help`/`--help=schema`/`--version`, undeclared flags, and what changed |
| `reference/deploy.md` | deploy: what a target is for, its keys, what the npm target does, credentials, `dryRun`, several targets, a target turned on by a tag, the target types |
| `reference/bun.md` | Bun's built-ins (fresh as of Bun 1.5.0): why Flownet and Atom reach for them first; for each built-in or family what it does, the Node API or npm package it replaces, its sharp edge checked by a probe, and the official page; files, processes and the shell, the HTTP server, SQL and SQLite, Redis, S3, YAML/TOML/JSON5/XML, glob, hashing, bundling and binaries, tests, TypeScript, semver, values, time and the 24.8-day timer limit, cron, `.env`, Markdown, FFI, cookies, the keychain, archives (including zip), images, the headless browser, `bunx` and workspaces; what landed in 1.5.0; how to refresh it |
| `reference/rust.md` | the Rust runtime of `fnode` and `fnet`: typed vs `Value` Core, `FlowError`, auto-detected `async`/`tokio`, Cargo `dependencies:`, CLI flags & `input:` schema & all 8 CLI modes, `fnode cargo`, `fnode install`/`fbin`, custom profiles, and native Rust flows |
| `reference/runtime-feature-matrix.md` | the permanent, CI-verified Runtime × Feature Matrix across Bun and Rust, generated from `matrix/runtime-features.yml` |

## Writing knowledge for Flownet

| Document | Holds |
| --- | --- |
| `what-is-a-flownet-expert-document.md` | the `.justai` folder and the shape of a document |
| `what-is-a-query-in-an-expert-document.md` | a query as a door; why it is not a question |
| `write-the-queries-of-an-expert-document.md` | the groups and the rules of `queries:` |

## Elsewhere

- The syntax of project files (`s::`, `t::`, `g::`): the documents of `fnetai/yaml`.
- The `commands:` section and `frun`: the documents of `fnetai/shell-flow`.
