/**
 * Human-readable single-line error formatter for schema validation faults.
 *
 * Text comes strictly from the schema and property names — never from the user's value.
 * Names and schema text containing whitespace, quotes, backslashes, or Unicode control/format/
 * private-use/surrogate characters (`Cc`, `Cf`, `Co`, `Cs`) are quoted and escaped so they can
 * never break a line or inject terminal escape codes. Unassigned (`Cn`) characters are left alone
 * so behavior does not drift across Unicode versions.
 */

const DEFAULT_MAX_LINES = 20;
const MAX_ENUM_SHOWN = 8;

const TYPE_PHRASE = /* @__PURE__ */ Object.freeze({
  string: 'a string',
  number: 'a number',
  integer: 'an integer',
  boolean: 'true or false',
  null: 'null',
  array: 'a list',
  object: 'an object',
});

const FORMAT_HINT = /* @__PURE__ */ Object.freeze({
  date: 'must be a date like 2024-01-31',
  time: 'must be a time like 10:30:00Z',
  'date-time': 'must be a date and time like 2024-01-31T10:30:00Z',
  duration: 'must be a duration like PT1H30M',
  uri: 'must be a full URL like https://example.com',
  int32: 'must be a whole number that fits in 32 bits',
  int64: 'must be a whole number that fits in 64 bits',
});

const NEEDS_QUOTE_RE = /^$|[\s"\\\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u;
const ESCAPE_RE = /[\n\r\t"\\\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
const NUMERIC_SEG_RE = /^(?:0|[1-9]\d*)$/;

const decodePointerSeg = (seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~');

const CONTROL_ONLY_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;

function escapeControlChar(ch) {
  switch (ch) {
    case '\n': return '\\n';
    case '\r': return '\\r';
    case '\t': return '\\t';
    default: {
      const cp = ch.codePointAt(0);
      return cp <= 0xffff
        ? `\\u${cp.toString(16).padStart(4, '0')}`
        : `\\u{${cp.toString(16)}}`;
    }
  }
}

export function escapeText(str) {
  return String(str).replace(ESCAPE_RE, (ch) => {
    switch (ch) {
      case '"': return '\\"';
      case '\\': return '\\\\';
      default: return escapeControlChar(ch);
    }
  });
}

export function formatNameToken(raw) {
  const s = String(raw);
  if (NEEDS_QUOTE_RE.test(s)) {
    return { text: `"${escapeText(s)}"`, quoted: true };
  }
  return { text: s, quoted: false };
}

export function formatSchemaLiteral(value) {
  if (typeof value === 'string') return `"${escapeText(value)}"`;
  return JSON.stringify(value).replace(CONTROL_ONLY_RE, escapeControlChar);
}

function splitPointer(pointer) {
  if (!pointer || pointer === '/') return [];
  const raw = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  return raw.split('/').map(decodePointerSeg);
}

function formatTypeList(typeParam) {
  const raw = Array.isArray(typeParam) ? typeParam : [typeParam];
  const phrases = raw.map((t) => TYPE_PHRASE[t] ?? escapeText(String(t)));
  if (phrases.length === 1) return phrases[0];
  if (phrases.length === 2) return `${phrases[0]} or ${phrases[1]}`;
  return `${phrases.slice(0, -1).join(', ')}, or ${phrases[phrases.length - 1]}`;
}

function formatEnumList(values) {
  if (!Array.isArray(values) || values.length === 0) return '';
  if (values.length <= MAX_ENUM_SHOWN) {
    return values.map(formatSchemaLiteral).join(', ');
  }
  const head = values.slice(0, MAX_ENUM_SHOWN).map(formatSchemaLiteral).join(', ');
  return `${head}, … (+${values.length - MAX_ENUM_SHOWN} more)`;
}

function formatPlural(count, singular, plural) {
  return count === 1 ? `1 ${singular}` : `${count} ${plural}`;
}

function formatPropPath(segs, mode) {
  if (segs.length === 0) return 'input';
  const tokens = segs.map(formatNameToken);
  const anyQuoted = tokens.some((t) => t.quoted);
  const joined = tokens.map((t) => t.text).join('.');
  return mode === 'flags' && !anyQuoted ? `--${joined}` : joined;
}

/**
 * Resolve `segs` into `{ base, steps }` using `value` (when provided) to distinguish
 * list indices from numeric object keys like `{"0": "s"}`.
 */
function resolveLocation(instancePath, mode, extraProp, value) {
  const instSegs = splitPointer(instancePath);
  const hasValue = value !== undefined;
  let cur = value;
  const head = [];
  let steps = null;

  for (let i = 0; i < instSegs.length; i++) {
    const seg = instSegs[i];
    const isListIndex = hasValue
      ? Array.isArray(cur) && NUMERIC_SEG_RE.test(seg)
      : NUMERIC_SEG_RE.test(seg);

    if (steps === null && isListIndex) {
      steps = [`item ${Number(seg) + 1}`];
    } else if (steps !== null) {
      steps.push(isListIndex ? `item ${Number(seg) + 1}` : formatNameToken(seg).text);
    } else {
      head.push(seg);
    }

    if (hasValue && cur !== null && typeof cur === 'object' && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      cur = undefined;
    }
  }

  if (extraProp !== undefined && extraProp !== null) {
    if (steps !== null) {
      steps.push(formatNameToken(extraProp).text);
    } else {
      head.push(String(extraProp));
    }
  }

  const label = formatPropPath(head, mode);
  if (!steps || steps.length === 0) {
    return { label, stepPrefix: '' };
  }
  if (steps.length === 1) {
    return { label, stepPrefix: `${steps[0]} ` };
  }
  return { label, stepPrefix: `${steps.join(', ')}: ` };
}

function getValueAtPointer(root, pointer) {
  if (root === undefined || !pointer || pointer === '/') return root;
  let cur = root;
  const segs = splitPointer(pointer);
  for (let i = 0; i < segs.length; i++) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, segs[i])) {
      return undefined;
    }
    cur = cur[segs[i]];
  }
  return cur;
}

