import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const TEMPLATE_ROOT = path.join(ROOT, 'template');

/**
 * Tag-free static partials (Rule 7): pure target-language code after their leading
 * `{# ... #}` header comment, with no `{% raw %}` wrapper protecting them from accidental
 * Nunjucks syntax. Guarded against accidental `{{`, `{%`, or `{#` openers after the header.
 *
 * When adding a new tag-free static partial under `template/`, add its path here.
 * When converting a static partial into a dynamic one, remove it here consciously in review.
 */
const TAG_FREE_PARTIALS = [
  'template/common/ask/ask-setup.js.njk',
  'template/common/ask/elicit.js.njk',
  'template/common/ask/primitives.js.njk',
  'template/common/ask/questions.js.njk',
  'template/common/ask/terminal.js.njk',
  'template/common/ask/timer.js.njk',
  'template/common/ask/validate.js.njk',
  'template/common/call-bin/builtins.js.njk',
  'template/common/call-bin/call/resolve.js.njk',
  'template/common/call-bin/call/spawn.js.njk',
  'template/common/call-bin/constants.js.njk',
  'template/common/call-bin/errors-and-parsers.js.njk',
  'template/common/call-bin/sha-cache.js.njk',
  'template/common/call-bin/step-process.js.njk',
  'template/common/pipeline.js.njk',
  'template/fnet/bun/play/core/env.njk',
  'template/fnet/bun/play/core/header.njk',
  'template/fnet/bun/play/core/secrets.njk',
  'template/fnet/bun/play/core/utils.njk',
  'template/fnet/bun/play/entries/a2a.njk',
  'template/fnet/bun/play/entries/app-library.njk',
  'template/fnet/bun/play/entries/host/steps.njk',
  'template/fnet/bun/play/entries/host/wait-ask.njk',
  'template/fnet/bun/play/entries/mcp/sessions.njk',
  'template/fnet/bun/play/entries/mcp/steps.njk',
  'template/fnet/bun/src/cli/v2/modes/a2a/task-store.njk',
  'template/fnet/bun/src/cli/v2/modes/app/assets.njk',
  'template/fnet/bun/src/cli/v2/modes/app/body.njk',
  'template/fnet/bun/src/cli/v2/modes/app/guards.njk',
  'template/fnet/bun/src/cli/v2/modes/app/handler.njk',
  'template/fnet/bun/src/cli/v2/modes/app/lifecycle.njk',
  'template/fnet/bun/src/cli/v2/modes/app/server.njk',
  'template/fnet/bun/src/cli/v2/modes/app/stdio-framing.njk',
  'template/fnet/bun/src/cli/v2/modes/app/stdio.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/v2/imports.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/v2/register/completions.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/v2/register/subscriptions.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/v2/tools/request-state.njk',
  'template/fnet/bun/src/cli/v2/modes/questions-redact.njk',
  'template/fnode/bun/src/cli/v2/core/error-format.njk',
  'template/fnode/bun/src/cli/v2/core/max-body.njk',
  'template/fnode/bun/src/cli/v2/core/secrets-crash.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/state-key.njk',
  'template/fnode/rust/src/bin/cli/core/args/max-body.rs.njk',
  'template/fnode/rust/src/bin/cli/core/error-envelope.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/body-limit.rs.njk',
  'template/fnode/rust/src/bin/cli/core/text-safe.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/call/input.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/duplicate.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/equal.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/escape-pointer.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/extra-keys.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/formats-basic.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/formats-core.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/formats-regex.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/formats-regress.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/lines.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/own/helpers/multiple-of.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/state-key.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/a2a/card-and-query.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/a2a/message.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/a2a/response.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/a2a/routing.rs.njk',
  'template/fnet/rust/src/call_bin/call/resolve.rs.njk',
  'template/fnet/rust/src/call_bin/call/value-type.rs.njk',
  'template/fnet/rust/src/call_bin/process/end-tree.rs.njk',
  'template/fnet/rust/src/call_bin/process/machine.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/args.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/assets.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/guards.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/multipart.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/response.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/run.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/stdio-framing.rs.njk',
  'template/fnet/rust/src/bin/cli/modes/app/stdio.rs.njk',
  'template/fnet/rust/src/call_bin/process/speaking.rs.njk',
  'template/fnet/rust/src/call_bin/process/step-program.rs.njk',
  'template/fnet/rust/src/call_bin/process/tree.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/bindings.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/descendants.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/ending.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/jobs.rs.njk',
  'template/fnet/rust/src/call_bin/shell/builtins.rs.njk',
  'template/fnet/rust/src/call_bin/shell/concurrency.rs.njk',
  'template/fnet/rust/src/call_bin/shell/dispatch.rs.njk',
  'template/fnet/rust/src/call_bin/shell/env-state.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/assert.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/encode.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/env.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/file.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/hash-md5.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/http.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/json.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/regex.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/time-parse.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/time.rs.njk',
  'template/fnet/rust/src/call_bin/shell/proc/txt.rs.njk',
  'template/fnet/rust/src/call_bin/shell/retry.rs.njk',
  'template/fnet/rust/src/call_bin/shell/run-one.rs.njk',
  'template/fnet/rust/src/call_bin/shell/run.rs.njk',
  'template/fnet/rust/src/call_bin/shell/script.rs.njk',
  'template/fnet/rust/src/call_bin/shell/state.rs.njk',
  'template/fnet/rust/src/call_bin/shell/templates.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/errors.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/line-edit.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/raw-mode.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/reader.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/replay/redact.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/replay/schema.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/shell-pause.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/shell-prompt.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/step-runner.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/step-types.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/widget-bool.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/widget-choice.rs.njk',
  'template/fnet/rust/src/flow_engine/prompt/widget-text.rs.njk',
  'template/fnet/rust/src/call_bin/shell/when.rs.njk',
  'template/fnet/rust/src/flow_engine/cancel-token-linked.rs.njk',
  'template/fnet/rust/src/flow_engine/cancel-token.rs.njk',
  'template/fnet/rust/src/flow_engine/detached.rs.njk',
  'template/fnet/rust/src/flow_engine/parallel-cancel/coord.rs.njk',
  'template/fnet/rust/src/flow_engine/parallel-cancel/join.rs.njk',
  'template/fnet/rust/src/flow_engine/parallel-cancel/stop-first-queue.rs.njk',
  'template/fnet/rust/src/flow_engine/cancel-stop.rs.njk',
  'template/fnet/rust/src/flow_engine/parallel-stop.rs.njk',
  'template/fnet/rust/src/flow_engine/path.rs.njk',
  'template/fnet/rust/src/flow_engine/print-step-timestamp.rs.njk',
  'template/fnet/rust/src/flow_engine/receive/elicit.rs.njk',
  'template/fnet/rust/src/flow_engine/receive/form-questions.rs.njk',
  'template/fnet/rust/src/flow_engine/receive/primitives.rs.njk',
  'template/fnet/rust/src/flow_engine/receive/secrets-guard.rs.njk',
  'template/fnet/rust/src/flow_engine/receive/terminal.rs.njk',
  'template/fnet/rust/src/flow_engine/receive/validate.rs.njk',
  'template/fnet/rust/src/flow_engine/rust-adapters.rs.njk',
  'template/fnet/rust/src/flow_engine/schedule/cron-next.rs.njk',
  'template/fnet/rust/src/flow_engine/schedule/cron-parse.rs.njk',
  'template/fnet/rust/src/flow_engine/schedule/runner.rs.njk',
  'template/fnet/rust/src/flow_engine/scheduler/driver.rs.njk',
  'template/fnet/rust/src/flow_engine/scheduler/join.rs.njk',
  'template/fnet/rust/src/flow_engine/scheduler/shared-methods.rs.njk',
  'template/fnet/rust/src/flow_engine/scheduler/turns.rs.njk',
  'template/fnet/rust/src/flow_engine/signals.rs.njk',
  'template/fnet/rust/src/flow_engine/state.rs.njk',
  'template/fnet/rust/src/flow_engine/step-ops.rs.njk',
  'template/fnet/rust/src/flow_engine/unwind.rs.njk',
  'template/fnet/rust/src/http_client.rs.njk',
  'template/fnode/bun/build/cjs-default-export.js.njk',
  'template/fnode/bun/build/cjs-import-meta.js.njk',
  'template/fnode/bun/build/css-plugin.js.njk',
  'template/fnode/bun/src/cli/v2/core/args-parser.njk',
  'template/fnode/bun/src/cli/v2/core/json-depth.njk',
  'template/fnode/bun/src/cli/v2/modes/error-facts.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/transport-stdio.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/imports.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/oversized-id.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/register/project-resources.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/session-stream.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/stdio-guard.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/stdio-transport.njk',
  'template/fnode/bun/src/cli/v2/modes/pipeline/imports.njk',
  'template/fnode/bun/src/cli/v2/modes/websocket/imports.njk',
  'template/fnode/bun/src/default/validate/own/helpers/any-of.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/duplicate.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/equal.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/escape-pointer.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/extra-keys.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/flat-mcp.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/formats-basic.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/formats.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/is-object.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/memo.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/multiple-of.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/one-of.js.njk',
  'template/fnode/bun/src/default/validate/own/helpers/text-length.js.njk',
  'template/fnode/rust/src/bin/cli/core/args/bool-flag.rs.njk',
  'template/fnode/rust/src/bin/cli/core/args/raw-opt.rs.njk',
  'template/fnode/rust/src/bin/cli/core/output.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/json-depth.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/response.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/sse.rs.njk',
  'template/fnode/rust/src/lib/secrets/redact.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/stderr.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/call/json-tokens.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/http/run.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/elicitation/schema.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/transport-http/sse-cancel.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/args.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/completions/handler.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/completions/server-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-prompts/messages.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-prompts/server-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-resources/contents.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/jsonrpc.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/oversized-id.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/project-resources-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/subscriptions/changes.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/subscriptions/hub.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/subscriptions/server-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/transport-http/body.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/transport-http/guards.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/transport-http/response.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/transport-http/state.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/transport-http/ws.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/uri-template.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/pipeline/args.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/pipeline/output.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/webhook/args.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/webhook/run.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/webhook/signature.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/args.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/handler.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/run.rs.njk',
  'template/fnode/rust/src/lib/call/wrap-err.rs.njk',
  'template/fnode/rust/src/lib/errors.rs.njk',
  'template/fnode/rust/src/lib/js-json.rs.njk',
  'template/fnode/rust/src/lib/secrets/yaml-lookup.rs.njk',
  'template/fnode/rust/src/lib/secrets/yaml-model.rs.njk',
];

