## Summary

<!-- Short bullet list of what changed and why. Link the tracking issue (e.g., Fixes #..., Part of #...). -->

## Asked the expert

<!-- The golden rule: Flownet is developed together with the Flownet expert. The questions asked
     BEFORE the work, what it said that shaped this change, what it did not know or had wrong, and
     which document of this PR fixes that. "Not asked" needs a reason. -->

## Backward compatibility

<!-- State whether generated outputs, CLI flags, project schemas, or runtime behavior change. -->

## BPMN

<!-- State whether BPMN output changes (usually unchanged unless `flow-frontend` / BPMN emission is touched). -->

## Verification

<!-- Commands and test/compare suites run locally. -->

## Checklist

- [ ] Asked the Flownet expert before planning, and will ask the same question again after the merge.
- [ ] Posted a concise (<= 5-line) contract note on the target issue before opening the PR.
- [ ] Ran `bun run test:fast` locally (includes `scripts/matrix/generate-doc.mjs --check` and `test/template-includes-guard.test.js`).
- [ ] No generated artifacts committed (`.workspace/`, `flows.bpmn`, `bin/*`, `__pycache__/`).

### If this PR adds or restructures templates under `template/`

- [ ] **Rule 1 (One job per template):** Root templates are mostly `{%- include %}` lines; any partial over ~400 lines explains why in its header.
- [ ] **Rule 2 (Shared paths across runtimes):** Uses `core/*` and `modes/<mode>/*` for CLIs, `call_bin/*` for binary/pipeline/shell runtimes, and `flows/blocks/<type>.<ext>.njk` for flow blocks.
- [ ] **Rule 3 (Header & include form):** Every partial opens with `{# what; included by X when Y #}` and is included via `{%- include "./rel/path.<ext>.njk" %}` on its own line; macros are imported explicitly where used.
- [ ] **Rule 4 (Path-compiled rendering):** Renders through `src/builder/common/render-template.js` (`createPartialEnv` + `renderTemplate` / `renderPartialFile`) with its file path.
- [ ] **Rule 5 (Builder decisions):** Repeated conditions, compound `a or b or c`, and `set`+`push` lists live as named flags/lists in the builder context, not inside templates.
- [ ] **Rule 6 (No cross-file `set`):** No partial `set`s a value read by another file.
- [ ] **Rule 7 (Static partials):** Static code lives in tag-free partials (using `{% raw %}` if needed).
- [ ] **Rule 8 (No JS-built codegen strings):** JS builds data/view models; templates hold target-language code.
- [ ] **Rule 9 (0-byte-diff proof):** Restructure commits are one area per commit and 0-diff proven via the relevant `.github/scripts/compare-*.sh` / `.mjs` scripts and combinatorial render sweeps (with negative control).
- [ ] **Rule 10 (`.justai` sync):** Every `.justai` page naming a moved/renamed template path is updated.
- [ ] **Rule 11 (No raw flow/user data in generated code):** Every interpolated value uses a context-matched escaper (`toRustStringLiteral` / `jsSingleString` / `jsScriptSingleString` / `jsDoubleString` / `| dump | safe` / `jsTemplateString` / `jsTemplatePart` from `src/builder/common/js-escape.js` for string literals, `rustComment` / `jsComment` for `//` comments, ident sanitizer for identifiers); never raw `{{ x }}` inside quotes, comments, `format!`, or template literals, with a hazard-key twin test (`{`, `"`, `'`, `\`, newlines, `${`).
- [ ] Ran `flownet-template-architect` review before and after the restructure.
