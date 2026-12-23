---
tags:
  - flownet
  - cli
  - templates
  - nunjucks
  - architecture
  - partials

summary: |
  The eleven rules for writing and restructuring Nunjucks templates in `fnetai/cli`: one job per
  partial, shared `core/` and `modes/<mode>/` paths across Bun and Rust, `PartialLoader` +
  path-compiled rendering through `src/builder/common/render-template.js`, builder-computed
  flags instead of repeated template logic, no cross-file `set`, tag-free static partials, no
  target-language code built from JS strings, byte-identical one-area-per-commit restructures
  proven by the compare scripts, `.justai` path sync, and context-matched escaping so flow and
  user data never reach generated code raw.

queries:
  # Questions
  - "How are templates structured in fnetai/cli?"
  - "What are the rules for writing Nunjucks templates in Flownet CLI?"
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
  - "template-includes-guard"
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
- **Rust flow runtime (`template/fnet/rust/src/`):** `flow_engine.rs.njk` + `flow_engine/*`; `call_bin.rs.njk` + `call_bin/{sha-cache,env-and-stdio,process/**,call/**,pipeline,shell/**}`; `http_client.rs.njk`; `flow_core.rs.njk`.
- **Rust flow blocks (`template/fnet/rust/src/flows/`):** `mod.rs.njk`, `flow.rs.njk`, `macros/step.rs.njk`, `blocks/{index,simple,raise,steps,switch,for,tryexcept,retry,parallel,pipeline,http}.rs.njk` and `blocks/call/{index,bin,shell,subworkflow,function,atom}.rs.njk`, fed by pure view-model objects from `src/builder/runtimes/rust/flow-views.js`.
- **Bun CLI (`template/fnode/bun/src/cli/`):** `core/*` and `modes/<mode>/*` include tree (the reference layout that Rust mirrors). Shared/Bun monoliths under `template/common/` and `template/fnet/bun/` follow the same rules as they are split.
- **A published file carried as it is:** `template/common/end-tree.js` is the built file of `@fnet/end-tree`, copied into a flow that has a `pipeline:` or `call: bin:` step. It is not a template and is never edited here: change the node, publish it, then set its exact version in `package.json` and copy the file (`test/end-tree-vendored.test.js` compares the two). Its Rust counterpart is `template/fnet/rust/src/call_bin/process/**`, written by hand part for part (`machine`, `tree`, `end-tree`, `program`; `speaking` is part of the node's `program`): a change of the rules goes into both. How a step uses it is `call_bin/process/step-program.rs.njk` in Rust and `call-bin/step-process.js.njk` for Bun.

## Strict views (`sealStrictViews`)

When `strictUndefined` is enabled (the default for all CLI templates in `src/builder/common/render-template.js`), `renderTemplate` passes context through `sealStrictViews`, which wraps every top-level context key ending in `View` (and its nested plain objects) in a closed `Proxy` that throws `Unknown key "<prop>" on <viewPath> in template <name>` on unknown property reads. Arrays are left unwrapped.

Four caveats to keep in mind when editing templates that read `*View` objects:

1. `{% for k in view.obj %}` with 1 loop variable over a plain object — use 2 variables (`{% for k, v in view.obj %}`) for plain objects.
2. `view.obj.length` on a plain object throws `Unknown key "length"` unless `length` is an own key.
3. Identity comparisons (`view.x == sameObject` / `===`) against an unwrapped reference to the same object evaluate to `false` because `view.x` is wrapped in a `Proxy`.
4. `view.missing | default(...)` throws `Unknown key "missing"` before Nunjucks's `default` filter runs.

## Proof and review for template PRs

Every template restructure PR runs:

1. **Architect review:** `flownet-template-architect` review before and after any PR that adds or restructures templates (and whenever a template grows past a few hundred lines).
2. **Include, git hygiene & tag-free guard:** `test/template-includes-guard.test.js` (included in `bun run test:fast`) walks every relative `{% include %}` under `template/**` and asserts the target exists, is git-tracked and is not git-ignored, and verifies that registered tag-free static partials contain no Nunjucks tag openers (`{{`, `{%`, `{#`) after their header comment (and that newly added tag-free partials are registered).
3. **Strict 0-byte compare scripts:**
   - `.github/scripts/compare-generated-rust.sh --strict` (all 16 `fnode-reference` Rust tags)
   - `.github/scripts/compare-generated-rust-flows.sh --strict` (all `fnet-reference` Rust flows + BPMN)
   - `.github/scripts/compare-rust-flow-ir.mjs --strict` (Rust flow IR codegen corpus)
   - `.github/scripts/compare-generated.sh` and `.github/scripts/compare-generated-packages.sh` (Bun flows and node packages)
4. **Front-door baseline & coverage harness (`scripts/verify-templates-baseline.mjs`):**
   - Standalone: `bun scripts/verify-templates-baseline.mjs --base <ref>` (or `--base-dir <dir>` for a pre-staged checkout), `--code-only` (compares transpiled JS, non-JS files, exitCode, stdout, and stderr), and `--coverage` (enforces `COVERAGE_OK` against `scripts/templates-coverage-exceptions.json`).
   - Integrated in `bun run preflight`: runs `bun scripts/verify-templates-baseline.mjs --base-dir <baseDir> --code-only --skip-real` during the `compares` suite against the merge-base with `main`.
5. **Combinatorial render sweep + negative control:** render the split template across every feature/branch combination against the base commit and verify a deliberate 1-byte mutation fails the harness.

## Related

- `why-is-flownet-built-on-templates.md`
- `how-the-flownet-cli-is-released.md`
- `reference/rust.md`
- `reference/vision.md`