/**
 * Static partials that intentionally contain inner `{# ... #}` template comments (stripped
 * from emitted code) but zero `{{` or `{%` tags. Guarded against accidental `{{` or `{%`.
 */
const COMMENT_ONLY_PARTIALS = [
  'template/fnet/bun/src/default/workflow/receive-state.js.njk',
  'template/fnet/bun/src/default/workflow/screen-history.js.njk',
  'template/fnet/bun/src/default/workflow/wait-signals.js.njk',
  'template/fnode/bun/src/cli/v2/modes/http/imports.njk',
  'template/fnode/bun/src/cli/v2/modes/webhook/imports.njk',
];

const LEADING_HEADER_RE = /^\s*\{#[\s\S]*?#\}/;

function lineNumberAt(src, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (src.charCodeAt(i) === 10) line++;
  }
  return line;
}

function walkNjk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkNjk(full));
    else if (entry.name.endsWith('.njk')) out.push(full);
  }
  return out.sort();
}

function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

/**
 * Computes overlay search roots for `sourceFile`, matching `PartialLoader` resolution:
 * - `template/fnet/<rt>/...` searches `[fnet/<rt>, fnode/<rt>]`
 * - `template/fnode/<rt>/...` searches `[fnode/<rt>, fnet/<rt>]`
 * - anything else searches only its own root
 */
