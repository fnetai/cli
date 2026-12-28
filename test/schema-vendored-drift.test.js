// Compares CLI's schema, flag reader, and fault-line copies against the published @fnet/schema package.
// Updating @fnet/schema requires updating the pinned version in package.json and keeping every copy in sync.
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  inspectSchema as pkgInspectSchema,
  buildSchemaModel as pkgBuildSchemaModel,
  extractFlags as pkgExtractFlags,
  readCliArgs as pkgReadCliArgs,
  InputError as PkgInputError,
  formatFaultLines as pkgFormatFaultLines,
} from '@fnet/schema';
import { inspectSchema as cliInspectSchema } from '../src/builder/schema/read.js';
import { buildSchemaModel as cliBuildSchemaModel } from '../src/builder/schema/model.js';
import { extractFlags as cliExtractFlags } from '../src/builder/schema/flags.js';
import { readCliArgs as cliReadCliArgs, InputError as CliInputError } from '../template/common/args-reader.js';
import { formatFaultLines as cliFormatFaultLines } from '../template/common/lines.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'schema-lines-fixture.json'), 'utf8'));

const SAMPLE_SCHEMAS = [
  {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      count: { type: 'integer', minimum: 0, maximum: 100, default: 1 },
      ratio: { type: 'number', exclusiveMinimum: 0, multipleOf: 0.5 },
      verbose: { type: 'boolean', default: false },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      meta: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean' },
          email: { type: 'string', format: 'email' },
        },
      },
      choice: { anyOf: [{ const: 'a' }, { const: 'b' }] },
      nested: { $ref: '#/$defs/node' },
    },
    $defs: {
      node: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          next: { $ref: '#/$defs/node' },
        },
      },
    },
  },
  {
    type: 'object',
    properties: {
      a: { type: 'string' },
      b: { type: 'integer' },
      bad: { unevaluatedProperties: false },
    },
  },
  {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        prefixItems: [{ type: 'string' }],
        items: { type: 'integer' },
        contains: { type: 'integer', minimum: 10 },
      },
      when: {
        if: { properties: { kind: { const: 'x' } }, required: ['kind'] },
        then: { required: ['value'] },
      },
      blocked: { not: { enum: ['admin', 'root'] } },
      singleBlocked: { not: { const: 'root' } },
      complexBlocked: { not: { enum: ['admin'], minLength: 3 } },
    },
  },
];

describe('@fnet/schema vendored drift guard', () => {
  test('package.json pins exact @fnet/schema version matching installed node_modules', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.devDependencies?.['@fnet/schema']).toMatch(/^\d+\.\d+\.\d+$/);
    const installed = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'node_modules', '@fnet', 'schema', 'package.json'), 'utf8')
    );
    expect(installed.version).toBe(pkg.devDependencies['@fnet/schema']);
  });

  test('inspectSchema, buildSchemaModel, and extractFlags match @fnet/schema', () => {
    for (const schema of SAMPLE_SCHEMAS) {
      expect(cliInspectSchema(schema)).toEqual(pkgInspectSchema(schema));
      expect(cliInspectSchema(schema, { runtime: 'rust' })).toEqual(pkgInspectSchema(schema, { runtime: 'rust' }));
      expect(cliExtractFlags(schema)).toEqual(pkgExtractFlags(schema));
      if (pkgInspectSchema(schema).ok) {
        expect(cliBuildSchemaModel(schema, { useDefaults: true })).toEqual(pkgBuildSchemaModel(schema, { useDefaults: true }));
        expect(cliBuildSchemaModel(schema, { useDefaults: false })).toEqual(pkgBuildSchemaModel(schema, { useDefaults: false }));
      }
    }
  });

  test('args-reader readCliArgs and InputError match @fnet/schema', () => {
    const graph = cliExtractFlags({
      type: 'object',
      properties: {
        name: { type: 'string' },
        count: { type: 'integer' },
        verbose: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    });
    const opts = {
      graph,
      reservedValueOpts: ['cli-mode', 'stdout-format'],
      reservedOptionalOpts: ['cli-error-format'],
      ownOpts: ['cli-port'],
      enableJsonFlag: true,
      shortHelpOnlyWhenBare: false,
      strictInput: true,
      validateInput: true,
    };
    const cases = [
      ['--name', 'ada', '--count', '3', '--verbose', '--tags', 'a', '--tags', 'b'],
      ['--name', 'ada', '--no-verbose', '--cli-mode', 'http', '--cli-port', '8080'],
      ['--json', '{"name":"ada"}', '--count', '5'],
      ['--extra-flag', '42', '--phone', '+4912345678'],
      ['--name'],
      ['--verbose', 'yes'],
      ['--no-verbose=false'],
      ['--=x'],
      ['--__proto__.x', '1'],
      ['--json', '{bad'],
      ['--cli-mode'],
      ['-h'],
      ['--help=schema'],
      ['-V'],
    ];

    const runOne = (fn, ErrCtor, argv) => {
      try {
        return { ok: true, value: fn(argv, opts) };
      } catch (err) {
        if (err instanceof ErrCtor) return { ok: false, name: err.name, message: err.message };
        throw err;
      }
    };

    for (const argv of cases) {
      expect(runOne(cliReadCliArgs, CliInputError, argv), argv.join(' '))
        .toEqual(runOne(pkgReadCliArgs, PkgInputError, argv));
    }
  });

  test('lines.js formatFaultLines matches @fnet/schema and shared fixture in both modes', () => {
    for (const c of FIXTURE.cases) {
      const cliFlags = cliFormatFaultLines(c.faults, { mode: 'flags', value: c.value });
      const pkgFlags = pkgFormatFaultLines(c.faults, { mode: 'flags', value: c.value });
      expect(cliFlags, `flags fixture: ${c.name}`).toEqual(c.flags);
      expect(cliFlags, `flags pkg: ${c.name}`).toEqual(pkgFlags);

      const cliPipe = cliFormatFaultLines(c.faults, { mode: 'pipeline', value: c.value });
      const pkgPipe = pkgFormatFaultLines(c.faults, { mode: 'pipeline', value: c.value });
      expect(cliPipe, `pipeline fixture: ${c.name}`).toEqual(c.pipeline);
      expect(cliPipe, `pipeline pkg: ${c.name}`).toEqual(pkgPipe);
    }

    const many = Array.from({ length: 25 }, (_, i) => ({
      instancePath: `/k${i}`,
      schemaPath: `#/properties/k${i}/type`,
      keyword: 'type',
      params: { type: 'string' },
      message: 'must be string',
    }));
    const cliCap = cliFormatFaultLines(many, { mode: 'flags' });
    const pkgCap = pkgFormatFaultLines(many, { mode: 'flags' });
    expect(cliCap).toHaveLength(21);
    expect(cliCap[20]).toBe('… and 5 more');
    expect(cliCap).toEqual(pkgCap);
  });
});
