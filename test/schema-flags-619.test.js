import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { extractFlags } from '../src/builder/schema/flags.js';
import {
  flagNodesForBun,
  flagNodesForRust,
  flagHelpLinesFromTable,
  schemaDeclaresRootProp,
} from '../src/builder/common/input-schema.js';

const ROOT = path.resolve(import.meta.dir, '..');

function propMap(table, nodeIdx = table.root) {
  return new Map((table.nodes[nodeIdx]?.props || []).map((p) => [p.name, p]));
}

describe('src/builder/schema/flags.js node graph (#619)', () => {
  test('stays pure JS with only ./refs.js import', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/builder/schema/flags.js'), 'utf8');
    const imports = [...src.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(imports).toEqual(['./refs.js']);
  });

  test('returns empty graph for non-object schemas', () => {
    expect(extractFlags(null)).toEqual({ root: 0, nodes: [] });
    expect(extractFlags(undefined)).toEqual({ root: 0, nodes: [] });
    expect(extractFlags(true)).toEqual({ root: 0, nodes: [] });
    expect(schemaDeclaresRootProp(extractFlags(null), 'json')).toBe(false);
  });

  test('merges layered $ref + sibling properties, bounds, required, descriptions, and keeps defaults only on the property itself', () => {
    const schema = {
      type: 'object',
      $defs: {
        BaseObj: {
          type: 'object',
          required: ['p'],
          properties: {
            p: { type: 'integer' },
          },
        },
        BoundedBase: {
          $ref: '#/$defs/RawInt',
          minimum: 1,
          default: 7,
          description: 'Middle desc',
        },
        RawInt: {
          type: 'integer',
          default: 9,
          description: 'Inner desc',
        },
        ReqLayer: {
          $ref: '#/$defs/BaseObj',
          required: ['extra'],
        },
        RootBase: {
          type: 'object',
          properties: {
            b: { type: 'integer' },
            json: { type: 'boolean' },
          },
        },
        DescHop: {
          $ref: '#/$defs/RawInt',
          description: 'Hop description',
        },
        Role: {
          type: 'string',
          enum: ['user', 'admin'],
          default: 'target-only',
        },
        Address: {
          $anchor: 'addr',
          type: 'object',
          required: ['city'],
          properties: { city: { type: 'string', description: 'City name' } },
        },
        Node: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            next: { $ref: '#/$defs/Node' },
          },
        },
      },
      $ref: '#/$defs/RootBase',
      properties: {
        z: { type: 'string' },
        beside: { $ref: '#/$defs/BaseObj', properties: { q: { type: 'string' } } },
        bound: { $ref: '#/$defs/BoundedBase', description: 'Outer desc' },
        hop: { $ref: '#/$defs/DescHop' },
        reqRef: { $ref: '#/$defs/ReqLayer' },
        role: { $ref: '#/$defs/Role', default: 'sibling-wins' },
        roleTargetOnly: { $ref: '#/$defs/Role' },
        optStr: { type: ['string', 'null'] },
        onlyNull: { type: 'null' },
        oaNull: { type: 'string', nullable: true },
        mixedArr: { type: 'array', items: { type: ['integer', 'null'] } },
        billing: { $ref: '#addr' },
        shipping: { $ref: '#addr' },
        tree: { $ref: '#/$defs/Node' },
        'dot.ted': { type: 'string' },
        ext: { $ref: 'https://example.com/missing.json' },
      },
    };

    const table = extractFlags(schema);
    expect(table.root).toBe(0);
    expect(schemaDeclaresRootProp(table, 'json')).toBe(true);
    expect(schemaDeclaresRootProp(table, 'b')).toBe(true);
    expect(schemaDeclaresRootProp(table, 'z')).toBe(true);

    const rootProps = propMap(table);

    // 1a: properties beside $ref keep both q and p (with p required from BaseObj)
    const besideProps = propMap(table, rootProps.get('beside').node);
    expect([...besideProps.keys()]).toEqual(['q', 'p']);
    expect(besideProps.get('p').required).toBe(true);
    expect(table.nodes[besideProps.get('p').node].types).toEqual(['integer']);
    expect(table.nodes[besideProps.get('q').node].types).toEqual(['string']);

    // 1b: $ref through def with minimum/default still resolves type integer; default behind $ref is omitted
    expect(table.nodes[rootProps.get('bound').node].types).toEqual(['integer']);
    expect(rootProps.get('bound').description).toBe('Outer desc');
    expect(rootProps.get('bound').default).toBeUndefined();

    // Intermediate $ref def carrying only description is preserved via stepLocalRef
    expect(table.nodes[rootProps.get('hop').node].types).toEqual(['integer']);
    expect(rootProps.get('hop').description).toBe('Hop description');

    // 1b: $ref through def with required keeps target properties
    const reqRefProps = propMap(table, rootProps.get('reqRef').node);
    expect(reqRefProps.get('p').required).toBe(true);
    expect(table.nodes[reqRefProps.get('p').node].types).toEqual(['integer']);

    // 5: default kept only when directly on property schema object
    expect(rootProps.get('role').default).toBe('sibling-wins');
    expect(rootProps.get('roleTargetOnly').default).toBeUndefined();

    // Shared $anchor defs reuse the exact same node index
    expect(rootProps.get('billing').node).toBe(rootProps.get('shipping').node);

    // 2: cycle points back to the same node index
    const treeIdx = rootProps.get('tree').node;
    const treeProps = propMap(table, treeIdx);
    expect(treeProps.get('next').node).toBe(treeIdx);
    expect(table.nodes[treeProps.get('name').node].types).toEqual(['string']);

    // Dotted property name stays intact as a single prop name
    expect(rootProps.has('dot.ted')).toBe(true);

    // Nullable and array item types
    expect(table.nodes[rootProps.get('optStr').node]).toMatchObject({ types: ['string'], nullable: true });
    expect(table.nodes[rootProps.get('onlyNull').node]).toMatchObject({ types: [], nullable: true });
    expect(table.nodes[rootProps.get('oaNull').node]).toMatchObject({ types: ['string'], nullable: true });
    const mixedArrNode = table.nodes[rootProps.get('mixedArr').node];
    expect(mixedArrNode.types).toEqual(['array']);
    expect(table.nodes[mixedArrNode.items]).toMatchObject({ types: ['integer'], nullable: true });

    // Unresolvable external $ref does not throw
    expect(table.nodes[rootProps.get('ext').node]).toMatchObject({ types: [], nullable: false });

    // Rust node projection preserves graph indices
    const rustNodes = flagNodesForRust(table);
    expect(rustNodes.length).toBe(table.nodes.length);
    expect(rustNodes[treeIdx].props.find((p) => p.name === 'next').node).toBe(treeIdx);

    // Help view matches expectations & omits target-only defaults
    const help = flagHelpLinesFromTable(table).join('\n');
    expect(help).toContain('--z <string>');
    expect(help).toContain('--b <integer>');
    expect(help).toContain('--beside.q <string>');
    expect(help).toContain('--beside.p <integer> (required)');
    expect(help).toContain('--bound <integer>');
    expect(help).toContain('Outer desc');
    expect(help).not.toContain('[default: 7]');
    expect(help).not.toContain('[default: "target-only"]');
    expect(help).toContain('[default: "sibling-wins"]');
    expect(help).toContain('--hop <integer>');
    expect(help).toContain('Hop description');
    expect(help).toContain('--reqRef.p <integer> (required)');
    expect(help).toContain('--tree.next <object>');
    expect(help).toContain('--optStr <string|null>');
    expect(help).toContain('--onlyNull <null>');
    expect(help).toContain('--mixedArr <integer|null[]>');
    expect(help).toContain('--ext <any>');
  });

  test('stays linear on 20-level diamond ladder and 8-type mesh, and caps --help at 500 lines', () => {
    const ladderDefs = {};
    for (let i = 0; i < 20; i++) {
      ladderDefs[`l${i}`] = {
        type: 'object',
        properties: {
          a: { $ref: `#/$defs/l${i + 1}` },
          b: { $ref: `#/$defs/l${i + 1}` },
        },
      };
    }
    ladderDefs.l20 = { type: 'string' };
    const ladder = extractFlags({ type: 'object', properties: { root: { $ref: '#/$defs/l0' } }, $defs: ladderDefs });
    expect(ladder.nodes.length).toBeLessThan(100);
    expect(ladder.nodes.length).toBe(22);

    const ladderHelp = flagHelpLinesFromTable(ladder);
    expect(ladderHelp.length).toBe(501);
    expect(ladderHelp[500]).toContain('--help=schema');

    const meshDefs = {};
    for (let i = 0; i < 8; i++) {
      const props = {};
      for (let j = 0; j < 8; j++) props[`p${j}`] = { $ref: `#/$defs/t${j}` };
      meshDefs[`t${i}`] = { type: 'object', properties: props };
    }
    const mesh = extractFlags({ type: 'object', properties: { a: { $ref: '#/$defs/t0' } }, $defs: meshDefs });
    expect(mesh.nodes.length).toBeLessThan(100);
    expect(mesh.nodes.length).toBe(9);

    const meshHelp = flagHelpLinesFromTable(mesh);
    expect(meshHelp.length).toBe(501);
    expect(meshHelp[500]).toContain('--help=schema');
  });

  test('walks deeper than 16 levels without a depth cap (including through $ref)', () => {
    let cur = { type: 'string', description: 'leaf' };
    for (let i = 20; i >= 1; i--) {
      cur = { type: 'object', properties: { [`n${i}`]: cur } };
    }
    const table = extractFlags({ $defs: { Deep: cur }, $ref: '#/$defs/Deep' });
    const rustNodes = flagNodesForRust(table);
    let idx = table.root;
    for (let i = 1; i <= 20; i++) {
      const prop = rustNodes[idx].props.find((p) => p.name === `n${i}`);
      expect(prop, `missing n${i}`).toBeDefined();
      idx = prop.node;
    }
    expect(rustNodes[idx].types).toEqual(['string']);
  });

  test('tracks per-node closed flag across layers and projects flagNodesForBun', () => {
    expect(flagNodesForBun(extractFlags(null))).toEqual({ root: 0, nodes: [] });

    const schema = {
      type: 'object',
      additionalProperties: false,
      $defs: {
        OpenObj: { type: 'object', properties: { a: { type: 'string' } } },
        ClosedObj: { type: 'object', additionalProperties: false, properties: { b: { type: 'integer' } } },
      },
      properties: {
        open: { $ref: '#/$defs/OpenObj' },
        box: { type: 'object', additionalProperties: false, properties: { dryRun: { type: 'boolean' } } },
        closedTarget: { $ref: '#/$defs/ClosedObj' },
        closedOuter: { $ref: '#/$defs/OpenObj', additionalProperties: false },
      },
    };
    const table = extractFlags(schema);
    const bunGraph = flagNodesForBun(table);
    expect(bunGraph.root).toBe(0);
    expect(bunGraph.nodes.length).toBe(table.nodes.length);

    const rootNode = bunGraph.nodes[bunGraph.root];
    expect(rootNode.closed).toBe(true);
    const propIdx = (name) => rootNode.props.find((p) => p.name === name).node;

    expect(bunGraph.nodes[propIdx('open')].closed).toBe(false);
    expect(bunGraph.nodes[propIdx('box')].closed).toBe(true);
    expect(bunGraph.nodes[propIdx('closedTarget')].closed).toBe(true);
    expect(bunGraph.nodes[propIdx('closedOuter')].closed).toBe(true);
    // Distinct node indices because closedOuter adds additionalProperties: false
    expect(propIdx('closedOuter')).not.toBe(propIdx('open'));
  });
});
