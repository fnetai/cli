/**
 * Single-pass CLI argument reader for Flownet Bun programs.
 * Declared flags follow the exact Rust node-graph rules; undeclared flags and
 * schema-less programs match measured yargs-parser 22 behavior via `./args-yargs.js`.
 * Pure JS: zero `process`, zero `console`, zero `eval` / `new Function`.
 */
import {
  isPlainObject,
  isUnsafeKey,
  isYargsNegNumber,
  parseUndeclaredShort,
  parseYargsNumber,
  setUndeclaredPath,
  stripYargsQuotes,
} from './args-yargs.js';
import { formatNameToken } from './lines.js';

function fmtFlag(prefix, key) {
  const tok = formatNameToken(key);
  return tok.quoted ? tok.text : `${prefix}${tok.text}`;
}

const MAX_SAFE_INT_BIG = 9007199254740991n;
const INT_DEC_RE = /^[+-]?\d+$/;
const INT_HEX_RE = /^([+-]?)0[xX]([0-9a-fA-F]+)$/;
const NUM_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

function cloneSafe(v) {
  if (Array.isArray(v)) return v.map(cloneSafe);
  if (!isPlainObject(v)) return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (isUnsafeKey(k)) continue;
    out[k] = cloneSafe(val);
  }
  return out;
}

export function deepMerge(base, override) {
  const out = isPlainObject(base) ? cloneSafe(base) : {};
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (isUnsafeKey(k)) continue;
    out[k] = isPlainObject(out[k]) && isPlainObject(v) ? deepMerge(out[k], v) : cloneSafe(v);
  }
  return out;
}

function kebabToCamel(s) {
  let out = '';
  let upperNext = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '-') {
      upperNext = true;
    } else if (upperNext) {
      out += ch.toUpperCase();
      upperNext = false;
    } else {
      out += ch;
    }
  }
  return out;
}

function camelToKebab(s) {
  let out = '';
  let prevLowerOrDigit = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const isUpper = ch >= 'A' && ch <= 'Z';
    if (isUpper) {
      if (prevLowerOrDigit) out += '-';
      out += ch.toLowerCase();
      prevLowerOrDigit = false;
    } else {
      prevLowerOrDigit = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
      out += ch;
    }
  }
  return out;
}

function matchPropAt(node, segment, exactOnly) {
  for (const p of node.props) {
    if (p.name === segment) return p;
  }
  if (exactOnly) return null;
  let alt;
  if (segment.includes('-')) {
    if (segment.startsWith('-') || segment.endsWith('-') || segment.includes('--')) return null;
    alt = kebabToCamel(segment);
  } else {
    const k = camelToKebab(segment);
    if (!k.includes('-')) return null;
    alt = k;
  }
  if (alt === segment) return null;
  for (const p of node.props) {
    if (p.name === alt) return p;
  }
  return null;
}

function splitRawKey(key) {
  return key.split('.');
}

function hasRefusedSegment(key) {
  return key.split('.').some(isUnsafeKey);
}

function parseTypedInteger(raw) {
  if (!raw) return { ok: false };
  if (INT_DEC_RE.test(raw)) {
    const b = BigInt(raw);
    if (b < -MAX_SAFE_INT_BIG || b > MAX_SAFE_INT_BIG) return { ok: false };
    const n = Number(b);
    return { ok: true, value: n === 0 ? 0 : n };
  }
  const hm = INT_HEX_RE.exec(raw);
  if (hm) {
    const mag = BigInt(`0x${hm[2]}`);
    const b = hm[1] === '-' ? -mag : mag;
    if (b < -MAX_SAFE_INT_BIG || b > MAX_SAFE_INT_BIG) return { ok: false };
    const n = Number(b);
    return { ok: true, value: n === 0 ? 0 : n };
  }
  if (NUM_RE.test(raw)) {
    const f = Number(raw);
    if (Number.isFinite(f) && Number.isSafeInteger(f)) {
      return { ok: true, value: f === 0 ? 0 : f };
    }
  }
  return { ok: false };
}