function overlayRootsFor(sourceFile) {
  const rel = toPosixRel(sourceFile);
  const parts = rel.split('/');
  const ownRoot = path.join(ROOT, ...parts.slice(0, 3));
  if (parts[0] === 'template' && parts[1] === 'fnet' && parts[2]) {
    const peer = path.join(TEMPLATE_ROOT, 'fnode', parts[2]);
    return { ownRoot, roots: fs.existsSync(peer) ? [ownRoot, peer] : [ownRoot] };
  }
  if (parts[0] === 'template' && parts[1] === 'fnode' && parts[2]) {
    const peer = path.join(TEMPLATE_ROOT, 'fnet', parts[2]);
    return { ownRoot, roots: fs.existsSync(peer) ? [ownRoot, peer] : [ownRoot] };
  }
  return { ownRoot, roots: [ownRoot] };
}

/**
 * Resolves a Nunjucks include/import/from target from `sourceFile` using the exact same
 * root-relative overlay rule as `PartialLoader.resolve`:
 * - Relative (`./`, `../`): resolved relative to `sourceFile`, converted to root-relative
 *   from `ownRoot`, then looked up across overlay `roots` in order.
 * - Root-relative: checked as a sibling first, then across overlay `roots` in order.
 *
 * Returns `{ escaped: boolean, primary: string, existing: string[] }`.
 */