export function describeFault(fault, mode, value) {
  const params = fault.params ?? {};
  switch (fault.keyword) {
    case 'false schema':
      return 'is not allowed';
    case 'type': {
      if (mode === 'flags' && value !== undefined && fault.instancePath && fault.instancePath !== '/') {
        const rawTypes = Array.isArray(params.type) ? params.type : [params.type];
        const actual = getValueAtPointer(value, fault.instancePath);
        if (!rawTypes.includes('array') && Array.isArray(actual) && actual.length >= 2) {
          return 'takes one value, but was given several';
        }
      }
      return `must be ${formatTypeList(params.type)}`;
    }
    case 'const':
      return `must be ${formatSchemaLiteral(params.allowedValue)}`;
    case 'enum':
      return `must be one of: ${formatEnumList(params.allowedValues)}`;
    case 'maximum':
    case 'minimum':
    case 'exclusiveMaximum':
    case 'exclusiveMinimum':
      return `must be ${params.comparison} ${params.limit}`;
    case 'multipleOf':
      return `must be a multiple of ${params.multipleOf}`;
    case 'minLength':
      return `must be at least ${formatPlural(params.limit, 'character', 'characters')}`;
    case 'maxLength':
      return `must be at most ${formatPlural(params.limit, 'character', 'characters')}`;
    case 'pattern':
      return `must match pattern "${escapeText(params.pattern)}"`;
    case 'format':
      return FORMAT_HINT[params.format] ?? `must be a valid ${escapeText(params.format)}`;
    case 'minItems':
      return `must have at least ${formatPlural(params.limit, 'item', 'items')}`;
    case 'maxItems':
    case 'items':
      return `must have at most ${formatPlural(params.limit, 'item', 'items')}`;
    case 'contains':
      if (params.maxContains !== undefined && params.maxContains !== null) {
        return `must contain ${params.minContains} to ${params.maxContains} matching items`;
      }
      return `must contain at least ${formatPlural(params.minContains ?? 1, 'matching item', 'matching items')}`;
    case 'uniqueItems':
      if (typeof params.i === 'number' && typeof params.j === 'number') {
        const a = Math.min(params.i, params.j) + 1;
        const b = Math.max(params.i, params.j) + 1;
        return `must not have duplicate items (items ${a} and ${b} match)`;
      }
      return 'must not have duplicate items';
    case 'minProperties':
      return `must have at least ${formatPlural(params.limit, 'property', 'properties')}`;
    case 'maxProperties':
      return `must have at most ${formatPlural(params.limit, 'property', 'properties')}`;
    case 'required':
      return 'is required';
    case 'additionalProperties':
      return 'is not known here';
    case 'propertyNames':
      return 'has an invalid property name';
    case 'dependentRequired':
    case 'dependencies': {
      const { label, stepPrefix } = resolveLocation(fault.instancePath, mode, params.property, value);
      const trigger = stepPrefix ? formatNameToken(params.property).text : label;
      return `is required when ${trigger} is set`;
    }
    case 'not':
      if (Array.isArray(fault.forbidden) && fault.forbidden.length > 0) {
        if (fault.forbidden.length === 1) {
          return `must not be ${formatSchemaLiteral(fault.forbidden[0])}`;
        }
        return `must not be one of: ${formatEnumList(fault.forbidden)}`;
      }
      return 'must not match the forbidden form';
    case 'anyOf':
      return 'does not fit any of the allowed forms';
    case 'oneOf':
      if (Array.isArray(params.passingSchemas) && params.passingSchemas.length > 1) {
        return 'matches more than one allowed form';
      }
      return 'does not fit any of the allowed forms';
    default:
      return fault.message ? escapeText(fault.message) : 'is invalid';
  }
}

