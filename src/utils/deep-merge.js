/**
 * Deep merge matching `lodash.merge` semantics for Flownet CLI feature options:
 * - Mutates and returns the first argument (`target`).
 * - Merges multiple sources left-to-right.
 * - Merges arrays index-wise (recursing into nested arrays and plain objects).
 * - Skips `undefined` source values when the key already exists on `target`
 *   (records `undefined` when the key is absent).
 * - Recurses into plain objects (cloning nested plain objects/arrays so sources are never mutated).
 * - Assigns all other values (primitives, `null`, RegExp, functions, etc.) directly.
 *
 * Intentional differences from `lodash.merge`:
 * - A plain-object source replaces a non-plain target (lodash merges into it, e.g. adding
 *   named properties onto an array).
 * - `__proto__`, `constructor`, and `prototype` keys are always skipped for prototype-pollution
 *   safety (lodash keeps `constructor`/`prototype` when not a function).
 */

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function mergeTwo(target, source, seen) {
  if (source === null || typeof source !== 'object') return target;
  if (seen.has(source)) return target;
  seen.add(source);

  if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) {
      const srcVal = source[i];
      if (srcVal === undefined) {
        if (!(i in target)) target[i] = undefined;
        continue;
      }
      const dstVal = target[i];
      if (Array.isArray(srcVal)) {
        target[i] = mergeTwo(Array.isArray(dstVal) ? dstVal : [], srcVal, seen);
      } else if (isPlainObject(srcVal)) {
        target[i] = mergeTwo(isPlainObject(dstVal) ? dstVal : {}, srcVal, seen);
      } else {
        target[i] = srcVal;
      }
    }
    seen.delete(source);
    return target;
  }

  for (const key of Object.keys(source)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const srcVal = source[key];
    if (srcVal === undefined) {
      if (!(key in target)) target[key] = undefined;
      continue;
    }
    const dstVal = target[key];
    if (Array.isArray(srcVal)) {
      target[key] = mergeTwo(Array.isArray(dstVal) ? dstVal : [], srcVal, seen);
    } else if (isPlainObject(srcVal)) {
      target[key] = mergeTwo(isPlainObject(dstVal) ? dstVal : {}, srcVal, seen);
    } else {
      target[key] = srcVal;
    }
  }

  seen.delete(source);
  return target;
}

export default function deepMerge(target, ...sources) {
  if (target === null || typeof target !== 'object') return target;
  for (const source of sources) {
    if (source === null || typeof source !== 'object') continue;
    mergeTwo(target, source, new WeakSet());
  }
  return target;
}
