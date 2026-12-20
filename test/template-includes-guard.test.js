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
  'template/common/call-bin/process/coordinator/signals.js.njk',
  'template/common/call-bin/process/coordinator/termination.js.njk',
  'template/common/call-bin/process/live-tracker.js.njk',
  'template/common/call-bin/process/platform.js.njk',
  'template/common/call-bin/process/reconcile.js.njk',
  'template/common/call-bin/process/snapshot.js.njk',
  'template/common/call-bin/sha-cache.js.njk',
  'template/common/call-bin/state.js.njk',
  'template/common/call-bin/test-internals.js.njk',
  'template/common/pipeline.js.njk',
  'template/fnet/bun/build/cjs-import-meta.js.njk',
  'template/fnet/bun/build/css-plugin.js.njk',
  'template/fnet/bun/play/core/bootstrap.njk',
  'template/fnet/bun/play/core/header.njk',
  'template/fnet/bun/play/core/secrets.njk',
  'template/fnet/bun/play/core/utils.njk',
  'template/fnet/bun/play/entries/a2a.njk',
  'template/fnet/bun/play/entries/app-library.njk',
  'template/fnet/bun/play/entries/host/steps.njk',
  'template/fnet/bun/play/entries/host/wait-ask.njk',
  'template/fnet/bun/play/entries/mcp/sessions.njk',
  'template/fnet/bun/play/entries/mcp/steps.njk',
  'template/fnet/bun/play/entries/program.njk',
  'template/fnet/bun/src/cli/v2/core/args-parser.njk',
  'template/fnet/bun/src/cli/v2/core/json-depth.njk',
  'template/fnet/bun/src/cli/v2/modes/a2a/task-store.njk',
  'template/fnet/bun/src/cli/v2/modes/error-facts.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/transport-stdio.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/v2/imports.njk',
  'template/fnet/bun/src/cli/v2/modes/mcp/v2/stdio-guard.njk',
  'template/fnet/bun/src/cli/v2/modes/pipeline/imports.njk',
  'template/fnet/bun/src/cli/v2/modes/websocket/imports.njk',
  'template/fnet/rust/src/call_bin/call/resolve.rs.njk',
  'template/fnet/rust/src/call_bin/call/value-type.rs.njk',
  'template/fnet/rust/src/call_bin/process/coordinator/lifecycle.rs.njk',
  'template/fnet/rust/src/call_bin/process/coordinator/signals.rs.njk',
  'template/fnet/rust/src/call_bin/process/coordinator/termination.rs.njk',
  'template/fnet/rust/src/call_bin/process/platform.rs.njk',
  'template/fnet/rust/src/call_bin/process/reconcile.rs.njk',
  'template/fnet/rust/src/call_bin/process/snapshot.rs.njk',
  'template/fnet/rust/src/call_bin/process/spawn-helpers.rs.njk',
  'template/fnet/rust/src/call_bin/process/types.rs.njk',
  'template/fnet/rust/src/call_bin/shell/builtins.rs.njk',
  'template/fnet/rust/src/call_bin/shell/concurrency.rs.njk',
  'template/fnet/rust/src/call_bin/shell/dispatch-expr.rs.njk',
  'template/fnet/rust/src/call_bin/shell/dispatch-keyword.rs.njk',
  'template/fnet/rust/src/call_bin/shell/dispatch.rs.njk',
  'template/fnet/rust/src/call_bin/shell/retry.rs.njk',
  'template/fnet/rust/src/call_bin/shell/run-one.rs.njk',
  'template/fnet/rust/src/call_bin/shell/run.rs.njk',
  'template/fnet/rust/src/call_bin/shell/script.rs.njk',
  'template/fnet/rust/src/call_bin/shell/state.rs.njk',
  'template/fnet/rust/src/call_bin/shell/templates.rs.njk',
  'template/fnet/rust/src/call_bin/shell/validate.rs.njk',
  'template/fnet/rust/src/call_bin/shell/when.rs.njk',
  'template/fnet/rust/src/flow_engine/cancel-token.rs.njk',
  'template/fnet/rust/src/flow_engine/detached.rs.njk',
  'template/fnet/rust/src/flow_engine/path.rs.njk',
  'template/fnet/rust/src/flow_engine/print-step-timestamp.rs.njk',
  'template/fnet/rust/src/flow_engine/rust-adapters.rs.njk',
  'template/fnet/rust/src/flow_engine/signals-parallel.rs.njk',
  'template/fnet/rust/src/flow_engine/signals.rs.njk',
  'template/fnet/rust/src/flow_engine/state.rs.njk',
  'template/fnet/rust/src/flow_engine/step-ops.rs.njk',
  'template/fnet/rust/src/flow_engine/unwind.rs.njk',
  'template/fnet/rust/src/http_client.rs.njk',
  'template/fnode/bun/build/cjs-import-meta.js.njk',
  'template/fnode/bun/build/css-plugin.js.njk',
  'template/fnode/bun/src/cli/v2/core/args-parser.njk',
  'template/fnode/bun/src/cli/v2/core/json-depth.njk',
  'template/fnode/bun/src/cli/v2/modes/default/extend.njk',
  'template/fnode/bun/src/cli/v2/modes/default/standard.njk',
  'template/fnode/bun/src/cli/v2/modes/error-facts.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/transport-stdio.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/imports.njk',
  'template/fnode/bun/src/cli/v2/modes/mcp/v2/stdio-guard.njk',
  'template/fnode/bun/src/cli/v2/modes/pipeline/imports.njk',
  'template/fnode/bun/src/cli/v2/modes/pipeline/index.njk',
  'template/fnode/bun/src/cli/v2/modes/websocket/imports.njk',
  'template/fnode/rust/src/bin/cli/core/args/raw-opt.rs.njk',
  'template/fnode/rust/src/bin/cli/core/output.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/response.rs.njk',
  'template/fnode/rust/src/bin/cli/core/server/stderr.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/formats.rs.njk',
  'template/fnode/rust/src/bin/cli/core/validate/validator.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/call/json-tokens.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/http/handler.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/http/run.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/args.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/completions/handler.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/completions/server-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-prompts/handlers.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-prompts/messages.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-prompts/server-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-resources/contents.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/flow-resources/server-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/jsonrpc.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/oversized-id.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/project-resources-methods.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/mcp/schema.rs.njk',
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
  'template/fnode/rust/src/bin/cli/modes/webhook/handler.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/webhook/run.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/webhook/signature.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/args.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/handler.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/run.rs.njk',
  'template/fnode/rust/src/bin/cli/modes/websocket/stream.rs.njk',
  'template/fnode/rust/src/lib/errors.rs.njk',
  'template/fnode/rust/src/lib/js-json.rs.njk',
  'template/fnode/rust/src/lib/secrets/context.rs.njk',
  'template/fnode/rust/src/lib/secrets/yaml-lookup.rs.njk',
  'template/fnode/rust/src/lib/secrets/yaml-model.rs.njk',
];

