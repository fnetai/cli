import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileBinary, trimArgs } from '../src/utils/fbin/compile.js';
import { buildPackageView } from '../src/builder/common/views/package.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const BIN_FNODE = path.join(REPO_ROOT, 'bin', 'fnode');
const BIN_FBIN = path.join(REPO_ROOT, 'bin', 'fbin');

describe('Bun trim ON by default', () => {
  test('trimArgs and buildPackageView handle omitted, true, false, and locales', () => {
    expect(trimArgs(undefined)).toEqual([]);
    expect(trimArgs(false)).toEqual([]);
    expect(trimArgs(true)).toEqual(['--trim']);
    expect(trimArgs({ locales: ['en', 'de-AT'] })).toEqual(['--trim-locales=en,de-AT']);

    const makeView = (trim) => buildPackageView({
      id: 'demo',
      doc: {
        name: 'demo',
        features: {
          cli: { enabled: true, ...(trim !== undefined ? { trim } : {}) },
        },
      },
    });

    expect(makeView(undefined).cliCompileTrimFlag).toBe('');
    expect(makeView(undefined).cliCompileDevTrimFlag).toBe(' --no-trim');
    expect(makeView(true).cliCompileTrimFlag).toBe('');
    expect(makeView(true).cliCompileDevTrimFlag).toBe('');
    expect(makeView(false).cliCompileTrimFlag).toBe(' --no-trim');
    expect(makeView(false).cliCompileDevTrimFlag).toBe(' --no-trim');
    expect(makeView({ locales: ['en'] }).cliCompileTrimFlag).toBe(' --trim-locales=en');
    expect(makeView({ locales: ['en'] }).cliCompileDevTrimFlag).toBe(' --trim-locales=en');
  });

  test('compileBinary trims by default, respects trim: false, and lets locales win over default true', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-trim-def-')));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'trim-def', version: '1.0.0' }), 'utf8');
      fs.writeFileSync(path.join(tmp, 'index.js'), 'console.log("ok");\n', 'utf8');

      const [rDefault] = await compileBinary({ entry: 'index.js', outfile: '.bin/def', cwd: tmp });
      expect(rDefault.record.trim).toBe(true);
      expect(rDefault.record.autoload.bunfig).toBe('bun default with --trim (off)');

      const [rOff] = await compileBinary({ entry: 'index.js', outfile: '.bin/off', cwd: tmp, trim: false });
      expect(rOff.record.trim).toBeUndefined();
      expect(rOff.record.autoload.bunfig).toBe('bun default (on)');

      const [rLoc] = await compileBinary({ entry: 'index.js', outfile: '.bin/loc', cwd: tmp, trim: { locales: ['en'] } });
      expect(rLoc.record.trim).toEqual({ locales: ['en'] });

      expect(rDefault.record.size).toBeLessThan(rOff.record.size);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  test('fbin compile CLI defaults to trim on, accepts --no-trim, and lets --trim-locales win', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-trim-cli-')));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'trim-cli', version: '1.0.0' }), 'utf8');
      fs.writeFileSync(path.join(tmp, 'index.js'), 'console.log("ok");\n', 'utf8');

      const exe = process.platform === 'win32' ? '.exe' : '';
      const rDef = spawnSync(process.execPath, [BIN_FBIN, 'compile', 'index.js', '-o', `.bin/def${exe}`, '--yes'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
      expect(rDef.status, rDef.stderr + rDef.stdout).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(tmp, '.bin', `def${exe}.fbin.json`), 'utf8')).trim).toBe(true);

      const rOff = spawnSync(process.execPath, [BIN_FBIN, 'compile', 'index.js', '-o', `.bin/off${exe}`, '--no-trim', '--yes'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
      expect(rOff.status, rOff.stderr + rOff.stdout).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(tmp, '.bin', `off${exe}.fbin.json`), 'utf8')).trim).toBeUndefined();

      const rLoc = spawnSync(process.execPath, [BIN_FBIN, 'compile', 'index.js', '-o', `.bin/loc${exe}`, '--trim-locales=en', '--yes'], { cwd: tmp, encoding: 'utf8', timeout: 120_000 });
      expect(rLoc.status, rLoc.stderr + rLoc.stdout).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(tmp, '.bin', `loc${exe}.fbin.json`), 'utf8')).trim).toEqual({ locales: ['en'] });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('trimmed Bun node prints ERR_FEATURE_REMOVED hint; features.cli.trim: false runs cleanly', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-trim-hint-')));
    try {
      const proj = path.join(tmp, 'proj');
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      // Throw an error with ERR_FEATURE_REMOVED to verify the runtime hint in both default and call/1 modes.
      fs.writeFileSync(
        path.join(proj, 'src', 'index.js'),
        'export default async ({ fail } = {}) => { if (fail) { const err = new Error("feature removed"); err.code = "ERR_FEATURE_REMOVED"; throw err; } return { ok: true }; };\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: trim-hint\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n',
        'utf8'
      );

      const b1 = spawnSync(process.execPath, [BIN_FNODE, 'build'], { cwd: proj, encoding: 'utf8', timeout: 120_000 });
      expect(b1.status, b1.stderr + b1.stdout).toBe(0);
      const c1 = spawnSync(process.execPath, [BIN_FNODE, 'cli:compile'], { cwd: proj, encoding: 'utf8', timeout: 120_000 });
      expect(c1.status, c1.stderr + c1.stdout).toBe(0);
      expect(c1.stdout + c1.stderr).not.toContain('This program was compiled with trim');

      const exe = process.platform === 'win32' ? '.exe' : '';
      const binPath = path.join(proj, '.workspace', 'bun', '.bin', `trim-hint${exe}`);
      const trimmedRec = JSON.parse(fs.readFileSync(`${binPath}.fbin.json`, 'utf8'));
      expect(trimmedRec.trim).toBe(true);

      const run1 = spawnSync(binPath, ['--fail', 'true', '--stdout-format', 'json'], { cwd: proj, encoding: 'utf8', timeout: 30_000 });
      expect(run1.status).not.toBe(0);
      expect(run1.stderr).toContain('This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).');

      const call1 = spawnSync(binPath, ['--cli-mode', 'call'], {
        cwd: proj,
        input: '{"fail":true}\n',
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(call1.status).toBe(1);
      expect(JSON.parse(call1.stdout.trim()).error).toBeTruthy();
      expect(call1.stderr).toContain('This program was compiled with trim. Turn it off with features.cli.trim: false (or fbin compile --no-trim).');

      // Now turn trim off via features.cli.trim: false
      fs.writeFileSync(
        path.join(proj, 'fnode.yml'),
        'name: trim-hint\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    trim: false\n',
        'utf8'
      );
      const b2 = spawnSync(process.execPath, [BIN_FNODE, 'build'], { cwd: proj, encoding: 'utf8', timeout: 120_000 });
      expect(b2.status, b2.stderr + b2.stdout).toBe(0);
      const c2 = spawnSync(process.execPath, [BIN_FNODE, 'cli:compile'], { cwd: proj, encoding: 'utf8', timeout: 120_000 });
      expect(c2.status, c2.stderr + c2.stdout).toBe(0);
      const untrimmedRec = JSON.parse(fs.readFileSync(`${binPath}.fbin.json`, 'utf8'));
      expect(untrimmedRec.trim).toBeUndefined();
      expect(trimmedRec.size).toBeLessThan(untrimmedRec.size);

      const run2 = spawnSync(binPath, ['--stdout-format', 'json'], { cwd: proj, encoding: 'utf8', timeout: 30_000 });
      expect(run2.status, run2.stderr + run2.stdout).toBe(0);
      expect(JSON.parse(run2.stdout.trim())).toEqual({ ok: true });

      // Generated package.json scripts carry --no-trim when disabled.
      const pkg = JSON.parse(fs.readFileSync(path.join(proj, '.workspace', 'bun', 'package.json'), 'utf8'));
      expect(pkg.scripts['cli:compile']).toContain('--no-trim');
      expect(pkg.scripts['cli:compile:dev']).toContain('--no-trim');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);
});
