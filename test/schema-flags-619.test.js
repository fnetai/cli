import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { extractFlags } from '../src/builder/schema/flags.js';
import { flagFieldsFromTable, flagHelpLinesFromTable } from '../src/builder/common/input-schema.js';

const ROOT = path.resolve(import.meta.dir, '..');

describe('src/builder/schema/flags.js (#619 step 1)', () => {
  test('stays pure JS with only ./refs.js import', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/builder/schema/flags.js'), 'utf8');
    const imports = [...src.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(imports).toEqual(['./refs.js']);
  });

  test('returns empty array for non-object or propertyless schemas', () => {
    expect(extractFlags(null)).toEqual([]);
    expect(extractFlags(undefined)).toEqual([]);
    expect(extractFlags(true)).toEqual([]);
    expect(extractFlags({ type: 'string' })).toEqual([]);
  });

  test('extracts facts for types, nullable, arrays, required, default, choices, description, and refs (#, #/..., $anchor)', () => {
    const schema = {
      type: 'object',
      $defs: {
        Email: { type: 'string', description: 'Target email' },
        Role: { type: 'string', enum: ['user', 'admin'], default: 'user' },
        Address: {
          $anchor: 'addr',
          type: 'object',
          required: ['city'],
          properties: {
            city: { type: 'string', description: 'City name' },
          },
        },
        Node: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            child: { $ref: '#/$defs/Node' },
          },
        },
      },
      required: ['email', 'mode'],
      properties: {
        email: { $ref: '#/$defs/Email', description: 'Sibling wins' },
        role: { $ref: '#/$defs/Role', default: 'admin' },
        mode: { type: ['string', 'integer'], enum: ['a', 1] },
        optStr: { type: ['string', 'null'] },
        onlyNull: { type: 'null' },
        oaNull: { type: 'string', nullable: true },
        tags: { type: 'array', items: { $ref: '#/$defs/Email' } },
        mixedArr: { type: 'array', items: { type: ['integer', 'null'] } },
        billing: { $ref: '#addr' },
        shipping: { $ref: '#addr' },
        selfRef: { $ref: '#' },
        tree: { $ref: '#/$defs/Node' },
        ext: { $ref: 'https://example.com/missing.json' },
      },
    };

    const flags = extractFlags(schema);
    const byPath = new Map(flags.map((f) => [f.path, f]));

    expect(byPath.get('email')).toEqual({
      path: 'email',
      types: ['string'],
      nullable: false,
      itemTypes: [],
      itemNullable: false,
      required: true,
      default: undefined,
      choices: null,
      description: 'Sibling wins',
      isCycleRef: false,
    });
    expect(byPath.get('role')).toMatchObject({
      types: ['string'],
      default: 'admin',
      choices: ['user', 'admin'],
      required: false,
      isCycleRef: false,
    });
    expect(byPath.get('mode')).toMatchObject({
      types: ['string', 'integer'],
      nullable: false,
      required: true,
      choices: ['a', 1],
    });
    expect(byPath.get('optStr')).toMatchObject({ types: ['string'], nullable: true });
    expect(byPath.get('onlyNull')).toMatchObject({ types: [], nullable: true });
    expect(byPath.get('oaNull')).toMatchObject({ types: ['string'], nullable: true });
    expect(byPath.get('tags')).toMatchObject({ types: ['array'], itemTypes: ['string'], itemNullable: false });
    expect(byPath.get('mixedArr')).toMatchObject({ types: ['array'], itemTypes: ['integer'], itemNullable: true });

    // Non-cyclic shared $anchor expands under both siblings
    expect(byPath.get('billing.city')).toMatchObject({ types: ['string'], required: true, description: 'City name' });
    expect(byPath.get('shipping.city')).toMatchObject({ types: ['string'], required: true, description: 'City name' });

    // Root self-ref and recursive $defs ref terminate cleanly with isCycleRef: true
    expect(byPath.get('selfRef')).toMatchObject({ types: [], isCycleRef: true });
    expect(byPath.has('selfRef.email')).toBe(false);
    expect(byPath.get('tree')).toMatchObject({ types: ['object'], isCycleRef: false });
    expect(byPath.get('tree.label')).toMatchObject({ types: ['string'], isCycleRef: false });
    expect(byPath.get('tree.child')).toMatchObject({ types: [], isCycleRef: true });
    expect(byPath.has('tree.child.label')).toBe(false);

    // Unresolvable external $ref does not throw
    expect(byPath.get('ext')).toMatchObject({ types: [], isCycleRef: false });

    // Two thin views match expected parse types and help labels
    const fields = new Map(flagFieldsFromTable(flags).map((f) => [f.key, f]));
    expect(fields.get('email')).toEqual({ key: 'email', type: 'string', itemType: null });
    expect(fields.get('mode')).toEqual({ key: 'mode', type: 'string', itemType: null });
    expect(fields.get('optStr')).toEqual({ key: 'optStr', type: 'string', itemType: null });
    expect(fields.get('onlyNull')).toEqual({ key: 'onlyNull', type: 'null', itemType: null });
    expect(fields.get('tags')).toEqual({ key: 'tags', type: 'array', itemType: 'string' });
    expect(fields.get('mixedArr')).toEqual({ key: 'mixedArr', type: 'array', itemType: 'integer' });
    expect(fields.has('tree.child')).toBe(false);

    const help = flagHelpLinesFromTable(flags).join('\n');
    expect(help).toContain('--email <string> (required)');
    expect(help).toContain('Sibling wins');
    expect(help).toContain('--mode <string|integer> (required)');
    expect(help).toContain('--optStr <string|null>');
    expect(help).toContain('--onlyNull <null>');
    expect(help).toContain('--tags <string[]>');
    expect(help).toContain('--mixedArr <integer|null[]>');
    expect(help).toContain('--tree.child <object>');
    expect(help).toContain('--selfRef <object>');
    expect(help).toContain('--ext <any>');
  });

  test('walks deeper than 16 levels without a depth cap (including through $ref)', () => {
    let cur = { type: 'string', description: 'leaf' };
    for (let i = 20; i >= 1; i--) {
      cur = { type: 'object', properties: { [`n${i}`]: cur } };
    }
    const schema = { $defs: { Deep: cur }, $ref: '#/$defs/Deep' };
    const flags = extractFlags(schema);
    const leafPath = Array.from({ length: 20 }, (_, i) => `n${i + 1}`).join('.');
    const leaf = flags.find((f) => f.path === leafPath);
    expect(leaf).toMatchObject({ types: ['string'], description: 'leaf', isCycleRef: false });
  });
});