function resolveDirectiveTargets(sourceFile, target) {
  const { ownRoot, roots } = overlayRootsFor(sourceFile);
  if (target.startsWith('./') || target.startsWith('../')) {
    const abs = path.resolve(path.dirname(sourceFile), target);
    if (!abs.startsWith(ownRoot + path.sep)) {
      return { escaped: !abs.startsWith(TEMPLATE_ROOT + path.sep), primary: abs, existing: fs.existsSync(abs) ? [abs] : [] };
    }
    const relFromRoot = path.relative(ownRoot, abs);
    const candidates = roots.map((r) => path.resolve(r, relFromRoot));
    const existing = candidates.filter((c) => fs.existsSync(c));
    return { escaped: false, primary: candidates[0], existing };
  }
  const sibling = path.resolve(path.dirname(sourceFile), target);
  if (fs.existsSync(sibling)) {
    return { escaped: !sibling.startsWith(TEMPLATE_ROOT + path.sep), primary: sibling, existing: [sibling] };
  }
  const candidates = roots.map((r) => path.resolve(r, target));
  const existing = candidates.filter((c) => fs.existsSync(c));
  const escaped = candidates.some((c) => !c.startsWith(TEMPLATE_ROOT + path.sep));
  return { escaped, primary: candidates[0], existing };
}

