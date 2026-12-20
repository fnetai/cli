/**
 * Loader, strict validator, and evaluator for `conformance/deviations.yml`.
 *
 * Rules (#451):
 * - Only `golden_override`, anchored `regex`, and anchored `normalize` are allowed.
 * - No blanket `ignore` (and no unanchored or catch-all `^.*$` / `^[\s\S]*$` regexes).
 * - Every entry is scoped to one `(target, runtime, stream)` and must reference `#423` P3 or an issue.
 * - Stale deviations (where the runtime already matches the canonical golden byte-for-byte) fail CI.
 */
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_STREAMS = new Set(['stdout', 'stderr', 'http.body', 'mcp.response']);
const ALLOWED_KEYS = new Set([
  'target',
  'runtime',
  'stream',
  'ref',
  'reason',
  'golden_override',
  'regex',
  'normalize',
]);
const BLANKET_REGEXES = new Set([
  '^.*$',
  '^.+$',
  '^[\\s\\S]*$',
  '^[\\s\\S]+$',
  '^(.|\\n)*$',
  '^(.|\\n)+$',
]);

function assertAnchoredRegex(pattern, ctx) {
  if (typeof pattern !== 'string' || !pattern.startsWith('^') || !pattern.endsWith('$')) {
    throw new Error(`${ctx}: regex must be anchored (^...$), got ${JSON.stringify(pattern)}`);
  }
  if (BLANKET_REGEXES.has(pattern.trim())) {
    throw new Error(`${ctx}: blanket catch-all regex ${JSON.stringify(pattern)} is not allowed`);
  }
  try {
    new RegExp(pattern, 's');
  } catch (err) {
    throw new Error(`${ctx}: invalid regex ${JSON.stringify(pattern)}: ${err.message}`);
  }
}

export function loadDeviations(conformanceDir) {
  const filePath = path.join(conformanceDir, 'deviations.yml');
  if (!fs.existsSync(filePath)) {
    return { entries: [], byKey: new Map() };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = Bun.YAML.parse(raw);
  const list = parsed?.deviations ?? [];
  if (!Array.isArray(list)) {
    throw new Error(`conformance/deviations.yml: "deviations" must be a list`);
  }

  const byKey = new Map();
  const entries = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const ctx = `conformance/deviations.yml[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${ctx}: entry must be a mapping`);
    }
    for (const k of Object.keys(entry)) {
      if (!ALLOWED_KEYS.has(k)) {
        throw new Error(`${ctx}: unknown or forbidden key "${k}" (no blanket ignore allowed)`);
      }
    }
    const { target, runtime, stream, ref, reason, golden_override, regex, normalize } = entry;
    if (typeof target !== 'string' || target.split('/').length !== 3) {
      throw new Error(`${ctx}: target must be "<area>/<case>/<run-id>", got ${JSON.stringify(target)}`);
    }
    if (typeof runtime !== 'string' || !runtime.trim()) {
      throw new Error(`${ctx}: runtime is required`);
    }
    if (!ALLOWED_STREAMS.has(stream)) {
      throw new Error(`${ctx}: stream must be one of ${[...ALLOWED_STREAMS].join(', ')}`);
    }
    if (typeof ref !== 'string' || !/#\d+/.test(ref)) {
      throw new Error(`${ctx}: ref must reference an issue (e.g. fnetai/cli#423 P3)`);
    }
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new Error(`${ctx}: reason is required`);
    }

    const matchModes = [
      golden_override !== undefined,
      regex !== undefined,
      normalize !== undefined,
    ].filter(Boolean).length;
    if (matchModes !== 1) {
      throw new Error(`${ctx}: specify exactly one of golden_override, regex, or normalize`);
    }

    let resolvedOverridePath = null;
    if (golden_override !== undefined) {
      if (typeof golden_override !== 'string' || !golden_override.trim()) {
        throw new Error(`${ctx}: golden_override must be a non-empty relative path`);
      }
      resolvedOverridePath = path.resolve(conformanceDir, golden_override);
      if (!resolvedOverridePath.startsWith(path.resolve(conformanceDir) + path.sep)) {
        throw new Error(`${ctx}: golden_override escapes conformance/`);
      }
      if (!fs.existsSync(resolvedOverridePath)) {
        throw new Error(`${ctx}: golden_override file does not exist: ${golden_override}`);
      }
    }

    if (regex !== undefined) {
      assertAnchoredRegex(regex, ctx);
    }

    if (normalize !== undefined) {
      if (!normalize || typeof normalize !== 'object' || typeof normalize.regex !== 'string' || typeof normalize.replace !== 'string') {
        throw new Error(`${ctx}: normalize requires { regex, replace } strings`);
      }
      assertAnchoredRegex(normalize.regex, `${ctx}.normalize`);
    }

    const key = `${target}::${runtime}::${stream}`;
    if (byKey.has(key)) {
      throw new Error(`${ctx}: duplicate deviation entry for ${key}`);
    }
    const normalizedEntry = {
      ...entry,
      key,
      resolvedOverridePath,
    };
    entries.push(normalizedEntry);
    byKey.set(key, normalizedEntry);
  }

  return { entries, byKey };
}