function branchPrefixFor(combinatorPath, faultSchemaPath) {
  const prefix = `${combinatorPath}/`;
  if (!faultSchemaPath || !faultSchemaPath.startsWith(prefix)) return null;
  const rest = faultSchemaPath.slice(prefix.length);
  const idxEnd = rest.indexOf('/');
  const idxText = idxEnd === -1 ? rest : rest.slice(0, idxEnd);
  if (!/^\d+$/.test(idxText)) return null;
  return Number(idxText);
}

/**
 * Format a single fault into one terminal-safe human-readable line.
 *
 * @param {object} fault
 * @param {{ mode?: 'flags'|'pipeline', value?: unknown }} [options]
 * @returns {string}
 */
export function formatFaultLine(fault, { mode = 'flags', value } = {}) {
  let extraProp;
  if (
    (fault.keyword === 'required' || fault.keyword === 'dependentRequired' || fault.keyword === 'dependencies') &&
    fault.params?.missingProperty !== undefined
  ) {
    extraProp = fault.params.missingProperty;
  } else if (fault.keyword === 'additionalProperties' && fault.params?.additionalProperty !== undefined) {
    extraProp = fault.params.additionalProperty;
  }
  const { label, stepPrefix } = resolveLocation(fault.instancePath, mode, extraProp, value);
  if (fault.propertyName !== undefined && fault.keyword !== 'propertyNames') {
    const propText = escapeText(fault.propertyName);
    const desc = describeFault(fault, mode, value);
    return `${label}: ${stepPrefix}property "${propText}" ${desc}`;
  }
  const desc = describeFault(fault, mode, value);
  return `${label}: ${stepPrefix}${desc}`;
}

/**
 * Collapse combinator sub-faults:
 * - Drop `if`/`then`/`else` summary lines (the branch faults are already present).
 * - For `anyOf`/`oneOf` where every branch fault is a `const` or `enum`, combine into one `enum` line.
 * - For `anyOf`/`oneOf` where exactly one branch has the right type, emit that branch's first fault.
 * - Otherwise emit one summary line.
 * - Drop redundant `propertyNames` summary when the detailed fault follows, and noisy `contains` item faults.
 */