function parseTypedNumber(raw) {
  const iv = parseTypedInteger(raw);
  if (iv.ok) return iv;
  if (INT_DEC_RE.test(raw) || INT_HEX_RE.test(raw)) return { ok: false };
  if (NUM_RE.test(raw)) {
    const f = Number(raw);
    if (Number.isFinite(f)) return { ok: true, value: f === 0 ? 0 : f };
  }
  return { ok: false };
}

function parseUntypedNode(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (raw.startsWith('{') || raw.startsWith('[') || raw.startsWith('"')) {
    try {
      return cloneSafe(JSON.parse(raw));
    } catch {
      // Fall through as string.
    }
  }
  return parseYargsNumber(raw);
}

function isStrictBoolNode(node) {
  return node.types.length === 1 && node.types[0] === 'boolean' && !node.nullable;
}

function isBoolArrayNode(nodes, node) {
  if (!node.types.includes('array') || node.items === null) return false;
  const item = nodes[node.items];
  return Boolean(item && item.types.includes('boolean'));
}

function allowsBareFlag(nodes, node) {
  if (!node) return true;
  return (node.types.length === 0 && !node.nullable) || node.types.includes('boolean') || isBoolArrayNode(nodes, node);
}

function isBoolItemFlag(nodes, node) {
  return Boolean(node && !node.types.includes('boolean') && isBoolArrayNode(nodes, node));
}

function takesNextToken(nodes, prefix, key, node, next) {
  if (node) {
    const boolScalar = isStrictBoolNode(node);
    const boolArr = isBoolArrayNode(nodes, node);
    if (boolScalar || boolArr) {
      if (next === 'true' || next === 'false' || (boolArr && next.startsWith('['))) return true;
      if (next.startsWith('-')) return false;
      throw new InputError(`${fmtFlag(prefix, key)}: must be true or false`);
    }
    if (node.types.includes('boolean') && !node.types.includes('string') && next.startsWith('-')) {
      return (node.types.includes('integer') && parseTypedInteger(next).ok) ||
        (node.types.includes('number') && parseTypedNumber(next).ok);
    }
  }
  return !next.startsWith('--');
}

function parseOwnTypes(raw, node) {
  const { types, nullable } = node;
  if (types.includes('string')) {
    if (types.includes('integer')) {
      const iv = parseTypedInteger(raw);
      if (iv.ok) return iv;
    } else if (types.includes('number')) {
      const nv = parseTypedNumber(raw);
      if (nv.ok) return nv;
    }
    return { ok: true, value: raw };
  }
  if (nullable && raw === 'null') return { ok: true, value: null };
  if (types.includes('boolean')) {
    if (raw === 'true') return { ok: true, value: true };
    if (raw === 'false') return { ok: true, value: false };
  }
  if (types.includes('integer')) {
    const iv = parseTypedInteger(raw);
    if (iv.ok) return iv;
  }
  if (types.includes('number')) {
    const nv = parseTypedNumber(raw);
    if (nv.ok) return nv;
  }
  if (types.includes('object') && raw.startsWith('{')) {
    try {
      const v = JSON.parse(raw);
      if (isPlainObject(v)) return { ok: true, value: cloneSafe(v) };
    } catch {
      // Fall through.
    }
  }
  return { ok: false };
}

