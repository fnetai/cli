// #478: fbin compile --trim / features.cli.trim — Bun's --trim leaves out the Bun and Node.js
// APIs a program never calls, about half the size of a compiled program.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { trimArgs, compileBinary } from '../src/utils/fbin/compile.js';

describe('trimArgs', () => {
  test('nothing, false and null are no trim', () => {
    expect(trimArgs(undefined)).toEqual([]);
    expect(trimArgs(false)).toEqual([]);
    expect(trimArgs(null)).toEqual([]);
  });
  test('true is --trim', () => {
    expect(trimArgs(true)).toEqual(['--trim']);
    expect(trimArgs({})).toEqual(['--trim']);
  });
  test('locales are --trim-locales', () => {
    expect(trimArgs({ locales: ['en', 'de-AT'] })).toEqual(['--trim-locales=en,de-AT']);
  });
  test('anything else is refused, with what it is', () => {
    expect(() => trimArgs('yes')).toThrow(/trim takes true, or \{ locales/);
    expect(() => trimArgs([true])).toThrow(/trim takes true/);
    expect(() => trimArgs({ locales: [] })).toThrow(/trim.locales is a list/);
    expect(() => trimArgs({ locales: ['en us'] })).toThrow(/trim.locales is a list/);
    expect(() => trimArgs({ locales: ['en'], allow: ['zlib'] })).toThrow(/'allow'/);
  });
});

describe('compileBinary with trim', () => {
  let dir;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbin-trim-'));
    fs.writeFileSync(path.join(dir, 'index.js'), "console.log(JSON.stringify({ ok: true, args: process.argv.slice(2) }));\n");
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a trimmed binary runs and is smaller', async () => {
    const [plain] = await compileBinary({ entry: path.join(dir, 'index.js'), outfile: path.join(dir, 'plain'), cwd: dir, sourcemap: false, trim: false });
    const [trimmed] = await compileBinary({ entry: path.join(dir, 'index.js'), outfile: path.join(dir, 'trimmed'), cwd: dir, sourcemap: false, trim: true });
    const out = spawnSync(trimmed.file, ['a'], { encoding: 'utf8' });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ ok: true, args: ['a'] });
    expect(fs.statSync(trimmed.file).size).toBeLessThan(fs.statSync(plain.file).size * 0.8);
    expect(trimmed.record.trim).toBe(true);
    expect(trimmed.record.autoload.bunfig).toBe('bun default with --trim (off)');
    expect(plain.record.trim).toBeUndefined();
    expect(plain.record.autoload.bunfig).toBe('bun default (on)');
  }, 120_000);
});