function collapseFaults(faults) {
  const out = [];
  for (let i = 0; i < faults.length; i++) {
    const f = faults[i];

    if (f.keyword === 'if') {
      continue;
    }

    if ((f.keyword === 'anyOf' || f.keyword === 'oneOf') && f.schemaPath) {
      const combPath = f.schemaPath;
      const combInst = f.instancePath;
      const collected = [];
      while (out.length > 0) {
        const prev = out[out.length - 1];
        if (prev.schemaPath && prev.schemaPath.startsWith(`${combPath}/`)) {
          collected.push(out.pop());
        } else {
          break;
        }
      }
      collected.reverse();

      if (f.keyword === 'oneOf' && Array.isArray(f.params?.passingSchemas) && f.params.passingSchemas.length > 1) {
        out.push(f);
        continue;
      }

      const byBranch = new Map();
      for (const sub of collected) {
        const b = branchPrefixFor(combPath, sub.schemaPath);
        if (b === null) continue;
        let list = byBranch.get(b);
        if (!list) {
          list = [];
          byBranch.set(b, list);
        }
        list.push(sub);
      }

      if (byBranch.size > 0) {
        const allConstOrEnum = [...byBranch.values()].every((list) => {
          const hasChoice = list.some(
            (sub) => sub.instancePath === combInst && (sub.keyword === 'const' || sub.keyword === 'enum')
          );
          const onlyChoiceOrType = list.every(
            (sub) => sub.instancePath === combInst && (sub.keyword === 'const' || sub.keyword === 'enum' || sub.keyword === 'type')
          );
          return hasChoice && onlyChoiceOrType;
        });
        if (allConstOrEnum) {
          const seen = new Set();
          const allowedValues = [];
          for (const list of byBranch.values()) {
            for (const sub of list) {
              if (sub.keyword !== 'const' && sub.keyword !== 'enum') continue;
              const vals = sub.keyword === 'const' ? [sub.params?.allowedValue] : (sub.params?.allowedValues ?? []);
              for (const v of vals) {
                const key = JSON.stringify(v);
                if (!seen.has(key)) {
                  seen.add(key);
                  allowedValues.push(v);
                }
              }
            }
          }
          out.push({
            instancePath: combInst,
            schemaPath: combPath,
            keyword: 'enum',
            params: { allowedValues },
            message: 'must be equal to one of the allowed values',
          });
          continue;
        }
      }

      const rightTypeBranches = [];
      for (const list of byBranch.values()) {
        const wrongType = list.some((s) => s.keyword === 'type' && s.instancePath === combInst);
        if (!wrongType) rightTypeBranches.push(list);
      }

      if (rightTypeBranches.length === 1 && rightTypeBranches[0].length > 0) {
        out.push(rightTypeBranches[0][0]);
      } else {
        out.push(f);
      }
      continue;
    }

    if (f.keyword === 'propertyNames' && f.schemaPath) {
      const hasDetail = out.length > 0 && out[out.length - 1].propertyName === f.params?.propertyName;
      if (!hasDetail) out.push(f);
      continue;
    }

    if (f.keyword === 'contains' && f.schemaPath) {
      while (out.length > 0) {
        const prev = out[out.length - 1];
        if (prev.schemaPath && prev.schemaPath.startsWith(`${f.schemaPath}/`)) {
          out.pop();
        } else {
          break;
        }
      }
      out.push(f);
      continue;
    }

    out.push(f);
  }
  return out;
}

/**
 * Format an array of validation faults into unique, terminal-safe human-readable lines.
 * Deduplicated before applying `maxLines` (default 20), appending `… and N more` when truncated.
 *
 * @param {Array<object>} faults
 * @param {{ mode?: 'flags'|'pipeline', maxLines?: number, value?: unknown }} [options]
 * @returns {string[]}
 */
export function formatFaultLines(faults, { mode = 'flags', maxLines = DEFAULT_MAX_LINES, value } = {}) {
  if (!Array.isArray(faults) || faults.length === 0) return [];
  const collapsed = collapseFaults(faults);
  const unique = [];
  const seen = new Set();
  for (const fault of collapsed) {
    const line = formatFaultLine(fault, { mode, value });
    if (!seen.has(line)) {
      seen.add(line);
      unique.push(line);
    }
  }
  const limit = maxLines > 0 ? maxLines : DEFAULT_MAX_LINES;
  if (unique.length <= limit) {
    return unique;
  }
  const lines = unique.slice(0, limit);
  lines.push(`… and ${unique.length - limit} more`);
  return lines;
}
