const MAX_SCHEMA_DEPTH = 16;

/**
 * Resolve a local JSON Pointer `#/...` within `rootSchema` (with cycle guard).
 */
export function resolveLocalRef(rootSchema, schema, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || typeof schema.$ref !== 'string') return schema;
  const ref = schema.$ref;
  if (!ref.startsWith('#/') || seen.has(ref)) return schema;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  let cur = rootSchema;
  for (const rawSeg of ref.slice(2).split('/')) {
    const seg = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur && typeof cur === 'object' && Object.hasOwn(cur, seg)) {
      cur = cur[seg];
    } else {
      return schema;
    }
  }
  return resolveLocalRef(rootSchema, cur, nextSeen);
}

/**
 * Flatten JSON Schema `properties` into a lookup list of `(dottedKey, type, itemType)`
 * so generated CLIs parse flag values according to the project's `input:` schema.
 * Cyclic `$ref`s are stopped via `visitedRefs` + depth limit.
 */
export function extractInputSchemaFields(
  schema,
  { prefix = '', out = [], rootSchema = schema, resolveRefs = false, visitedRefs = new Set(), depth = 0 } = {}
) {
  if (!schema || typeof schema !== 'object' || (resolveRefs && depth > MAX_SCHEMA_DEPTH)) return out;
  let activeVisited = visitedRefs;
  let resolved = schema;
  if (resolveRefs && typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    if (visitedRefs.has(schema.$ref)) return out;
    activeVisited = new Set(visitedRefs);
    activeVisited.add(schema.$ref);
    resolved = resolveLocalRef(rootSchema, schema, visitedRefs);
  }
  if (!resolved || typeof resolved !== 'object') return out;
  const props = resolved.properties;
  if (!props || typeof props !== 'object') return out;

  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    let propVisited = activeVisited;
    let prop = rawProp;
    if (resolveRefs && typeof rawProp.$ref === 'string' && rawProp.$ref.startsWith('#/')) {
      if (activeVisited.has(rawProp.$ref)) continue;
      propVisited = new Set(activeVisited);
      propVisited.add(rawProp.$ref);
      prop = resolveLocalRef(rootSchema, rawProp, activeVisited);
    }
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.find(t => t !== 'null') || prop.type[0]
      : prop.type;

    let itemType = null;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      const resolvedItems = resolveRefs ? resolveLocalRef(rootSchema, prop.items, propVisited) : prop.items;
      itemType = Array.isArray(resolvedItems?.type)
        ? resolvedItems.type.find(t => t !== 'null') || resolvedItems.type[0]
        : (resolvedItems?.type || null);
    }

    if (typeof rawType === 'string') {
      out.push({ key: fullKey, type: rawType, itemType });
    }
    if (prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaFields(prop, {
        prefix: fullKey,
        out,
        rootSchema,
        resolveRefs,
        visitedRefs: propVisited,
        depth: depth + 1,
      });
    }
  }
  return out;
}

/**
 * Strip ASCII/C1 control characters from human-readable help text and collapse whitespace.
 */
export function sanitizeHelpText(str) {
  return String(str)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build formatted `--help` plain text lines from `input:` JSON Schema properties
 * (flag name, type, required, description, default, enum).
 * Resolves local `#/...` `$ref` pointers with a visited-set + depth cycle guard so
 * recursive `$ref` schemas never overflow the stack.
 */
export function extractInputSchemaHelpLines(
  schema,
  { prefix = '', entries = [], rootSchema = schema, visitedRefs = new Set(), depth = 0 } = {}
) {
  if (!schema || typeof schema !== 'object' || depth > MAX_SCHEMA_DEPTH) return [];
  let activeVisited = visitedRefs;
  let resolved = schema;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    if (visitedRefs.has(schema.$ref)) return [];
    activeVisited = new Set(visitedRefs);
    activeVisited.add(schema.$ref);
    resolved = resolveLocalRef(rootSchema, schema, visitedRefs);
  }
  if (!resolved || typeof resolved !== 'object') return [];
  const props = resolved.properties;
  if (!props || typeof props !== 'object') return [];

  const requiredSet = new Set(Array.isArray(resolved.required) ? resolved.required : []);

  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    let propVisited = activeVisited;
    let prop = rawProp;
    let isCycleRef = false;
    if (typeof rawProp.$ref === 'string' && rawProp.$ref.startsWith('#/')) {
      if (activeVisited.has(rawProp.$ref)) {
        isCycleRef = true;
      } else {
        propVisited = new Set(activeVisited);
        propVisited.add(rawProp.$ref);
        prop = resolveLocalRef(rootSchema, rawProp, activeVisited);
      }
    }
    if (!prop || typeof prop !== 'object') continue;
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const rawType = Array.isArray(prop.type)
      ? prop.type.join('|')
      : (prop.type || (isCycleRef ? 'object' : 'any'));

    let typeLabel = rawType;
    if (rawType === 'array' && prop.items && typeof prop.items === 'object') {
      const resolvedItems = resolveLocalRef(rootSchema, prop.items, propVisited);
      const it = Array.isArray(resolvedItems?.type)
        ? resolvedItems.type.join('|')
        : resolvedItems?.type;
      if (it) typeLabel = `${it}[]`;
    }

    const reqTag = requiredSet.has(key) ? ' (required)' : '';
    const left = `  --${fullKey} <${typeLabel}>${reqTag}`;

    const details = [];
    const descRaw = (typeof rawProp.description === 'string' && rawProp.description)
      || (typeof prop.description === 'string' && prop.description)
      || '';
    const desc = sanitizeHelpText(descRaw);
    if (desc) details.push(desc);
    const defVal = rawProp.default !== undefined ? rawProp.default : prop.default;
    if (defVal !== undefined) details.push(`[default: ${sanitizeHelpText(JSON.stringify(defVal))}]`);
    const enumVals = Array.isArray(rawProp.enum) ? rawProp.enum : (Array.isArray(prop.enum) ? prop.enum : null);
    if (enumVals && enumVals.length > 0) {
      details.push(`[enum: ${enumVals.map(v => sanitizeHelpText(JSON.stringify(v))).join(', ')}]`);
    }

    entries.push({ left, right: details.join(' ') });

    if (!isCycleRef && prop.properties && typeof prop.properties === 'object') {
      extractInputSchemaHelpLines(prop, {
        prefix: fullKey,
        entries,
        rootSchema,
        visitedRefs: propVisited,
        depth: depth + 1,
      });
    }
  }

  if (prefix !== '') return [];
  if (entries.length === 0) return [];
  const padWidth = Math.min(42, Math.max(...entries.map(e => e.left.length)) + 2);
  return entries.map(({ left, right }) => (
    right ? `${left}${' '.repeat(Math.max(2, padWidth - left.length))}${right}` : left
  ));
}