export function evaluateStream({ target, runtime, stream, canonicalBuf, actualBuf, deviation }) {
  if (!deviation) {
    if (actualBuf.equals(canonicalBuf)) {
      return { ok: true, deviated: false };
    }
    return { ok: false, deviated: false, expectedBuf: canonicalBuf };
  }

  if (deviation.normalize) {
    const actualText = actualBuf.toString('utf8');
    const canonicalText = canonicalBuf.toString('utf8');
    const reCheck = new RegExp(deviation.normalize.regex, 'm');
    if (!reCheck.test(actualText) && !reCheck.test(canonicalText)) {
      return {
        ok: false,
        stale: true,
        message: `Stale normalize deviation for ${target} (${runtime} ${stream}): pattern matched neither actual nor canonical golden — remove this entry from conformance/deviations.yml`,
      };
    }
    const re = new RegExp(deviation.normalize.regex, 'gm');
    const normActual = Buffer.from(actualText.replace(re, deviation.normalize.replace), 'utf8');
    const normCanonical = Buffer.from(canonicalText.replace(re, deviation.normalize.replace), 'utf8');
    if (normActual.equals(normCanonical)) {
      return { ok: true, deviated: true };
    }
    return {
      ok: false,
      deviated: true,
      expectedBuf: normCanonical,
      actualForDiff: normActual,
      message: `Normalized ${stream} mismatch (deviation ${deviation.ref})`,
    };
  }

  // Stale-deviation guard: if runtime already matches canonical golden byte-for-byte, fail!
  if (actualBuf.equals(canonicalBuf)) {
    return {
      ok: false,
      stale: true,
      message: `Stale deviation for ${target} (${runtime} ${stream}): output now matches canonical golden byte-for-byte — remove this entry from conformance/deviations.yml`,
    };
  }

  if (deviation.resolvedOverridePath) {
    const overrideBuf = fs.readFileSync(deviation.resolvedOverridePath);
    if (actualBuf.equals(overrideBuf)) {
      return { ok: true, deviated: true };
    }
    return { ok: false, deviated: true, expectedBuf: overrideBuf };
  }

  if (deviation.regex) {
    const re = new RegExp(deviation.regex, 's');
    const actualText = actualBuf.toString('utf8');
    if (re.test(actualText)) {
      return { ok: true, deviated: true };
    }
    return {
      ok: false,
      deviated: true,
      message: `${stream} did not match deviation regex ${JSON.stringify(deviation.regex)} (${deviation.ref})\n    + actual: ${JSON.stringify(actualText)}`,
    };
  }

  return { ok: false, deviated: false, expectedBuf: canonicalBuf };
}
