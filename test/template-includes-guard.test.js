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
  'template/fnet/rust/src/call_bin/process/end-tree.rs.njk',
  'template/fnet/rust/src/call_bin/process/machine.rs.njk',
  'template/fnet/rust/src/call_bin/process/program.rs.njk',
  'template/fnet/rust/src/call_bin/process/root-sync.rs.njk',
  'template/fnet/rust/src/call_bin/process/speaking.rs.njk',
  'template/fnet/rust/src/call_bin/process/step-program.rs.njk',
  'template/fnet/rust/src/call_bin/process/tree.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/bindings.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/descendants.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/ending.rs.njk',
  'template/fnet/rust/src/call_bin/process/windows/jobs.rs.njk',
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
      // Whole blocks/ folders are dynamic-dispatch roots, so a dead block passes here;
      // scripts/verify-templates-baseline.mjs --coverage closes that hole by flagging unrendered blocks.
      'template/fnet/bun/src/default/blocks/',
      'template/fnet/rust/src/flows/blocks/',
    ];
    const LIVE_FILE_ROOTS = [
      'template/icon.svg',
      'template/schemas/to-npm.yaml',
      'template/common/ask.js.njk',
      'template/common/call-bin.js.njk',
      'template/common/end-tree.js',
      'template/common/pipeline.js.njk',
      'template/common/secrets.js.njk',
      'template/fnet/bun/.gitignore.njk',
      'template/fnet/bun/build.js.njk',
      'template/fnet/bun/package.json.njk',
      'template/fnet/bun/readme.md.njk',
      'template/fnet/bun/tsconfig.json.njk',
      'template/fnet/bun/play/index.js.njk',
      'template/fnet/bun/src/app/index.html.njk',
      'template/fnet/bun/src/app/index.js.njk',
      'template/fnet/bun/src/cli/divert.js.njk',
      'template/fnet/bun/src/cli/index.js.njk',
      'template/fnet/bun/src/default/engine.js.njk',
      'template/fnet/bun/src/default/input.args.js.njk',
      'template/fnet/bun/src/default/workflow.js.njk',
      'template/fnode/bun/.gitignore.njk',
      'template/fnode/bun/build.js.njk',
      'template/fnode/bun/package.json.njk',
      'template/fnode/bun/readme.md.njk',
      'template/fnode/bun/tsconfig.json.njk',
      'template/fnode/bun/src/app/index.html.njk',
      'template/fnode/bun/src/app/index.js.njk',
      'template/fnode/bun/src/cli/divert.js.njk',
      'template/fnode/bun/src/cli/index.js.njk',
      'template/fnode/bun/src/default/engine.js.njk',
      'template/fnode/bun/src/default/input.args.js.njk',
      'template/fnode/bun/src/host/index.js.njk',
      'template/fnode/rust/.gitignore.njk',
      'template/fnode/rust/Cargo.toml.njk',
      'template/fnode/rust/package.json.njk',
      'template/fnode/rust/readme.md.njk',
      'template/fnode/rust/src/lib.rs.njk',
      'template/fnode/rust/src/bin/cli.rs.njk',
      'template/fnet/rust/readme.md.njk',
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
    // Exempt per Decision 1: four simple block templates equal by chance; each describes one step kind.
    const INTENTIONAL_EQUAL_BLOCKS = new Set([
      'template/fnet/bun/src/default/blocks/assign.js.njk',
      'template/fnet/bun/src/default/blocks/modules.js.njk',
      'template/fnet/bun/src/default/blocks/next.js.njk',
      'template/fnet/bun/src/default/blocks/signal.js.njk',
    ]);

    const ALLOWED_DUPLICATE_GROUPS = [
      'template/deploy/to-docker/aws/.gitignore|template/deploy/to-docker/docker/.gitignore|template/deploy/to-docker/gcloud/.gitignore|template/deploy/to-docker/podman/.gitignore',
      'template/fnet/bun/.gitignore.njk|template/fnode/bun/.gitignore.njk',
      'template/fnet/bun/build.js.njk|template/fnode/bun/build.js.njk',
      'template/fnet/bun/build/cjs-import-meta.js.njk|template/fnode/bun/build/cjs-import-meta.js.njk',
      'template/fnet/bun/build/copy-targets.js.njk|template/fnode/bun/build/copy-targets.js.njk',
      'template/fnet/bun/build/css-plugin.js.njk|template/fnode/bun/build/css-plugin.js.njk',
      'template/fnet/bun/build/dts-types.js.njk|template/fnode/bun/build/dts-types.js.njk',
      'template/fnet/bun/build/main.js.njk|template/fnode/bun/build/main.js.njk',
      'template/fnet/bun/readme.md.njk|template/fnet/rust/readme.md.njk|template/fnode/bun/readme.md.njk',
      'template/fnet/bun/src/cli/divert.js.njk|template/fnode/bun/src/cli/divert.js.njk',
      'template/fnet/bun/src/cli/index.js.njk|template/fnode/bun/src/cli/index.js.njk',
      'template/fnet/bun/src/cli/v2/core/args-parser.njk|template/fnode/bun/src/cli/v2/core/args-parser.njk',
      'template/fnet/bun/src/cli/v2/core/json-depth.njk|template/fnode/bun/src/cli/v2/core/json-depth.njk',
      'template/fnet/bun/src/cli/v2/core/run-wrapper.njk|template/fnode/bun/src/cli/v2/core/run-wrapper.njk',
      'template/fnet/bun/src/cli/v2/modes/error-facts.njk|template/fnode/bun/src/cli/v2/modes/error-facts.njk',
      'template/fnet/bun/src/cli/v2/modes/http/imports.njk|template/fnode/bun/src/cli/v2/modes/http/imports.njk',
      'template/fnet/bun/src/cli/v2/modes/http/index.njk|template/fnode/bun/src/cli/v2/modes/http/index.njk',
      'template/fnet/bun/src/cli/v2/modes/mcp/imports.njk|template/fnode/bun/src/cli/v2/modes/mcp/imports.njk',
      'template/fnet/bun/src/cli/v2/modes/mcp/index.njk|template/fnode/bun/src/cli/v2/modes/mcp/index.njk',
      'template/fnet/bun/src/cli/v2/modes/mcp/server-setup.njk|template/fnode/bun/src/cli/v2/modes/mcp/server-setup.njk',
      'template/fnet/bun/src/cli/v2/modes/mcp/v2/stdio-guard.njk|template/fnode/bun/src/cli/v2/modes/mcp/v2/stdio-guard.njk',
      'template/fnet/bun/src/cli/v2/modes/webhook/imports.njk|template/fnode/bun/src/cli/v2/modes/webhook/imports.njk',
      'template/fnet/bun/src/cli/v2/modes/websocket/imports.njk|template/fnode/bun/src/cli/v2/modes/websocket/imports.njk',
      'template/fnet/bun/tsconfig.json.njk|template/fnode/bun/tsconfig.json.njk',
    ];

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
  test('atom.doc.features.* reads and {% set %} tags only shrink per subtree (Rust {% set %} locked at 0)', () => {
    const FEATURE_READ_CEILINGS = {
      'fnet/bun/app': 20,
      'fnet/bun/blocks': 8,
      'fnet/bun/build': 29,
      'fnet/bun/cli': 125,
      'fnet/bun/default-other': 21,
      'fnet/bun/macros': 7,
      'fnet/bun/play': 3,
      'fnet/bun/root': 28,
      'fnode/bun/app': 27,
      'fnode/bun/build': 27,
      'fnode/bun/cli': 55,
      'fnode/bun/default': 10,
      'fnode/bun/host': 4,
      'fnode/bun/root': 27,
    };
    const SET_TAG_CEILINGS = {
      'fnet/bun/blocks': 67,
      'fnet/bun/cli': 2,
      'fnet/bun/default-other': 3,
      'fnet/bun/macros': 3,
      'fnet/bun/root': 5,
      'fnet/bun/types': 6,
      'fnode/bun/cli': 2,
      'fnode/bun/root': 5,
    };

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
    for (const abs of walkNjk(TEMPLATE_ROOT)) {
      const rel = toPosixRel(abs);
      const src = fs.readFileSync(abs, 'utf8');
      const b = bucketOf(rel);
      const fc = (src.match(/atom\.doc\.features\./g) || []).length;
      const sc = (src.match(/\{%-?\s*set\s+[a-zA-Z0-9_]+/g) || []).length;
      if (fc > 0) featActual[b] = (featActual[b] || 0) + fc;
      if (sc > 0) setActual[b] = (setActual[b] || 0) + sc;
    }

    expect(setActual['fnode/rust'] || 0).toBe(0);
    expect(setActual['fnet/rust'] || 0).toBe(0);

    const violations = [];
    for (const [b, count] of Object.entries(featActual)) {
      const ceiling = FEATURE_READ_CEILINGS[b] ?? 0;
      if (count > ceiling) violations.push(`atom.doc.features.* in ${b}: ${count} > ceiling ${ceiling}`);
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
        '.gitignore.njk': 'pending Step 4a unification',
        'build.js.njk': 'pending Step 4a unification',
        'build/build-output.js.njk': 'pending Step 4a unification',
        'build/cjs-import-meta.js.njk': 'pending Step 4a unification',
        'build/copy-targets.js.njk': 'pending Step 4a unification',
        'build/css-plugin.js.njk': 'pending Step 4a unification',
        'build/dts-types.js.njk': 'pending Step 4a unification',
        'build/host-bundle.js.njk': 'pending Step 4a unification',
        'build/main.js.njk': 'pending Step 4a unification',
        'package.json.njk': 'pending Step 4a unification',
        'readme.md.njk': 'pending Step 4a unification',
        'src/app/index.html.njk': 'pending Step 4b unification',
        'src/app/index.js.njk': 'permanent: flow mounts Engine; node wraps React host',
        'src/cli/divert.js.njk': 'pending Step 4c unification',
        'src/cli/index.js.njk': 'pending Step 4c unification',
        'src/cli/v2/core/args-parser.njk': 'pending Step 4c unification',
        'src/cli/v2/core/imports.njk': 'pending Step 4c unification',
        'src/cli/v2/core/json-depth.njk': 'pending Step 4c unification',
        'src/cli/v2/core/run-wrapper.njk': 'pending Step 4c unification',
        'src/cli/v2/index.js.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/call/index.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/default/extend.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/default/standard.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/error-facts.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/http/builtin.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/http/imports.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/http/index.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/mcp/imports.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/index.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/server-setup.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/tool-handlers.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/transport-http.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/transport-stdio.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/v2/imports.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/v2/index.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/v2/register.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/v2/stdio-guard.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/mcp/v2/tools.njk': 'pending Step 4d unification',
        'src/cli/v2/modes/pipeline/imports.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/pipeline/index.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/serves.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/webhook/imports.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/webhook/index.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/websocket/imports.njk': 'pending Step 4c unification',
        'src/cli/v2/modes/websocket/index.njk': 'pending Step 4c unification',
        'src/default/engine.js.njk': 'permanent: flow engine vs node entry wrapper',
        'src/default/input.args.js.njk': 'pending Step 4b unification',
        'tsconfig.json.njk': 'pending Step 4a unification',
      },
      rust: {
        'readme.md.njk': 'pending Step 4a move to template/common/readme.md.njk',
      },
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
});
