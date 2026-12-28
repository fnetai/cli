import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveNpmBinNames, assertSingleDeployBin } from '../src/builder/common/deploy-bin.js';
import deployToNpm from '../src/builder/deploy/npm/index.js';
import deployToAtom from '../src/builder/deploy/atom/index.js';
import deployToBinary from '../src/builder/deploy/binary/index.js';
import { stageCrate } from '../src/builder/deploy/crates/index.js';

describe('deploy params.bin list support', () => {
  test('resolveNpmBinNames preserves string and { name, enabled } and validates lists', () => {
    expect(resolveNpmBinNames(undefined, 'npm')).toEqual([]);
    expect(resolveNpmBinNames(false, 'npm')).toEqual([]);
    expect(resolveNpmBinNames('', 'npm')).toEqual([]);
    expect(resolveNpmBinNames('my-cli', 'npm')).toEqual(['my-cli']);
    expect(resolveNpmBinNames({ name: 'my-cli', enabled: true }, 'npm')).toEqual(['my-cli']);
    expect(resolveNpmBinNames({ name: 'my-cli', enabled: false }, 'npm')).toEqual([]);
    expect(resolveNpmBinNames(['a-cli', 'b-cli'], 'npm')).toEqual(['a-cli', 'b-cli']);
    expect(resolveNpmBinNames({ name: ['a-cli', 'b-cli'], enabled: true }, 'npm')).toEqual(['a-cli', 'b-cli']);
    expect(resolveNpmBinNames({ name: ['a-cli', 'b-cli'], enabled: false }, 'npm')).toEqual([]);

    expect(() => resolveNpmBinNames(['a', ''], 'npm')).toThrow(/non-empty strings/);
    expect(() => resolveNpmBinNames(['a', '   '], 'npm')).toThrow(/non-empty strings/);
    expect(() => resolveNpmBinNames(['a', 123], 'npm')).toThrow(/non-empty strings/);
    expect(() => resolveNpmBinNames(['a', 'a'], 'npm')).toThrow(/duplicate command name 'a'/);
    expect(() => resolveNpmBinNames(['a', ' a '], 'npm')).toThrow(/duplicate command name 'a'/);
  });

  test('assertSingleDeployBin refuses lists for single-bin targets', () => {
    expect(() => assertSingleDeployBin('one', 't', 'atom')).not.toThrow();
    expect(() => assertSingleDeployBin({ name: 'one', enabled: true }, 't', 'crates')).not.toThrow();
    expect(() => assertSingleDeployBin(['a', 'b'], 't', 'atom')).toThrow(/only one command name.*not a list/);
    expect(() => assertSingleDeployBin(['a', 'b'], 't', 'binary')).toThrow(/only one command name.*not a list/);
    expect(() => assertSingleDeployBin({ name: ['a', 'b'] }, 't', 'crates')).toThrow(/only one command name.*not a list/);
  });

  test('deployToNpm writes every bin in a list to package.json during dryRun', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-npm-bin-list-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'demo', version: '0.1.0' }));
      await deployToNpm({
        atom: { doc: { name: 'demo' } },
        setProgress: async () => {},
        context: { projectDir: tmp },
        deploymentProject: {},
        deploymentProjectTarget: {
          name: 'npm-pub',
          version: '0.1.0',
          dryRun: true,
          params: { name: '@fnet/demo', bin: ['fnet-demo', 'demo-alias'] },
        },
        yamlTarget: {},
      });
      const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
      expect(pkg.bin).toEqual({
        'fnet-demo': 'dist/cli/esm/index.js',
        'demo-alias': 'dist/cli/esm/index.js',
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('single-bin deploy targets reject params.bin list with a clear error', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-single-bin-'));
    try {
      await expect(
        deployToAtom({
          atom: { type: 'node', doc: { name: 'demo', features: {} } },
          setProgress: async () => {},
          context: { projectDir: tmp },
          deploymentProjectTarget: { name: 'atom-t', version: '0.1.0', params: { name: '@demo/pkg', bin: ['a', 'b'] } },
        })
      ).rejects.toThrow(/only one command name.*not a list/);
      await expect(
        deployToBinary({
          atom: { id: 'demo', doc: { name: 'demo', features: { runtime: { type: 'rust' } } } },
          projectDir: tmp,
          target: { name: 'bin-t', params: { bin: ['a', 'b'] } },
        })
      ).rejects.toThrow(/only one command name.*not a list/);
      expect(typeof stageCrate).toBe('function');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