function parseWithNode(nodes, key, raw, node) {
  const { types, nullable } = node;
  if (isStrictBoolNode(node)) {
    if (raw === 'true') return { ok: true, value: true, isItem: false };
    if (raw === 'false') return { ok: true, value: false, isItem: false };
    return { ok: false, error: `${fmtFlag('--', key)}: must be true or false` };
  }
  if (types.length === 0 && !nullable) {
    return { ok: true, value: parseUntypedNode(raw), isItem: false };
  }
  const own = parseOwnTypes(raw, node);
  if (own.ok) return { ok: true, value: own.value, isItem: false };
  if (types.includes('array')) {
    if (raw.startsWith('[')) {
      try {
        return { ok: true, value: cloneSafe(JSON.parse(raw)), isItem: false };
      } catch {
        return { ok: false, error: `${fmtFlag('--', key)}: not a valid JSON array` };
      }
    }
    const itemNode = node.items !== null ? nodes[node.items] : null;
    if (itemNode) {
      if (itemNode.types.length === 0 && !itemNode.nullable) {
        return { ok: true, value: parseUntypedNode(raw), isItem: true };
      }
      const iv = parseOwnTypes(raw, itemNode);
      if (iv.ok) return { ok: true, value: iv.value, isItem: true };
      return { ok: false, error: `${fmtFlag('--', key)}: does not fit the schema` };
    }
    return { ok: true, value: parseUntypedNode(raw), isItem: true };
  }
  if (types.length === 0 && nullable) {
    return { ok: false, error: `${fmtFlag('--', key)}: does not fit the schema` };
  }
  if (types.length === 1 && !nullable) {
    if (types[0] === 'integer') return { ok: false, error: `${fmtFlag('--', key)}: must be an integer` };
    if (types[0] === 'number') return { ok: false, error: `${fmtFlag('--', key)}: must be a number` };
    if (types[0] === 'object') return { ok: false, error: `${fmtFlag('--', key)}: must be a JSON object` };
  }
  return { ok: false, error: `${fmtFlag('--', key)}: does not fit the schema` };
}

function insertDeclared(root, parts, value, isItem, firstFlagForPath) {
  if (parts.length === 0) return;
  let cur = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (isUnsafeKey(seg)) return;
    if (!Object.hasOwn(cur, seg) || !isPlainObject(cur[seg])) {
      cur[seg] = {};
    }
    cur = cur[seg];
  }
  const leaf = parts[parts.length - 1];
  if (isUnsafeKey(leaf)) return;
  if (!Object.hasOwn(cur, leaf)) {
    cur[leaf] = isItem && !Array.isArray(value) ? [value] : value;
    return;
  }
  const existing = cur[leaf];
  if (Array.isArray(existing)) {
    if (Array.isArray(value)) existing.push(...value);
    else existing.push(value);
  } else if (isPlainObject(existing) && isPlainObject(value)) {
    cur[leaf] = deepMerge(existing, value);
  } else if (typeof existing === 'boolean' && typeof value === 'boolean') {
    cur[leaf] = value;
  } else if (firstFlagForPath) {
    cur[leaf] = isItem && !Array.isArray(value) ? [value] : value;
  } else {
    cur[leaf] = [existing, value];
  }
}

function recordOwn(own, key, value) {
  if (Object.hasOwn(own, key)) {
    if (Array.isArray(own[key])) own[key].push(value);
    else own[key] = [own[key], value];
  } else {
    own[key] = value;
  }
}

function parseJsonFlagValue(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: '--json: not valid JSON' };
  }
  if (!isPlainObject(parsed)) {
    return { error: '--json: must be a JSON object' };
  }
  return { value: cloneSafe(parsed) };
}

/**
 * Single-pass CLI argument reader. Returns `{ input, own, ignored, positionals, help, version }`
 * or throws `InputError`.
 */
