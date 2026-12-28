import { resolveLocalRef } from './refs.js';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Extract the non-null JSON Schema type names and `nullable` flag from a schema node.
 * Handles string `type`, array `type`, and OpenAPI-style `nullable: true`.
 */
function readTypes(node) {
  const types = [];
  let nullable = node?.nullable === true;
  const raw = node?.type;
  if (typeof raw === 'string') {
    if (raw === 'null') nullable = true;
    else types.push(raw);
  } else if (Array.isArray(raw)) {
    for (const t of raw) {
      if (t === 'null') nullable = true;
      else if (typeof t === 'string' && !types.includes(t)) types.push(t);
    }
  }
  return { types, nullable };
}

/**
 * Resolve a schema node's local `$ref` (if present) using `refs.js` (`#`, `#/...`, `$anchor`),
 * returning the resolved target object and whether the ref closes an ancestor cycle.
 *
 * Sibling keywords on `raw` remain available to the caller on `raw` itself.
 */
function followRef(rootSchema, raw, activeNodes) {
  if (!isPlainObject(raw) || typeof raw.$ref !== 'string') {
    return { target: raw, isCycleRef: false };
  }
  const res = resolveLocalRef(rootSchema, raw.$ref);
  if (!res.ok || !isPlainObject(res.target)) {
    return { target: raw, isCycleRef: false };
  }
  if (activeNodes.has(res.target)) {
    return { target: res.target, isCycleRef: true };
  }
  return { target: res.target, isCycleRef: false };
}

/**
 * Walk a raw JSON Schema once and return a flat table of declared CLI flag facts.
 *
 * Uses `resolveLocalRef` from `./refs.js` (`#`, `#/...`, `$anchor`) with no options and
 * no depth limit; recursion stops when a `$ref` targets an ancestor schema object
 * (`isCycleRef: true`).
 *
 * Each entry holds facts only:
 * `{ path, types, nullable, itemTypes, itemNullable, required, default, choices, description, isCycleRef }`.
 *
 * Value parsing and `--help` formatting are separate thin views over this table.
 * Pure JS: zero builder or runtime imports.
 *
 * @param {object} rootSchema
 * @returns {Array<{
 *   path: string,
 *   types: string[],
 *   nullable: boolean,
 *   itemTypes: string[],
 *   itemNullable: boolean,
 *   required: boolean,
 *   default: unknown,
 *   choices: unknown[] | null,
 *   description: string | null,
 *   isCycleRef: boolean,
 * }>}
 */
export function extractFlags(rootSchema) {
  if (!isPlainObject(rootSchema)) return [];
  const out = [];

  function walk(rawNode, prefix, activeNodes) {
    if (!isPlainObject(rawNode)) return;
    const { target, isCycleRef } = followRef(rootSchema, rawNode, activeNodes);
    if (isCycleRef || !isPlainObject(target)) return;

    const props = isPlainObject(rawNode.properties)
      ? rawNode.properties
      : (isPlainObject(target.properties) ? target.properties : null);
    if (!props) return;

    const nextActive = new Set(activeNodes);
    nextActive.add(rawNode);
    nextActive.add(target);

    const rawRequired = Array.isArray(rawNode.required)
      ? rawNode.required
      : (Array.isArray(target.required) ? target.required : []);
    const requiredSet = new Set(rawRequired);

    for (const [key, rawProp] of Object.entries(props)) {
      if (!isPlainObject(rawProp)) continue;
      const { target: propTarget, isCycleRef: propIsCycle } = followRef(rootSchema, rawProp, nextActive);
      const effective = propIsCycle ? rawProp : propTarget;
      const fullPath = prefix ? `${prefix}.${key}` : key;

      const typeSource = rawProp.type !== undefined ? rawProp : effective;
      const { types, nullable } = readTypes(typeSource);
      const isNullable = nullable || rawProp.nullable === true || (!propIsCycle && propTarget?.nullable === true);

      let itemTypes = [];
      let itemNullable = false;
      const itemsRaw = isPlainObject(rawProp.items)
        ? rawProp.items
        : (!propIsCycle && isPlainObject(propTarget?.items) ? propTarget.items : null);
      if (types.includes('array') && itemsRaw) {
        const { target: itemTarget, isCycleRef: itemIsCycle } = followRef(rootSchema, itemsRaw, nextActive);
        const itemEff = itemIsCycle ? itemsRaw : itemTarget;
        const itemSource = itemsRaw.type !== undefined ? itemsRaw : itemEff;
        const itemInfo = readTypes(itemSource);
        itemTypes = itemInfo.types;
        itemNullable = itemInfo.nullable || itemsRaw.nullable === true || (!itemIsCycle && itemTarget?.nullable === true);
      }

      const description = typeof rawProp.description === 'string' && rawProp.description
        ? rawProp.description
        : (!propIsCycle && typeof propTarget?.description === 'string' && propTarget.description
          ? propTarget.description
          : null);
      const defaultValue = rawProp.default !== undefined
        ? rawProp.default
        : (!propIsCycle && propTarget?.default !== undefined ? propTarget.default : undefined);
      const choices = Array.isArray(rawProp.enum)
        ? rawProp.enum
        : (!propIsCycle && Array.isArray(propTarget?.enum) ? propTarget.enum : null);

      out.push({
        path: fullPath,
        types,
        nullable: isNullable,
        itemTypes,
        itemNullable,
        required: requiredSet.has(key),
        default: defaultValue,
        choices,
        description,
        isCycleRef: propIsCycle,
      });

      if (!propIsCycle) {
        const childProps = isPlainObject(rawProp.properties)
          ? rawProp.properties
          : (isPlainObject(propTarget?.properties) ? propTarget.properties : null);
        if (childProps) {
          const propActive = new Set(nextActive);
          propActive.add(rawProp);
          if (isPlainObject(propTarget)) propActive.add(propTarget);
          walk(isPlainObject(rawProp.properties) ? rawProp : propTarget, fullPath, propActive);
        }
      }
    }
  }

  walk(rootSchema, '', new Set());
  return out;
}
