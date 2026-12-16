import { test, expect, describe } from 'bun:test';
import deepMerge from '../src/utils/deep-merge.js';

// Captured reference outputs verified side-by-side against lodash.merge@4.6.2
// covering all 8 call shapes in src/builder/api/init-features/{bun,copy,feature-template,index}.js
// plus core semantics (mutation, index-wise arrays, undefined handling, non-aliasing, safety).

const PARITY_FIXTURES = [
  {
    name: 'babel_options: index-wise merge of nested presets arrays',
    target: {
      babelHelpers: 'bundled',
      presets: [['@babel/preset-env', { modules: false }], '@babel/preset-react'],
      plugins: [],
      extensions: ['.js', '.jsx'],
    },
    sources: [
      {
        presets: [['@babel/preset-env', { targets: { node: '20' } }]],
        plugins: ['@babel/plugin-transform-runtime'],
      },
    ],
    expected: {
      babelHelpers: 'bundled',
      presets: [
        ['@babel/preset-env', { modules: false, targets: { node: '20' } }],
        '@babel/preset-react',
      ],
      plugins: ['@babel/plugin-transform-runtime'],
      extensions: ['.js', '.jsx'],
    },
  },
  {
    name: 'browsersync_options: override + undefined source + per-output merge',
    target: {
      server: '.',
      startPath: 'dist/app/esm',
      files: ['dist/**/*'],
      cors: true,
      open: false,
    },
    sources: [
      { open: true, port: 4000, cors: undefined },
      undefined,
    ],
    expected: {
      server: '.',
      startPath: 'dist/app/esm',
      files: ['dist/**/*'],
      cors: true,
      open: true,
      port: 4000,
    },
  },
  {
    name: 'replace_options: nested values map merged without clobbering sibling keys',
    target: {
      preventAssignment: true,
      values: {
        'process.env.NODE_ENV': '"production"',
        __VERSION__: '"1.0.0"',
      },
    },
    sources: [
      {
        values: {
          __API_URL__: '"https://api.example.com"',
          'process.env.NODE_ENV': undefined,
        },
      },
    ],
    expected: {
      preventAssignment: true,
      values: {
        'process.env.NODE_ENV': '"production"',
        __VERSION__: '"1.0.0"',
        __API_URL__: '"https://api.example.com"',
      },
    },
  },
  {
    name: 'rollup_output: deep per-output override keeping untouched outputs and flags',
    target: {
      esm: { format: 'esm', dir: './dist/default/esm', sourcemap: false, babel: { enabled: true } },
      cjs: { format: 'cjs', dir: './dist/default/cjs', sourcemap: false },
      app: { format: 'esm', dir: './dist/app/esm', copy: true },
    },
    sources: [
      {
        esm: { sourcemap: true, babel: { options: { compact: false } } },
        app: { copy: { enabled: true, options: { hook: 'writeBundle' } } },
      },
    ],
    expected: {
      esm: {
        format: 'esm',
        dir: './dist/default/esm',
        sourcemap: true,
        babel: { enabled: true, options: { compact: false } },
      },
      cjs: { format: 'cjs', dir: './dist/default/cjs', sourcemap: false },
      app: {
        format: 'esm',
        dir: './dist/app/esm',
        copy: { enabled: true, options: { hook: 'writeBundle' } },
      },
    },
  },
  {
    name: 'bun.build: target defaults merged with user overrides and entrypoints array',
    target: {
      default: {
        target: 'node',
        format: 'esm',
        minify: true,
        sourcemap: 'external',
        entrypoints: ['./src/default/index.js'],
        outdir: './dist/default/esm',
      },
      cli: {
        target: 'bun',
        format: 'esm',
        minify: true,
        entrypoints: ['./src/cli/index.js'],
      },
    },
    sources: [
      {
        default: { minify: false, define: { __DEV__: 'true' } },
        cli: { sourcemap: 'linked' },
      },
    ],
    expected: {
      default: {
        target: 'node',
        format: 'esm',
        minify: false,
        sourcemap: 'external',
        entrypoints: ['./src/default/index.js'],
        outdir: './dist/default/esm',
        define: { __DEV__: 'true' },
      },
      cli: {
        target: 'bun',
        format: 'esm',
        minify: true,
        entrypoints: ['./src/cli/index.js'],
        sourcemap: 'linked',
      },
    },
  },
  {
    name: 'feature-template / copy rest options: null overwrites object, primitive replaces object, object replaces primitive',
    target: {
      targets: [{ src: './src/app/index.html', dest: './dist/app/esm' }],
      flatten: { nested: true },
      hook: 'buildEnd',
      extra: { a: 1 },
    },
    sources: [
      {
        flatten: null,
        hook: { stage: 'writeBundle' },
        extra: 'plain',
      },
    ],
    expected: {
      targets: [{ src: './src/app/index.html', dest: './dist/app/esm' }],
      flatten: null,
      hook: { stage: 'writeBundle' },
      extra: 'plain',
    },
  },
  {
    name: 'arrays merged index-wise with undefined holes preserving target entries',
    target: { items: [1, { x: 1, y: 2 }, 3] },
    sources: [{ items: [undefined, { y: 9, z: 3 }] }],
    expected: { items: [1, { x: 1, y: 9, z: 3 }, 3] },
  },
  {
    name: 'multiple sources merged left to right',
    target: { a: 1, nested: { k1: 'v1' } },
    sources: [
      { b: 2, nested: { k2: 'v2' } },
      { a: 3, nested: { k1: 'v1-override', k3: 'v3' } },
    ],
    expected: { a: 3, b: 2, nested: { k1: 'v1-override', k2: 'v2', k3: 'v3' } },
  },
];

describe('deepMerge (lodash.merge parity)', () => {
  for (const fixture of PARITY_FIXTURES) {
    test(fixture.name, () => {
      const target = structuredClone(fixture.target);
      const sources = fixture.sources.map((s) => (s === undefined ? undefined : structuredClone(s)));
      const ret = deepMerge(target, ...sources);
      expect(ret).toBe(target);
      expect(ret).toEqual(fixture.expected);
    });
  }

  test('does not alias nested objects or arrays from source', () => {
    const source = { nested: { list: [{ a: 1 }] } };
    const result = deepMerge({}, source);
    result.nested.list[0].a = 99;
    expect(source.nested.list[0].a).toBe(1);
  });

  test('assigns non-plain objects (RegExp, function) directly and skips __proto__/constructor/prototype (stricter than lodash.merge)', () => {
    const fn = () => 42;
    const re = /\.jsx?$/;
    const target = { pattern: /\.js$/ };
    const poisoned = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"safe":1}');
    deepMerge(target, { pattern: re, transform: fn }, poisoned);
    expect(target.pattern).toBe(re);
    expect(target.transform).toBe(fn);
    expect(target.safe).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(target, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(target, 'prototype')).toBe(false);
    expect(({}).polluted).toBeUndefined();
  });

  test('replaces a non-plain target with a plain-object source (instead of mutating properties onto an array)', () => {
    const out = deepMerge({ a: [1, 2] }, { a: { x: 1 } });
    expect(out).toEqual({ a: { x: 1 } });
  });

  test('records undefined only when key is absent on target', () => {
    const out = deepMerge({ kept: 1 }, { kept: undefined, added: undefined });
    expect(out.kept).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(out, 'added')).toBe(true);
    expect(out.added).toBeUndefined();
  });
});