export function readCliArgs(words, opts = {}) {
  const graph = opts.graph || { root: 0, nodes: [] };
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const rootNode = nodes.length > 0 ? (nodes[graph.root || 0] || null) : null;
  const ownOptSet = new Set(opts.ownOpts || []);
  const reservedValueSet = new Set(opts.reservedValueOpts || []);
  const reservedOptionalSet = new Set(opts.reservedOptionalOpts || []);
  const enableJsonFlag = Boolean(opts.enableJsonFlag);
  const shortHelpOnlyWhenBare = opts.shortHelpOnlyWhenBare !== false;
  const validateInput = opts.validateInput !== false;
  const strictInput = opts.strictInput !== false;

  const own = {};
  const flagMap = {};
  const aliasMap = new Map();
  const seenScalarKeys = new Set();
  const ignored = [];
  const positionals = [];
  let jsonOverride = null;
  let fatalOwnError = null;
  let deferredError = null;
  let help = null;
  let version = false;

  function walkSchema(key, allowAlt) {
    if (!rootNode) return { node: null, parts: splitRawKey(key), parentNode: null };
    let node = rootNode;
    let rest = key;
    const parts = [];
    const passes = allowAlt ? [true, false] : [true];
    while (true) {
      let chosen = null;
      for (const exactOnly of passes) {
        const direct = matchPropAt(node, rest, exactOnly);
        if (direct) {
          chosen = { prop: direct, nextRest: null };
          break;
        }
        let end = rest.length;
        while (true) {
          const dot = rest.lastIndexOf('.', end - 1);
          if (dot < 0) break;
          const head = rest.slice(0, dot);
          const hit = matchPropAt(node, head, exactOnly);
          if (hit) {
            chosen = { prop: hit, nextRest: rest.slice(dot + 1) };
            break;
          }
          end = dot;
        }
        if (chosen) break;
      }
      if (!chosen) {
        parts.push(...splitRawKey(rest));
        return { node: null, parts, parentNode: node };
      }
      parts.push(chosen.prop.name);
      const nextNode = nodes[chosen.prop.node] || null;
      if (!nextNode) {
        if (chosen.nextRest !== null) parts.push(...splitRawKey(chosen.nextRest));
        return { node: null, parts, parentNode: node };
      }
      if (chosen.nextRest === null) return { node: nextNode, parts, parentNode: node };
      node = nextNode;
      rest = chosen.nextRest;
    }
  }

  function resolveFlag(key) {
    return walkSchema(key, !ownOptSet.has(key));
  }

  function resolveNegated(rest) {
    if (!rest.startsWith('no-')) return null;
    const neg = rest.slice(3);
    if (walkSchema(rest, false).node) return null;
    const exactNeg = walkSchema(neg, false);
    if (exactNeg.node) return exactNeg;
    if (!ownOptSet.has(rest) && walkSchema(rest, true).node) return null;
    return resolveFlag(neg);
  }

  function markFirstScalar(parts) {
    const key = parts.join('\0');
    if (seenScalarKeys.has(key)) return false;
    seenScalarKeys.add(key);
    return true;
  }

  function handleDeclaredValue(key, snode, parts, raw) {
    const parsed = parseWithNode(nodes, key, raw, snode);
    let typedVal;
    let isItem = false;
    if (parsed.ok) {
      typedVal = parsed.value;
      isItem = parsed.isItem;
    } else if (validateInput && !isStrictBoolNode(snode)) {
      const itemNode = snode.items !== null ? nodes[snode.items] : null;
      const wrapItem = snode.types.length === 1 && snode.types[0] === 'array' &&
        !raw.startsWith('[') &&
        !(itemNode && itemNode.types.includes('array'));
      typedVal = raw;
      isItem = wrapItem;
    } else if (strictInput) {
      if (!deferredError) deferredError = new InputError(parsed.error);
      return;
    } else {
      return;
    }
    insertDeclared(flagMap, parts, typedVal, isItem, markFirstScalar(parts));
  }

  for (let i = 0; i < words.length; i += 1) {
    const arg = words[i];
    if (arg === '--') {
      for (let j = i + 1; j < words.length; j += 1) {
        positionals.push(words[j]);
      }
      break;
    }
    if (arg === '--help') {
      help = 'text';
      break;
    }
    if (arg === '-h') {
      const next = i + 1 < words.length ? words[i + 1] : null;
      const isBare = next === null || next.startsWith('-');
      if (!shortHelpOnlyWhenBare || isBare) {
        help = 'text';
        break;
      }
    }
    if (arg === '--help=schema') {
      help = 'schema';
      break;
    }
    if (arg === '-V' || arg === '--version') {
      version = true;
      break;
    }

    // Opt-in top-level reserved flags (empty by default; passed by callers such as the CLI wrapper).
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (reservedValueSet.has(name)) {
        if (eq >= 0) {
          recordOwn(own, name, arg.slice(eq + 1));
          continue;
        }
        if (i + 1 >= words.length || words[i + 1].startsWith('--')) {
          if (!fatalOwnError) fatalOwnError = new InputError(`${fmtFlag('--', name)}: needs a value`);
          continue;
        }
        recordOwn(own, name, words[++i]);
        continue;
      }
      if (reservedOptionalSet.has(name)) {
        if (eq >= 0) {
          recordOwn(own, name, arg.slice(eq + 1));
          continue;
        }
        const val = i + 1 < words.length && !words[i + 1].startsWith('--') ? words[++i] : true;
        recordOwn(own, name, val);
        continue;
      }
    }
    if (enableJsonFlag && arg === '--json') {
      if (i + 1 >= words.length) {
        if (!deferredError) deferredError = new InputError('--json: needs a value');
        continue;
      }
      const res = parseJsonFlagValue(words[++i]);
      if (res.error) {
        if (!deferredError) deferredError = new InputError(res.error);
      } else {
        jsonOverride = res.value;
      }
      continue;
    }
    if (enableJsonFlag && arg.startsWith('--json=')) {
      const res = parseJsonFlagValue(arg.slice(7));
      if (res.error) {
        if (!deferredError) deferredError = new InputError(res.error);
      } else {
        jsonOverride = res.value;
      }
      continue;
    }

    // `---`, `---=`, `----`, etc. are positional arguments (matches yargs-parser 22.0.1).
    if (arg.replace(/^-{3,}/, '---').match(/^---+(=|$)/)) {
      positionals.push(parseYargsNumber(arg));
      ignored.push(i + 1);
      continue;
    }

    // Long flag `--...`
    if (arg.startsWith('--')) {
      const rest = arg.slice(2);
      if (rest.length === 0 || rest.startsWith('=')) {
        if (!deferredError) deferredError = new InputError('"": is not allowed as a name');
        continue;
      }
      const eqIdx = rest.indexOf('=');
      if (eqIdx >= 0) {
        const key = rest.slice(0, eqIdx);
        const val = rest.slice(eqIdx + 1);
        if (key.length === 0) {
          if (!deferredError) deferredError = new InputError('"": is not allowed as a name');
          continue;
        }
        if (hasRefusedSegment(key)) {
          if (!deferredError) deferredError = new InputError(`${fmtFlag('--', key)}: is not allowed as a name`);
          continue;
        }
        if (key.startsWith('no-')) {
          const negRes = resolveNegated(key);
          if (negRes && negRes.node) {
            if (!deferredError) deferredError = new InputError(`${fmtFlag('--', key)}: takes no value`);
            continue;
          }
        }
        const resolved = resolveFlag(key);
        if (ownOptSet.has(key)) recordOwn(own, key, val);
        if (resolved.node) {
          handleDeclaredValue(key, resolved.node, resolved.parts, val);
        } else {
          setUndeclaredPath(flagMap, aliasMap, resolved.parts, parseYargsNumber(stripYargsQuotes(val)), Boolean(resolved.parentNode?.closed));
        }
        continue;
      }

      const negRes = resolveNegated(rest);
      if (negRes) {
        const negKey = rest.slice(3);
        if (negKey.length === 0) {
          if (!deferredError) deferredError = new InputError('"": is not allowed as a name');
          continue;
        }
        if (hasRefusedSegment(negKey)) {
          if (!deferredError) deferredError = new InputError(`${fmtFlag('--', rest)}: is not allowed as a name`);
          continue;
        }
        if (negRes.node) {
          insertDeclared(flagMap, negRes.parts, false, isBoolItemFlag(nodes, negRes.node), markFirstScalar(negRes.parts));
        } else {
          setUndeclaredPath(flagMap, aliasMap, negRes.parts, false, Boolean(negRes.parentNode?.closed));
        }
        continue;
      }

      if (hasRefusedSegment(rest)) {
        if (!deferredError) deferredError = new InputError(`${fmtFlag('--', rest)}: is not allowed as a name`);
        continue;
      }
      const resolved = resolveFlag(rest);
      const isOwn = ownOptSet.has(rest);
      const hasNext = i + 1 < words.length;
      if (resolved.node) {
        let takes = false;
        if (hasNext) {
          try {
            takes = takesNextToken(nodes, '--', rest, resolved.node, words[i + 1]);
          } catch (err) {
            if (strictInput && !deferredError) deferredError = err;
            takes = false;
          }
        }
        if (takes) {
          const raw = words[++i];
          if (isOwn) recordOwn(own, rest, raw);
          handleDeclaredValue(rest, resolved.node, resolved.parts, raw);
        } else {
          if (isOwn) recordOwn(own, rest, true);
          if (!allowsBareFlag(nodes, resolved.node)) {
            if (strictInput) {
              if (!deferredError) deferredError = new InputError(`${fmtFlag('--', rest)}: needs a value`);
            }
          } else {
            insertDeclared(flagMap, resolved.parts, true, isBoolItemFlag(nodes, resolved.node), markFirstScalar(resolved.parts));
          }
        }
      } else {
        const takes = hasNext && words[i + 1] !== '--' && (!words[i + 1].startsWith('-') || isYargsNegNumber(words[i + 1]));
        if (takes) {
          const raw = words[++i];
          if (isOwn) recordOwn(own, rest, raw);
          setUndeclaredPath(flagMap, aliasMap, resolved.parts, parseYargsNumber(raw), Boolean(resolved.parentNode?.closed));
        } else {
          if (isOwn) recordOwn(own, rest, true);
          setUndeclaredPath(flagMap, aliasMap, resolved.parts, true, Boolean(resolved.parentNode?.closed));
        }
      }
      continue;
    }

    // Short flag `-...` (not bare `-`, not negative number)
    if (arg.startsWith('-') && arg.length > 1 && !isYargsNegNumber(arg)) {
      const rest = arg.slice(1);
      if (rest.length === 1) {
        const resolved = resolveFlag(rest);
        if (resolved.node) {
          const hasNext = i + 1 < words.length;
          let takes = false;
          if (hasNext) {
            try {
              takes = takesNextToken(nodes, '-', rest, resolved.node, words[i + 1]);
            } catch (err) {
              if (strictInput && !deferredError) deferredError = err;
              takes = false;
            }
          }
          if (takes) {
            handleDeclaredValue(rest, resolved.node, resolved.parts, words[++i]);
          } else if (!allowsBareFlag(nodes, resolved.node)) {
            if (strictInput && !deferredError) deferredError = new InputError(`${fmtFlag('--', rest)}: needs a value`);
          } else {
            insertDeclared(flagMap, resolved.parts, true, isBoolItemFlag(nodes, resolved.node), markFirstScalar(resolved.parts));
          }
          continue;
        }
      }
      if (rest.length >= 2 && rest[1] === '=') {
        const key = rest[0];
        const resolved = resolveFlag(key);
        if (resolved.node) {
          handleDeclaredValue(key, resolved.node, resolved.parts, rest.slice(2));
          continue;
        }
      }
      const consumed = parseUndeclaredShort(rest, words[i + 1], i + 1 < words.length, (k, v) => {
        setUndeclaredPath(flagMap, aliasMap, k.split('.'), v, Boolean(rootNode?.closed));
      });
      if (consumed) i += 1;
      continue;
    }

    // Positional / stray word before `--` (record 1-based argv position only; never repeat values in warnings)
    positionals.push(parseYargsNumber(arg));
    ignored.push(i + 1);
  }

  if (!help && !version) {
    if (fatalOwnError) throw fatalOwnError;
    if (deferredError && strictInput) throw deferredError;
  }

  let input = isPlainObject(opts.initial) ? cloneSafe(opts.initial) : {};
  if (jsonOverride) input = deepMerge(input, jsonOverride);
  if (Object.keys(flagMap).length > 0) input = deepMerge(input, flagMap);

  return { input, flags: flagMap, own, ignored, positionals, help, version };
}