/**
 * Static partials that intentionally contain inner `{# ... #}` template comments (stripped
 * from emitted code) but zero `{{` or `{%` tags. Guarded against accidental `{{` or `{%`.
 */
const COMMENT_ONLY_PARTIALS = [
  'template/fnet/bun/src/cli/v2/modes/http/imports.njk',
  'template/fnet/bun/src/cli/v2/modes/webhook/imports.njk',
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
 * Resolves a Nunjucks include/import/from target from `sourceFile`:
 * - Relative (`./`, `../`): resolved from `path.dirname(sourceFile)`.
 * - Root-relative (used by Bun templates via `nunjucks.configure(templateDir)`):
 *   resolved from the runtime root (`template/<kind>/<runtime>`).
 */
function resolveDirectiveTarget(sourceFile, target) {
  if (target.startsWith('./') || target.startsWith('../')) {
    return path.resolve(path.dirname(sourceFile), target);
  }
  const sibling = path.resolve(path.dirname(sourceFile), target);
  if (fs.existsSync(sibling)) return sibling;
  const rel = toPosixRel(sourceFile);
  const parts = rel.split('/');
  const runtimeRoot = path.join(ROOT, ...parts.slice(0, 3));
  return path.resolve(runtimeRoot, target);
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
        const resolved = resolveDirectiveTarget(file, rawTarget);
        const relSource = toPosixRel(file);
        const relTarget = toPosixRel(resolved);

        if (!resolved.startsWith(TEMPLATE_ROOT + path.sep)) {
          escaped.push(`${relSource} -> ${rawTarget} (${relTarget})`);
          continue;
        }
        if (!fs.existsSync(resolved)) {
          missing.push(`${relSource} -> ${rawTarget} (${relTarget})`);
          continue;
        }
        referencedTargets.add(relTarget);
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
});