describe('Template include & git-tracking guard (#356)', () => {
  test('every {% include/import/from %} target under template/** exists, stays inside template/, is git-tracked, and is not git-ignored', () => {
    const allNjk = walkNjk(TEMPLATE_ROOT);
    expect(allNjk.length).toBeGreaterThan(100);

    // Collect every tracked path under template/ in one git call
    const trackedOut = execFileSync('git', ['ls-files', '-z', 'template'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const tracked = new Set(trackedOut.split('\0').filter(Boolean));

    const commentRe = /\{#[\s\S]*?#\}/g;
    const directiveRe = /\{%-?\s*(?:include|import|from)\s+["']([^"']+)["']/g;
    const missing = [];
    const escaped = [];
    const referencedTargets = new Set();
    let directiveCount = 0;

    for (const file of allNjk) {
      const src = fs.readFileSync(file, 'utf8').replace(commentRe, '');
      for (const match of src.matchAll(directiveRe)) {
        directiveCount++;
        const rawTarget = match[1];
        const { escaped: isEscaped, primary, existing } = resolveDirectiveTargets(file, rawTarget);
        const relSource = toPosixRel(file);
        const relTarget = toPosixRel(primary);

        if (isEscaped) {
          escaped.push(`${relSource} -> ${rawTarget} (${relTarget})`);
          continue;
        }
        if (existing.length === 0) {
          missing.push(`${relSource} -> ${rawTarget} (${relTarget})`);
          continue;
        }
        for (const hit of existing) referencedTargets.add(toPosixRel(hit));
      }
    }

    expect(directiveCount).toBeGreaterThan(100);
    expect(escaped).toEqual([]);
    expect(missing).toEqual([]);

    // Every referenced include target AND every .njk file under template/ must be tracked by git
    const untrackedTargets = [...referencedTargets].filter((rel) => !tracked.has(rel));
    expect(untrackedTargets).toEqual([]);

    const untrackedNjk = allNjk.map(toPosixRel).filter((rel) => !tracked.has(rel));
    expect(untrackedNjk).toEqual([]);

    // None of the referenced targets or .njk files may match a .gitignore rule
    const allPathsToCheck = [...new Set([...referencedTargets, ...allNjk.map(toPosixRel)])].sort();
    let ignored = [];
    try {
      const out = execFileSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], {
        cwd: ROOT,
        input: allPathsToCheck.join('\0') + '\0',
        encoding: 'utf8',
      });
      ignored = out.split('\0').filter(Boolean);
    } catch (err) {
      // git check-ignore exits 1 when NO path is ignored — the desired outcome!
      if (err.status !== 1) throw err;
    }
    expect(ignored).toEqual([]);
  }, 60_000);

  test('tag-free static partials contain no Nunjucks tag openers ({{, {%, {#) after their header (#385 N5)', () => {
    const missingFiles = [];
    const missingHeaders = [];
    const unexpectedOpeners = [];

    for (const rel of TAG_FREE_PARTIALS) {
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) {
        missingFiles.push(rel);
        continue;
      }
      const src = fs.readFileSync(abs, 'utf8');
      const headerMatch = src.match(LEADING_HEADER_RE);
      if (!headerMatch) {
        missingHeaders.push(rel);
        continue;
      }
      const headerLen = headerMatch[0].length;
      const body = src.slice(headerLen);
      for (const m of body.matchAll(/\{\{|\{%|\{#/g)) {
        const line = lineNumberAt(src, headerLen + m.index);
        unexpectedOpeners.push(`${rel}:${line} contains Nunjucks tag opener "${m[0]}" after header`);
      }
    }

    for (const rel of COMMENT_ONLY_PARTIALS) {
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) {
        missingFiles.push(rel);
        continue;
      }
      const src = fs.readFileSync(abs, 'utf8');
      const headerMatch = src.match(LEADING_HEADER_RE);
      if (!headerMatch) {
        missingHeaders.push(rel);
        continue;
      }
      // Strip every {# ... #} comment (preserving newlines for accurate line numbers) and forbid {{ / {%
      const withoutComments = src.replace(/\{#[\s\S]*?#\}/g, (match) => match.replace(/[^\n]/g, ' '));
      for (const m of withoutComments.matchAll(/\{\{|\{%/g)) {
        const line = lineNumberAt(withoutComments, m.index);
        unexpectedOpeners.push(`${rel}:${line} contains Nunjucks tag opener "${m[0]}" in comment-only static partial`);
      }
    }

    expect(missingFiles).toEqual([]);
    expect(missingHeaders).toEqual([]);
    expect(unexpectedOpeners).toEqual([]);

    // Anti-drift: every headered tag-free or comment-only partial under template/ must be registered
    const registeredTagFree = new Set(TAG_FREE_PARTIALS);
    const registeredCommentOnly = new Set(COMMENT_ONLY_PARTIALS);
    const unregisteredTagFree = [];
    const unregisteredCommentOnly = [];

    for (const abs of walkNjk(TEMPLATE_ROOT)) {
      const rel = toPosixRel(abs);
      const src = fs.readFileSync(abs, 'utf8');
      const headerMatch = src.match(LEADING_HEADER_RE);
      if (!headerMatch) continue;
      const body = src.slice(headerMatch[0].length);
      if (!/\{\{|\{%|\{#/.test(body)) {
        if (!registeredTagFree.has(rel)) unregisteredTagFree.push(rel);
      } else {
        const withoutComments = src.replace(/\{#[\s\S]*?#\}/g, '');
        if (!/\{\{|\{%/.test(withoutComments) && !registeredCommentOnly.has(rel)) {
          unregisteredCommentOnly.push(rel);
        }
      }
    }

    expect(unregisteredTagFree).toEqual([]);
    expect(unregisteredCommentOnly).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Guard 1 — Reverse reachability (Design II / Decision 4 / TG-2)
  // ---------------------------------------------------------------------------
  test('every tracked file under template/ is reachable from live code or include directives', () => {
    const trackedOut = execFileSync('git', ['ls-files', '-z', 'template'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const tracked = trackedOut.split('\0').filter(Boolean).sort();
    const trackedSet = new Set(tracked);

    const visited = new Set();
    const queue = [];
    const enqueue = (rel) => {
      if (trackedSet.has(rel) && !visited.has(rel)) {
        visited.add(rel);
        queue.push(rel);
      }
    };

    // True directory-walk and dynamic-block roots ONLY; every partial under src/cli/, build/,
    // play/, macros/, workflow/, rust/src/bin/cli/, rust/src/lib/, call_bin/, and flow_engine/
    // must be proven reachable strictly via {% include/import/from %} directives.
    const LIVE_TREE_ROOTS = [
      'template/deploy/to-docker/',
      'template/deploy/to-rust/',
      'template/fnet/core/',
      'template/fnet/project/',
      'template/fnode/project/',
      'template/window/',
      // Whole blocks/ folders are dynamic-dispatch roots, so a dead block passes here;
      // scripts/verify-templates-baseline.mjs --coverage closes that hole by flagging unrendered blocks.
      'template/fnet/bun/src/default/blocks/',
      'template/fnet/rust/src/flows/blocks/',
    ];
    const LIVE_FILE_ROOTS = [
      'template/icon.svg',
      'template/schemas/to-npm.yaml',
      'template/common/args-reader.js',
      'template/common/args-yargs.js',
      'template/common/lines.js',
      'template/common/ask.js.njk',
      'template/common/call-bin.js.njk',
      'template/common/end-tree.js',
      'template/common/pipeline.js.njk',
      'template/common/readme.md.njk',
      'template/common/secrets.js.njk',
      'template/deploy/to-docker/.gitignore.njk',
      'template/fnet/bun/play/index.js.njk',
      'template/fnet/bun/src/app/index.js.njk',
      'template/fnet/bun/src/default/call-api.js',
      'template/fnet/bun/src/default/engine.js.njk',
      'template/fnet/bun/src/default/workflow.js.njk',
      'template/fnode/bun/.gitignore.njk',
      'template/fnode/bun/build.js.njk',
      'template/fnode/bun/package.json.njk',
      'template/fnode/bun/tsconfig.json.njk',
      'template/fnode/bun/src/app/index.html.njk',
      'template/fnode/bun/src/app/index.js.njk',
      'template/fnode/bun/src/cli/divert.js.njk',
      'template/fnode/bun/src/cli/index.js.njk',
      'template/fnode/bun/src/cli/mcp_validators.js.njk',
      'template/fnode/bun/src/default/engine.js.njk',
      'template/fnode/bun/src/default/input.args.js.njk',
      'template/fnode/bun/src/default/validate_input.js.njk',
      'template/fnode/bun/src/host/index.js.njk',
      'template/fnode/rust/.gitignore.njk',
      'template/fnode/rust/Cargo.toml.njk',
      'template/fnode/rust/package.json.njk',
      'template/fnode/rust/readme.md.njk',
      'template/fnode/rust/src/lib.rs.njk',
      'template/fnode/rust/src/bin/cli.rs.njk',
      'template/fnet/rust/src/call_bin.rs.njk',
      'template/fnet/rust/src/call_bin/process/root-standalone.rs.njk',
      'template/fnet/rust/src/call_bin/process/root-sync.rs.njk',
      'template/fnet/rust/src/flow_core.rs.njk',
      'template/fnet/rust/src/flow_engine.rs.njk',
      'template/fnet/rust/src/flows/flow.rs.njk',
      'template/fnet/rust/src/flows/mod.rs.njk',
      'template/fnet/rust/src/http_client.rs.njk',
    ];

    for (const rel of tracked) {
      if (LIVE_TREE_ROOTS.some((prefix) => rel.startsWith(prefix))) enqueue(rel);
    }
    for (const rel of LIVE_FILE_ROOTS) enqueue(rel);

    const commentRe = /\{#[\s\S]*?#\}/g;
    const directiveRe = /\{%-?\s*(?:include|import|from)\s+["']([^"']+)["']/g;
    while (queue.length > 0) {
      const rel = queue.shift();
      if (!rel.endsWith('.njk')) continue;
      const abs = path.join(ROOT, rel);
      const src = fs.readFileSync(abs, 'utf8').replace(commentRe, '');
      for (const match of src.matchAll(directiveRe)) {
        const { existing } = resolveDirectiveTargets(abs, match[1]);
        for (const resolved of existing) enqueue(toPosixRel(resolved));
      }
    }

    const deadFiles = tracked.filter((rel) => !visited.has(rel));
    expect(deadFiles).toEqual([]);
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Guard 2 — Byte-identical duplicate ratchet (Design II / Decision 4 / TG-3)
  // ---------------------------------------------------------------------------
  test('byte-identical template duplicates stay on a strictly shrinking allowlist', () => {
    const INTENTIONAL_EQUAL_BLOCKS = new Set([]);

    const ALLOWED_DUPLICATE_GROUPS = [];

    const tracked = execFileSync('git', ['ls-files', '-z', 'template'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)
      .sort();

    const byHash = new Map();
    for (const rel of tracked) {
      if (INTENTIONAL_EQUAL_BLOCKS.has(rel)) continue;
      const hash = Bun.hash(fs.readFileSync(path.join(ROOT, rel))).toString(16);
      if (!byHash.has(hash)) byHash.set(hash, []);
      byHash.get(hash).push(rel);
    }

    const actual = [...byHash.values()]
      .filter((group) => group.length > 1)
      .map((group) => group.sort().join('|'))
      .sort();

    expect(actual).toEqual([...ALLOWED_DUPLICATE_GROUPS].sort());
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Guard 3 — Decision-boundary ratchet (Design II / Decision 4 / TG-4, TG-5)
  // ---------------------------------------------------------------------------
  test('template .features reads and {% set %} tags only shrink per subtree (Rust {% set %} locked at 0)', () => {
    const FEATURE_READ_CEILINGS = {};
    const SET_TAG_CEILINGS = {};

    const bucketOf = (rel) => {
      if (rel.startsWith('template/fnet/bun/src/default/blocks/')) return 'fnet/bun/blocks';
      if (rel.startsWith('template/fnet/bun/src/default/macros/')) return 'fnet/bun/macros';
      if (rel.startsWith('template/fnet/bun/src/default/types/')) return 'fnet/bun/types';
      if (rel.startsWith('template/fnet/bun/src/default/')) return 'fnet/bun/default-other';
      if (rel.startsWith('template/fnet/bun/src/cli/')) return 'fnet/bun/cli';
      if (rel.startsWith('template/fnet/bun/src/app/')) return 'fnet/bun/app';
      if (rel.startsWith('template/fnet/bun/build/')) return 'fnet/bun/build';
      if (rel.startsWith('template/fnet/bun/play/')) return 'fnet/bun/play';
      if (rel.startsWith('template/fnet/bun/')) return 'fnet/bun/root';
      if (rel.startsWith('template/fnode/bun/src/default/')) return 'fnode/bun/default';
      if (rel.startsWith('template/fnode/bun/src/cli/')) return 'fnode/bun/cli';
      if (rel.startsWith('template/fnode/bun/src/app/')) return 'fnode/bun/app';
      if (rel.startsWith('template/fnode/bun/src/host/')) return 'fnode/bun/host';
      if (rel.startsWith('template/fnode/bun/build/')) return 'fnode/bun/build';
      if (rel.startsWith('template/fnode/bun/')) return 'fnode/bun/root';
      if (rel.startsWith('template/deploy/to-docker/')) return 'deploy/to-docker';
      if (rel.startsWith('template/fnode/rust/')) return 'fnode/rust';
      if (rel.startsWith('template/fnet/rust/')) return 'fnet/rust';
      return 'other';
    };

    const featActual = {};
    const setActual = {};
    const commentRe = /\{#[\s\S]*?#\}/g;
    for (const abs of walkNjk(TEMPLATE_ROOT)) {
      const rel = toPosixRel(abs);
      const src = fs.readFileSync(abs, 'utf8').replace(commentRe, '');
      const b = bucketOf(rel);
      const fc = (src.match(/\.features\b/g) || []).length;
      const sc = (src.match(/\{%-?\s*set\s+[a-zA-Z0-9_]+/g) || []).length;
      if (fc > 0) featActual[b] = (featActual[b] || 0) + fc;
      if (sc > 0) setActual[b] = (setActual[b] || 0) + sc;
    }

    expect(setActual['fnode/rust'] || 0).toBe(0);
    expect(setActual['fnet/rust'] || 0).toBe(0);

    const violations = [];
    for (const [b, count] of Object.entries(featActual)) {
      const ceiling = FEATURE_READ_CEILINGS[b] ?? 0;
      if (count > ceiling) violations.push(`.features reads in ${b}: ${count} > ceiling ${ceiling}`);
    }
    for (const [b, count] of Object.entries(setActual)) {
      const ceiling = SET_TAG_CEILINGS[b] ?? 0;
      if (count > ceiling) violations.push(`{% set %} in ${b}: ${count} > ceiling ${ceiling}`);
    }
    expect(violations).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Guard 4 — Overlay collision guard (Design II / D4)
  // ---------------------------------------------------------------------------
  test('overlay collisions between fnode/<rt>/ and fnet/<rt>/ must be explicitly allowlisted with a reason', () => {
    const ALLOWED_OVERLAY_COLLISIONS = {
      bun: {
        'src/app/index.js.njk': 'permanent: flow mounts Engine; node wraps React host',
        'src/cli/v2/core/imports.njk': 'permanent: flow imports Engine/offeredEntries/ask; node imports Node/Secrets',
        'src/cli/v2/core/invoke.njk': 'permanent: flow invokes Engine/runExtended; node invokes Node',
        'src/cli/v2/modes/mcp/tool-handlers.njk': 'permanent: flow tools + Sdk1Engine + flow error wording vs node Node + node error wording',
        'src/cli/v2/modes/mcp/v2/imports.njk': 'permanent: flow imports ResourceTemplate/UriTemplate/ProtocolError/inputRequired',
        'src/cli/v2/modes/mcp/v2/register.njk': 'permanent: flow registers tools/resources/prompts/completions/subscriptions vs node single tool',
        'src/cli/v2/modes/mcp/v2/tools.njk': 'permanent: flow includes questions/resources/prompts/completions vs node single project tool',
        'src/default/engine.js.njk': 'permanent: flow engine vs node entry wrapper',
      },
      rust: {},
    };

    const tracked = execFileSync('git', ['ls-files', '-z', 'template'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);

    for (const rt of ['bun', 'rust']) {
      const nodeSet = new Set(
        tracked.filter((r) => r.startsWith(`template/fnode/${rt}/`)).map((r) => r.slice(`template/fnode/${rt}/`.length))
      );
      const flowSet = new Set(
        tracked.filter((r) => r.startsWith(`template/fnet/${rt}/`)).map((r) => r.slice(`template/fnet/${rt}/`.length))
      );
      const actual = [...nodeSet].filter((rel) => flowSet.has(rel)).sort();
      const allowed = Object.keys(ALLOWED_OVERLAY_COLLISIONS[rt]).sort();
      for (const [k, reason] of Object.entries(ALLOWED_OVERLAY_COLLISIONS[rt])) {
        expect(typeof reason === 'string' && reason.trim().length > 0, `Missing reason for ${rt}:${k}`).toBe(true);
      }
      expect(actual).toEqual(allowed);
    }
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Guard 5 — Released npm tarball parity (every tracked template/ file packs)
  // ---------------------------------------------------------------------------
  test('every tracked file under template/ is included in npm pack --dry-run --json', () => {
    const tracked = execFileSync('git', ['ls-files', '-z', 'template'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean)
      .sort();
    expect(tracked.length).toBeGreaterThan(100);

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const raw = execFileSync(npmCmd, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    const parsed = JSON.parse(raw);
    const packed = new Set((parsed?.[0]?.files || []).map((f) => f.path));
    const missingFromTarball = tracked.filter((rel) => !packed.has(rel));
    expect(missingFromTarball).toEqual([]);
  }, 30_000);

  // ---------------------------------------------------------------------------
  // Guard 6 — fnode templates may only include fnet-only files behind an allowlisted guard
  // ---------------------------------------------------------------------------
  test('fnode templates do not include fnet-only partials unless allowlisted with their guard flag', () => {
    const FNODE_FLOW_ONLY_INCLUDES = {
      'template/fnode/bun/src/cli/v2/index.js.njk -> ./modes/a2a/imports.njk': 'cliView.a2aEnabled',
      'template/fnode/bun/src/cli/v2/index.js.njk -> ./modes/a2a/index.njk': 'cliView.a2aEnabled',
      'template/fnode/bun/src/cli/v2/index.js.njk -> ./modes/app/index.njk': 'cliView.appEnabled',
      'template/fnode/bun/src/cli/v2/modes/mcp/v2/index.njk -> ./subscriptions.njk': 'mcpView.subscriptions',
      'template/fnode/rust/src/bin/cli.rs.njk -> ./cli/modes/a2a/index.rs.njk': 'rust.a2aEnabled',
      'template/fnode/rust/src/bin/cli.rs.njk -> ./cli/modes/app/index.rs.njk': 'rust.appEnabled',
      'template/fnode/rust/src/bin/cli/core/args/index.rs.njk -> ../../modes/app/args.rs.njk': 'rust.appEnabled',
    };
    const commentRe = /\{#[\s\S]*?#\}/g;
    const directiveRe = /\{%-?\s*(?:include|import|from)\s+["']([^"']+)["']/g;
    const found = {};

    for (const rt of ['bun', 'rust']) {
      const fnodeRoot = path.join(TEMPLATE_ROOT, 'fnode', rt);
      if (!fs.existsSync(fnodeRoot)) continue;
      for (const file of walkNjk(fnodeRoot)) {
        const rawSrc = fs.readFileSync(file, 'utf8');
        const src = rawSrc.replace(commentRe, (m) => m.replace(/[^\n]/g, ' '));
        const relSource = toPosixRel(file);
        for (const match of src.matchAll(directiveRe)) {
          const target = match[1];
          // Check strict ownRoot (fnode/<rt>) ONLY — never fall back to fnet/<rt>.
          const candidate = (target.startsWith('./') || target.startsWith('../'))
            ? path.resolve(path.dirname(file), target)
            : (fs.existsSync(path.resolve(path.dirname(file), target))
                ? path.resolve(path.dirname(file), target)
                : path.resolve(fnodeRoot, target));
          if (fs.existsSync(candidate)) continue;
          const key = `${relSource} -> ${target}`;
          const prefix = src.slice(0, match.index);
          const stack = [];
          for (const tok of prefix.matchAll(/\{%-?\s*(if|elif|else|endif)(?:\s+([\s\S]*?))?\s*-?%\}/g)) {
            const kw = tok[1];
            const expr = (tok[2] || '').trim();
            if (kw === 'if') stack.push(expr);
            else if (kw === 'elif') stack[stack.length - 1] = expr;
            else if (kw === 'else') stack[stack.length - 1] = `else(${stack[stack.length - 1] || ''})`;
            else if (kw === 'endif') stack.pop();
          }
          found[key] = stack.join(' && ');
        }
      }
    }

    expect(Object.keys(found).sort()).toEqual(Object.keys(FNODE_FLOW_ONLY_INCLUDES).sort());
    for (const [key, expectedGuard] of Object.entries(FNODE_FLOW_ONLY_INCLUDES)) {
      expect(found[key], `${key} enclosing {% if %} must guard with ${expectedGuard}`).toContain(expectedGuard);
    }
  });
});
