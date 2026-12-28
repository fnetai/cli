import { stepLocalRef } from './refs.js';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function hasNodeFacts(layer) {
  return (
    layer.type !== undefined ||
    layer.nullable === true ||
    layer.additionalProperties === false ||
    Array.isArray(layer.enum) ||
    isPlainObject(layer.properties) ||
    isPlainObject(layer.items) ||
    Array.isArray(layer.required)
  );
}

function readTypesFromLayers(layers) {
  const types = [];
  let nullable = false;
  let tookType = false;
  for (const layer of layers) {
    if (layer.nullable === true) nullable = true;
    if (!tookType && layer.type !== undefined) {
      tookType = true;
      const raw = layer.type;
      if (typeof raw === 'string') {
        if (raw === 'null') nullable = true;
        else types.push(raw);
      } else if (Array.isArray(raw)) {
        for (const t of raw) {
          if (t === 'null') nullable = true;
          else if (typeof t === 'string' && !types.includes(t)) types.push(t);
        }
      }
    }
  }
  return { types, nullable };
}

function readChoicesFromLayers(layers) {
  for (const layer of layers) {
    if (Array.isArray(layer.enum)) return layer.enum;
  }
  return null;
}

function readDescriptionFromLayers(layers) {
  for (const layer of layers) {
    if (typeof layer.description === 'string' && layer.description) return layer.description;
  }
  return null;
}

/**
 * Walk a raw JSON Schema once and return a compact graph of flag nodes (`root = 0`).
 *
 * At every schema place, collects all LAYERS by following local `$ref` pointers via
 * `stepLocalRef` (`#`, `#/...`, `$anchor`) until a cycle or non-ref is reached:
 * - `types`, `choices`, and `description` come from the first layer that defines them.
 * - `nullable` is true if the type layer includes `'null'` or any layer sets `nullable: true`.
 * - `closed` is true if any layer sets `additionalProperties: false`.
 * - `properties` and `required` are the union across all layers (first layer wins per property).
 * - `default` on a property entry is taken ONLY from that property's own schema object
 *   (matching validator default-filling rules; defaults behind `$ref` are never filled).
 *
 * Node identity is the sequence of schema-defining layer objects, so shared defs and cycles
 * reuse node indices instead of expanding exponentially.
 * Pure JS: zero builder or runtime imports.
 *
 * @param {object} rootSchema
 * @returns {{
 *   root: number,
 *   nodes: Array<{
 *     types: string[],
 *     nullable: boolean,
 *     choices: unknown[] | null,
 *     closed: boolean,
 *     items: number | null,
 *     props: Array<{
 *       name: string,
 *       node: number,
 *       required: boolean,
 *       default: unknown,
 *       description: string | null,
 *     }>,
 *   }>,
 * }}
 */
export function extractFlags(rootSchema) {
  if (!isPlainObject(rootSchema)) return { root: 0, nodes: [] };

  const nodes = [];
  const nodeByKey = new Map();
  const objIds = new WeakMap();
  let nextObjId = 1;

  function objectId(obj) {
    let id = objIds.get(obj);
    if (id === undefined) {
      id = nextObjId++;
      objIds.set(obj, id);
    }
    return id;
  }

  function collectLayers(startNode) {
    const layers = [];
    const seen = new Set();
    let cur = startNode;
    while (isPlainObject(cur) && !seen.has(cur)) {
      seen.add(cur);
      layers.push(cur);
      if (typeof cur.$ref !== 'string') break;
      const res = stepLocalRef(rootSchema, cur.$ref);
      if (!res.ok || !isPlainObject(res.value)) break;
      cur = res.value;
    }
    return layers;
  }

  function internNode(layers) {
    const factLayers = layers.filter(hasNodeFacts);
    const key = factLayers.map(objectId).join(',');
    const existing = nodeByKey.get(key);
    if (existing !== undefined) return existing;

    const id = nodes.length;
    const { types, nullable } = readTypesFromLayers(layers);
    const choices = readChoicesFromLayers(layers);
    const closed = layers.some((layer) => layer.additionalProperties === false);
    const node = { types, nullable, choices, closed, items: null, props: [] };
    nodes.push(node);
    nodeByKey.set(key, id);

    if (types.includes('array')) {
      for (const layer of layers) {
        if (isPlainObject(layer.items)) {
          node.items = internNode(collectLayers(layer.items));
          break;
        }
      }
    }

    const requiredSet = new Set();
    for (const layer of layers) {
      if (Array.isArray(layer.required)) {
        for (const req of layer.required) {
          if (typeof req === 'string') requiredSet.add(req);
        }
      }
    }

    const seenProps = new Set();
    for (const layer of layers) {
      if (!isPlainObject(layer.properties)) continue;
      for (const [name, rawProp] of Object.entries(layer.properties)) {
        if (seenProps.has(name) || !isPlainObject(rawProp)) continue;
        seenProps.add(name);
        const propLayers = collectLayers(rawProp);
        const propNode = internNode(propLayers);
        const defaultValue = Object.hasOwn(rawProp, 'default') && rawProp.default !== undefined
          ? rawProp.default
          : undefined;
        const description = readDescriptionFromLayers(propLayers);
        node.props.push({
          name,
          node: propNode,
          required: requiredSet.has(name),
          default: defaultValue,
          description,
        });
      }
    }

    return id;
  }

  const root = internNode(collectLayers(rootSchema));
  return { root, nodes };
}
