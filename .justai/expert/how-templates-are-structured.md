---
tags:
  - flownet
  - cli
  - templates
  - nunjucks
  - architecture
  - partials

summary: |
  How Nunjucks templates are structured, rendered, validated, and proved in `fnetai/cli`:
  eleven authoring rules, the 11 pure view modules and single capability table
  (`capabilities.json`), `[flowDir, nodeDir]` overlay lookup and the 8 permanent Bun overlays,
  the single rendering door (`render-template.js`) and 4-step template lookup
  (`resolve-template-path.js` + `isCliTemplatePath`), `strictUndefined` + `sealStrictViews`
  Proxy caveats, and zero-diff proof via `scripts/verify-templates-baseline.mjs` and
  `bun run preflight`.

queries:
  # Questions
  - "How are templates structured in fnetai/cli?"
  - "What are the rules for writing Nunjucks templates in Flownet CLI?"
  - "I add a feature flag that a template must react to, where do I compute it?"
  - "How does a flow template reuse a node template?"
  - "My template stops with 'attempted to output null or undefined value', what do I do?"
  - "How do I prove that a template change alters nothing?"
  - "How do I change what a Bun flow step generates?"
  - "Where are Bun flow block templates and stepView defined?"
  - "Where does the CLI look for a template?"
  - "Where do CLI and flow block partials live under template/?"
  - "How should a template partial be included in Flownet CLI?"
  - "How do I render a template with relative includes in fnetai/cli?"
  - "Why does PartialLoader trim one trailing newline?"
  - "Where do feature flags and template decisions belong?"
  - "How do I prove a template split is byte-identical?"
  - "When does a partial need a size explanation in its header?"
  - "How should flow or user data be escaped inside generated code templates?"

  # Noun/keyword phrases
  - "template rules"
  - "Nunjucks partials"
  - "PartialLoader"
  - "createPartialEnv"
  - "renderPartialFile"
  - "renderFromOverlay"
  - "strictUndefined"
  - "sealStrictViews"
  - "isCliTemplatePath"
  - "resolveTemplatePath"
  - "capabilities.json"
  - "template views"
  - "template-includes-guard"
  - "verify-templates-baseline.mjs"
  - "flownet-template-architect"
  - "core/ and modes/<mode>/ layout"
  - "flows/blocks/ templates"
  - "byte-identical template restructure"
  - "jsComment and rustComment"
  - "jsSingleString and jsTemplateString"
  - "toRustStringLiteral"

  # Imperative/task forms
  - "Split a large .njk template into partials"
  - "Add a new runtime template partial in fnetai/cli"
  - "Review a template pull request"
  - "Verify zero-byte diff after a template refactor"
  - "Move repeated Nunjucks conditions into the builder"

  # Symptoms
  - "attempted to output null or undefined value"
  - "Unknown key on *View in template"
  - "Relative include resolves against the wrong directory"
  - "Included partial adds an unexpected blank line"
  - "Template include error inside an if branch was swallowed"
  - "Nunjucks partial cannot read a variable set by another partial"
  - "Template partial is untracked or gitignored"
  - "Step key with newline or quotes breaks generated JS or Rust"
---

# How templates are structured in the Flownet CLI

Flownet generates the layers around a project's Core from Nunjucks templates under `template/`.
Templates stay small, readable and parallel across the `bun` and `rust` runtimes when every file
owns one job and the builder computes decisions before rendering.

## The eleven rules

| # | Rule |
| --- | --- |
| 1 | **One job per template.** A root template is mostly `{%- include %}` lines. Keep partials small and focused; any partial over ~400 lines explains why in its header. |
| 2 | **Same concept, same path across `bun` and `rust`.** Use `core/*` and `modes/<mode>/*` for CLI templates, `call_bin/*` for binary/pipeline/shell runtimes, and `flows/blocks/<type>.<ext>.njk` for flow blocks so runtimes can be read and reviewed side by side. |
| 3 | **Header and include form.** Every partial opens with `{# what; included by X when Y #}` and is included with `{%- include "./rel/path.<ext>.njk" %}` on its own line where the bytes allow; otherwise plain `{% include "./rel/path.<ext>.njk" %}` with a one-line comment saying why. Never place literal `-#}` inside a `{# ... -#}` comment, and import macros explicitly in every partial that calls them. |
| 4 | **Path-compiled rendering through `common/render-template.js`.** Runtime templates render through `src/builder/common/render-template.js` (`createPartialEnv` + `renderTemplate` or `renderPartialFile`), compiled with their file path so relative `./` and `../` includes resolve against the template's own folder and `PartialLoader` trims one trailing `\n` from each included partial. |
| 5 | **Decisions belong in the builder.** Any condition checked twice, any compound `a or b or c`, or any `set` + `push` list becomes one named flag or list in the builder's non-mutating template context (`template-context.js`, `flow-views.js`, or equivalent). |
| 6 | **No cross-file `set`.** A partial never `{% set %}`s a value that another file reads. Template-wide aliases belong in the builder context (or, at most, the root template). |
| 7 | **Static code in tag-free partials.** Pure target-language code with no conditionals goes in a tag-free partial (wrap literal `{{` sequences with `{% raw %}...{% endraw %}` where needed). |
| 8 | **No generated code built from JS strings.** JavaScript computes data, flags and lowered literals/expressions; `.njk` templates hold the target-language code. |
| 9 | **Byte-identical restructures, one area per commit.** A template split changes zero bytes of generated output (or zero bytes after the project's formatter where the generated file is formatted — PR claims must state explicitly whether the proof is raw byte-identical or identical after format), commits one area at a time, and proves 0-diff with the compare scripts and render sweeps below. |
| 10 | **Keep `.justai` paths in sync.** Any PR that moves, renames or splits a template updates every `.justai` document that names its path. |
| 11 | **Flow and user data never reach generated code raw.** Every interpolated value goes through a helper matching its context: string literals via `toRustStringLiteral` / `jsSingleString` / `jsScriptSingleString` / `jsDoubleString` / `| dump | safe` / `jsTemplateString` / `jsTemplatePart` (`src/builder/common/js-escape.js`), `//` comments via `rustComment` / `jsComment`, and identifiers via the ident sanitizer. Never place a raw `{{ x }}` inside quotes, a comment, a Rust `format!` string, or a JS template literal; prove with a hazard-key twin test covering `{`, `"`, `'`, `\`, newlines, and `${`. |

## Layout across runtimes

- **Rust CLI (`template/fnode/rust/src/bin/`):** root `cli.rs.njk` + partials under `cli/core/*` (`args/`, `help`, `main-async`, `main-sync`, `net/strict-http1`, `output`, `secrets`, `server/`, `validate/`) and `cli/modes/*` (`call/`, `http/`, `mcp/`, `mcp/{flow-prompts,flow-resources,completions,subscriptions,transport-http}/`, `pipeline/`, `webhook/`, `websocket/`).
- **Rust library (`template/fnode/rust/src/`):** root `lib.rs.njk` + partials under `lib/` (`errors`, `output-schema`, `secrets/`, `call/`).
- **Rust flow runtime (`template/fnet/rust/src/`):** `flow_engine.rs.njk` + `flow_engine/*` (`cancel-token.rs.njk`, `cancel-token-linked.rs.njk`, `scheduler/{index,shared,shared-methods,turns,join,driver}.rs.njk`, `parallel-cancel/{index,stop,stop-first-queue,coord,join}.rs.njk`); `call_bin.rs.njk` + `call_bin/{sha-cache,env-and-stdio,process/**,call/**,pipeline,shell/**}`; `http_client.rs.njk`; `flow_core.rs.njk`.
- **Rust flow blocks (`template/fnet/rust/src/flows/`):** `mod.rs.njk`, `flow.rs.njk`, `macros/{step,cancel}.rs.njk`, `blocks/{index,simple,raise,steps,switch,for,tryexcept,retry,pipeline,http}.rs.njk`, `blocks/parallel/{index,ordered,unordered,unordered-cancel}.rs.njk`, and `blocks/call/{index,bin,shell,subworkflow,function,atom}.rs.njk`, fed by pure view-model objects from `src/builder/runtimes/rust/flow-views.js`.
- **Bun flow blocks (`template/fnet/bun/src/default/`):** `types/block.js.njk`, `macros/*` (including `stop-race.js.njk`), `blocks/simple.js.njk` (7 identical plain kinds: `assign`, `modules`, `next`, `output`, `return`, `signal`, `wait`), and per-kind blocks (`call`, `new`, `form`, `http`, `pipeline`, `receive`, `raise`, `steps`, `for`, `switch`, `tryexcept`, `parallel`, `retry`, `schedule`), fed strictly by `flowView` + `stepView` from the closed `STEP_CAPABILITIES` table and `buildStepView` in `src/builder/runtimes/bun/block-views.js` (zero `...node` spread, zero `{% set %}` flags, zero `with context` macro imports; every macro receives `(stepView, flowView)` explicitly). Outside `{blocks,macros,types}`, `workflow.js.njk` and `engine.js.njk` still receive `flow`/node fields alongside `flowView`.
- **Bun CLI (`template/fnode/bun/src/cli/`):** `core/*` and `modes/<mode>/*` include tree (the reference layout that Rust mirrors). Shared/Bun monoliths under `template/common/` and `template/fnet/bun/` follow the same rules as they are split.
- **A published file carried as it is:** `template/common/end-tree.js` is the built file of `@fnet/end-tree`, copied into a flow that has a `pipeline:` or `call: bin:` step. It is not a template and is never edited here: change the node, publish it, then set its exact version in `package.json` and copy the file (`test/end-tree-vendored.test.js` compares the two). Its Rust counterpart is `template/fnet/rust/src/call_bin/process/**`, written by hand part for part (`machine`, `tree`, `end-tree`, `program`; `speaking` is part of the node's `program`): a change of the rules goes into both. How a step uses it is `call_bin/process/step-program.rs.njk` in Rust and `call-bin/step-process.js.njk` for Bun.

## Change what a Bun flow step generates

Each Bun flow step is built from `src/builder/runtimes/bun/block-views.js` (`STEP_CAPABILITIES` and `buildStepView`), which supplies the closed `stepView` object rendered by `template/fnet/bun/src/default/blocks/<kind>.js.njk` (or `blocks/simple.js.njk` for plain kinds) inside the shared wrapper `template/fnet/bun/src/default/types/block.js.njk`. Put step-level flags and lowered payload fields in `block-views.js`, runtime-wide feature rules in `src/builder/common/capabilities.json` (and the matching `src/builder/common/views/` module), and generated JS in `template/fnet/bun/src/default/`. Prove any change with `bun test test/template-views.test.js test/template-includes-guard.test.js`, `bun scripts/verify-templates-baseline.mjs --coverage`, and `bun scripts/verify-templates-baseline.mjs --base origin/main`.

## Views and the capability table

Every derived feature flag or default that a template reacts to is computed in one of the 11 pure,
non-mutating view modules under `src/builder/common/views/`:

- `project`, `cli`, `mcp`, `build`, `package`, `app`, `input-args`, `host`, `play`, `flow`, `docker`

Each view returns a fixed key set with zero `undefined` values and never mutates `atom`. Templates
never read `atom.doc.features` directly (zero `.features` reads remain under `template/`).
Runtime capability decisions live in the single table `src/builder/common/capabilities.json`,
which is read by both builders and `matrix/runtime-features.yml` (`generate-doc.mjs --check`).
`test/template-views.test.js` enforces 1-to-1 ID sync with `matrix/runtime-features.yml`, the
bidirectional view-key contract (every view key is read and every referenced view key exists), and
a 23-tree Nunjucks AST free-name guard.

## How a flow template reuses a node template (overlay folders)

A flow template reuses a node template by not existing: what `template/fnet/<runtime>/` does not
have is taken from `template/fnode/<runtime>/`. `context.templateDirs` is `[flowDir, nodeDir]`, and
`PartialLoader` searches those directories in order for both root templates and relative `./` /
`../` includes. So write a template once, for the node; put a file of the same relative path under
the flow folder only where a flow really differs, and only the smallest partial that differs.

- **8 permanent Bun overlays** (files present in both `template/fnet/bun/` and `template/fnode/bun/`):
  `src/app/index.js.njk`, `src/cli/v2/core/imports.njk`, `src/cli/v2/core/invoke.njk`,
  `src/cli/v2/modes/mcp/tool-handlers.njk`, `src/cli/v2/modes/mcp/v2/imports.njk`,
  `src/cli/v2/modes/mcp/v2/register.njk`, `src/cli/v2/modes/mcp/v2/tools.njk`, and
  `src/default/engine.js.njk`.
- **0 Rust overlays** between `template/fnet/rust/` and `template/fnode/rust/`.
- **Guard 6 (`test/template-includes-guard.test.js`):** `fnode` templates may not include
  `fnet`-only partials unless allowlisted with their guard flag.

## The one rendering door and where the CLI looks for templates

- **Single rendering door (`src/builder/common/render-template.js`):** all runtime templates go
  through `createPartialEnv`, `renderTemplate`, `renderPartialFile`, `renderFromOverlay`,
  `renderTemplateFiles`, or `renderTemplatesDir` (replacing `@fnet/render-templates-dir`).
- **4-step template lookup (`src/utils/resolve-template-path.js`):**
  1. Current working directory (`process.cwd()`) — local overrides and development.
  2. Package directory via `__dirname` (`../../template`, JS/Bun install).
  3. Package directory via `execDir` (`../template`, compiled binary in npm/bun).
  4. Homebrew share directory (`../share/fnet/template`, compiled binary in Homebrew).
- **`isCliTemplatePath(resolvedPath)`:** checks realpath containment against roots 2–4 so builders
  can distinguish CLI-owned templates from a project's own overrides. Shared files such as
  `template/deploy/to-docker/.gitignore.njk` and `template/common/readme.md.njk` are resolved as
  exact files (taking `path.dirname(...)`) so a project's matching directory cannot shadow them.

## Strict mode (`strictUndefined` and `sealStrictViews`)

`strictUndefined` defaults to `true` for all CLI templates:

- **`undefined` stops rendering** on bare `{{ x }}` outputs as well as `dump`, `safe`, the `js*`
  filters, and `rustComment`.
- **YAML `null` is normalized to `''` where the value enters** (in the builder or deployer, using
  non-mutating copies — never inside the `.njk` template): Docker `env`/`args`/`scripts.{start,end}`,
  empty `dependencies[].version`, and Rust `readme.md` with no `title`/`name`.
- **Lenient opt-outs:** a user's own Docker template variant (`!isCliTemplatePath(templateDir)`),
  a user's own `.gitignore.njk` override, and `additional_template_dir` stay lenient
  (`strictUndefined: false`).

When `strictUndefined` is enabled, `renderTemplate` passes context through `sealStrictViews`,
which wraps every top-level context key ending in `View` (and its nested plain objects) in a
closed `Proxy` that throws `Unknown key "<prop>" on <viewPath> in template <name>` on unknown
property reads. Closed arrays tagged with `markStrictArray(arr)` (such as `stepView.modules`,
`ownChildren`, `after.assign`, `after.result`, and `parallel` `payload.children`) also have every
item wrapped in a closed `Proxy`; legacy open arrays without that marker remain unwrapped.

Four caveats to keep in mind when editing templates that read `*View` objects:

1. `{% for k in view.obj %}` with 1 loop variable over a plain object — use 2 variables (`{% for k, v in view.obj %}`) for plain objects.
2. `view.obj.length` on a plain object throws `Unknown key "length"` unless `length` is an own key.
3. Identity comparisons (`view.x == sameObject` / `===`) against an unwrapped reference to the same object evaluate to `false` because `view.x` is wrapped in a `Proxy`.
4. `view.missing | default(...)` throws `Unknown key "missing"` before Nunjucks's `default` filter runs.

## Prove that a template change alters nothing

Build the same projects with the templates of `main` and with yours, and compare what comes out:

```bash
bun scripts/verify-templates-baseline.mjs --base origin/main
```

`ZERO_DIFF` means that every generated file, the output and the exit code are the same for every
fixture. Differences are printed grouped by file, the most frequent first. `--code-only` also
passes when only the white space of the generated JavaScript differs. `--coverage` tells whether
the fixtures reach your change at all: it fails when a template, or one side of an `if` in it, is
not reached. `bun run preflight` runs the comparison in its `compares` suite.

## The five checks of a template pull request

To prove a template restructure changes nothing, its baseline comparison (`bun scripts/verify-templates-baseline.mjs --base origin/main`) must end with `ZERO_DIFF`, and the pull request runs all five checks below (with `bun run preflight` running the full `regression.yml` and `fbin.yml` suites — `fast`, `rust-e2e`, `conformance`, `compares`, `play`, `examples`, `matrix`, `fbin`, and `install-no-node` — each under an empty `HOME`):

1. **Architect review:** `flownet-template-architect` review before and after any PR that adds or restructures templates (and whenever a template grows past a few hundred lines).
2. **Include, git hygiene & tag-free guard:** `test/template-includes-guard.test.js` (included in `bun run test:fast`) walks every relative `{% include %}` under `template/**` and asserts the target exists, is git-tracked and is not git-ignored, verifies that registered tag-free static partials contain no Nunjucks tag openers (`{{`, `{%`, `{#`) after their header comment (and that newly added tag-free partials are registered), and enforces Guards 5 (npm tarball parity) and 6 (`fnode -> fnet` includes).
3. **Strict 0-byte compare scripts:**
   - `.github/scripts/compare-generated-rust.sh --strict` (all 16 `fnode-reference` Rust tags)
   - `.github/scripts/compare-generated-rust-flows.sh --strict` (all `fnet-reference` Rust flows + BPMN)
   - `.github/scripts/compare-rust-flow-ir.mjs --strict` (Rust flow IR codegen corpus)
   - `.github/scripts/compare-generated.sh` and `.github/scripts/compare-generated-packages.sh` (Bun flows and node packages)
4. **Front-door baseline & coverage harness (`scripts/verify-templates-baseline.mjs`):**
   - Standalone: `bun scripts/verify-templates-baseline.mjs --base <ref>` (or `--base-dir <dir>` for a pre-staged checkout), `--code-only` (compares transpiled JS, non-JS files, exitCode, stdout, and stderr), `--coverage` (enforces `COVERAGE_OK` against `scripts/templates-coverage-exceptions.json`), and `--write-diff <file>`. Differences are printed **grouped** by `kind + relative path + size delta` (fixture count and one example fixture, most frequent first, never truncated), and the full ungrouped list is written to a file.
   - Integrated in `bun run preflight`: runs `bun scripts/verify-templates-baseline.mjs --base-dir <baseDir> --code-only --skip-real` during the `compares` suite against the merge-base with `main`.
5. **Combinatorial render sweep + negative control:** render the split template across every feature/branch combination against the base commit and verify a deliberate 1-byte mutation fails the harness.

## Related

- `why-is-flownet-built-on-templates.md`
- `how-the-flownet-cli-is-released.md`
- `reference/rust.md`
- `reference/vision.md`
