import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildWindowView, defaultWindowIdentifier } from '../src/builder/common/views/window.js';
import {
  checkCargoOutput,
  checkLinuxDepsOutput,
  checkRustcOutput,
} from '../src/builder/common/window/prereqs.js';
import { renderWindowProject } from '../src/builder/common/window/render.js';
import { buildWindowToolEnv, windowBundleTargetsForPlatform } from '../src/builder/common/window/run.js';
import {
  validateWindowIconPng,
  validateWindowIdentifier,
  validateWindowVersion,
  wrapPngInIco,
} from '../src/builder/common/window/validate.js';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function makeSyntheticPng({ width = 16, height = 16, bitDepth = 8, colorType = 6 } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.writeUInt8(bitDepth, 16);
  ihdr.writeUInt8(colorType, 17);
  // trailing CRC bytes (zeroed placeholder for header inspection)
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdr, iend]);
}

function runFnet(args, cwd, timeout = 120_000) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function snapshotFiles(rootDir, skipNames = new Set(['node_modules', 'bun.lock', 'bun.lockb', '.window', 'fnet.yml'])) {
  const out = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipNames.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        out.set(rel, fs.readFileSync(full));
      }
    }
  };
  walk(rootDir);
  return out;
}

function makeBunAppProject(extraWindowYaml = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-win-642-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: win-demo
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: true
${extraWindowYaml}`);
  fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - greet:
        call: api:echo
        args:
          msg: hi
        result: out
    - done:
        return: v::out
echo:
  params:
    - msg
  steps:
    - done:
        return: v::msg
`);
  return dir;
}

describe('#642 Step 2: window config, view, prereqs, render, and W1 zero-byte guarantee', () => {
  test('W1: window.enabled changes zero bytes of Bun program output and keeps .window on rebuild', () => {
    const dirOff = makeBunAppProject('');
    const dirOn = makeBunAppProject(`      window:
        enabled: true
        title: Damage report
        identifier: com.example.damage
        width: 1024
        height: 768
`);
    try {
      const bOff = runFnet(['build', '--no-open'], dirOff);
      const bOn = runFnet(['build', '--no-open'], dirOn);
      expect(bOff.status, bOff.stderr).toBe(0);
      expect(bOn.status, bOn.stderr).toBe(0);

      const wsOff = path.join(dirOff, '.workspace', fs.readdirSync(path.join(dirOff, '.workspace'))[0]);
      const wsOn = path.join(dirOn, '.workspace', fs.readdirSync(path.join(dirOn, '.workspace'))[0]);
      const snapOff = snapshotFiles(wsOff);
      const snapOn = snapshotFiles(wsOn);

      expect([...snapOn.keys()].sort()).toEqual([...snapOff.keys()].sort());
      const diffs = [];
      for (const [rel, buf] of snapOff.entries()) {
        if (!buf.equals(snapOn.get(rel))) diffs.push(rel);
      }
      expect(diffs).toEqual([]);

      // Rebuilding must preserve .window/ so Cargo target cache is not wiped.
      const sentinel = path.join(wsOn, '.window', 'sentinel.txt');
      fs.mkdirSync(path.dirname(sentinel), { recursive: true });
      fs.writeFileSync(sentinel, 'keep-me');
      const bOnAgain = runFnet(['build', '--no-open'], dirOn);
      expect(bOnAgain.status, bOnAgain.stderr).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(true);
    } finally {
      fs.rmSync(dirOff, { recursive: true, force: true });
      fs.rmSync(dirOn, { recursive: true, force: true });
    }
  }, 120_000);

  test('W1: window.enabled without app.enabled refuses clearly; invalid types refuse', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-win-refuse-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fnet.yml'), `name: win-no-app
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: false
      window:
        enabled: true
`);
      fs.writeFileSync(path.join(dir, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
`);
      const res = runFnet(['build', '--no-open'], dir, 30_000);
      expect(res.status).not.toBe(0);
      expect(res.stderr + res.stdout).toContain('features.cli.app.window.enabled is true, but features.cli.app.enabled is not true');

      // fnet window refuses cleanly when window.enabled is not set
      const dirOff = makeBunAppProject('');
      try {
        const wRes = runFnet(['window', '--no-build'], dirOff, 30_000);
        expect(wRes.status).toBe(1);
        expect(wRes.stderr).toContain('features.cli.app.window.enabled: true');
      } finally {
        fs.rmSync(dirOff, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('W3: default identifier, custom identifier, and Unicode Rust escaping', () => {
    expect(defaultWindowIdentifier('My App!')).toBe('ai.flownet.local.my-app');
    expect(defaultWindowIdentifier('   ')).toBe('ai.flownet.local.app');

    const v = buildWindowView({
      doc: {
        name: 'Hasar Raporu',
        version: '1.2.3',
        features: {
          cli: {
            app: {
              enabled: true,
              window: {
                enabled: true,
                title: 'Çalışma "Raporu"\n2026',
                width: 800,
                height: 600.5,
              },
            },
          },
        },
      },
    }, { programCmd: 'C:\\bin\\bun.exe' });

    expect(v.identifier).toBe('ai.flownet.local.hasar-raporu');
    expect(v.width).toBe('800.0');
    expect(v.height).toBe('600.5');
    expect(v.titleRust).toContain('\\u{c7}');
    expect(v.titleRust).toContain('\\"Raporu\\"');
    expect(v.titleRust).toContain('\\n');
    expect(v.programCmdRust).toBe('"C:\\\\bin\\\\bun.exe"');
  });

  test('W4: prerequisite checkers separate rustc missing vs too old and pkg-config vs webkit2gtk-4.1', () => {
    const missingCargo = checkCargoOutput('', { exists: false });
    expect(missingCargo.ok).toBe(false);
    expect(missingCargo.code).toBe('CARGO_MISSING');
    expect(missingCargo.message).toContain('https://rustup.rs');

    const missingRustc = checkRustcOutput('', { exists: false });
    expect(missingRustc.ok).toBe(false);
    expect(missingRustc.code).toBe('RUSTC_MISSING');
    expect(missingRustc.message).toContain('https://rustup.rs');

    const oldRustc = checkRustcOutput('rustc 1.88.0 (abc 2025-01-01)', { exists: true });
    expect(oldRustc.ok).toBe(false);
    expect(oldRustc.code).toBe('RUSTC_TOO_OLD');
    expect(oldRustc.message).toContain('rustup update');
    expect(oldRustc.message).not.toBe(missingRustc.message);

    const okRustc = checkRustcOutput('rustc 1.92.0 (def 2026-01-01)', { exists: true });
    expect(okRustc.ok).toBe(true);

    const noPkgCfg = checkLinuxDepsOutput({ hasPkgConfig: false, hasWebkit: false });
    expect(noPkgCfg.ok).toBe(false);
    expect(noPkgCfg.code).toBe('PKG_CONFIG_MISSING');
    expect(noPkgCfg.message).toContain('pkg-config');

    const noWebkit = checkLinuxDepsOutput({ hasPkgConfig: true, hasWebkit: false });
    expect(noWebkit.ok).toBe(false);
    expect(noWebkit.code).toBe('WEBKITGTK_MISSING');
    expect(noWebkit.message).toContain('webkit2gtk-4.1');
    expect(noWebkit.message).not.toBe(noPkgCfg.message);

    expect(checkLinuxDepsOutput({ hasPkgConfig: true, hasWebkit: true }).ok).toBe(true);
  });

  test('W11: rendered window sets empty permissions, withGlobalTauri false, bun.lock, and preserves mtimes', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-win-render-'));
    try {
      const renderOpts = {
        atom: { doc: { name: 'render-check', features: { cli: { app: { enabled: true, window: { enabled: true, title: 'Demo' } } } } } },
        projectRoot: outDir,
        outDir,
        programCmd: '/usr/bin/env',
        programEntry: '',
        programBundled: false,
      };
      await renderWindowProject(renderOpts);

      const caps = JSON.parse(fs.readFileSync(path.join(outDir, 'capabilities', 'default.json'), 'utf8'));
      expect(caps.permissions).toEqual([]);

      const conf = JSON.parse(fs.readFileSync(path.join(outDir, 'tauri.conf.json'), 'utf8'));
      expect(conf.app.withGlobalTauri).toBe(false);
      expect(conf.identifier).toBe('ai.flownet.local.render-check');
      expect(conf.bundle.active).toBe(false);
      expect(conf.bundle.externalBin).toBeUndefined();

      const cargoToml = fs.readFileSync(path.join(outDir, 'Cargo.toml'), 'utf8');
      expect(cargoToml).toContain('name = "fnet-window"');
      expect(fs.existsSync(path.join(outDir, 'Cargo.lock'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'bun.lock'))).toBe(true);
      expect(fs.readFileSync(path.join(outDir, 'src', 'config.rs'), 'utf8')).toContain('pub const TITLE: &str = "Demo";');

      // Re-rendering identical inputs must preserve file mtimes.
      const mainRs = path.join(outDir, 'src', 'main.rs');
      const configRs = path.join(outDir, 'src', 'config.rs');
      const past = new Date('2024-01-01T00:00:00Z');
      fs.utimesSync(mainRs, past, past);
      fs.utimesSync(configRs, past, past);

      await renderWindowProject(renderOpts);
      expect(fs.statSync(mainRs).mtimeMs).toBe(past.getTime());
      expect(fs.statSync(configRs).mtimeMs).toBe(past.getTime());
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('validation: strict SemVer, RGBA PNG icon check, custom .ico output, and per-OS bundle targets', async () => {
    expect(validateWindowVersion('0.1.0')).toBe('0.1.0');
    expect(validateWindowVersion('1.2.3-beta.1+exp.sha')).toBe('1.2.3-beta.1+exp.sha');
    expect(() => validateWindowVersion('1.0')).toThrow(/SemVer/);
    expect(() => validateWindowVersion('v1.0.0')).toThrow(/SemVer/);
    expect(() => validateWindowVersion('latest')).toThrow(/SemVer/);

    expect(validateWindowIdentifier('com.example.my-app')).toBe('com.example.my-app');
    expect(validateWindowIdentifier('ai.flownet.local.win-demo')).toBe('ai.flownet.local.win-demo');
    expect(() => validateWindowIdentifier('com.my_firm.app')).toThrow(/reverse-DNS/);
    expect(() => validateWindowIdentifier('com.tauri.dev')).toThrow(/reverse-DNS/);
    expect(() => validateWindowIdentifier('single')).toThrow(/reverse-DNS/);
    expect(() => validateWindowIdentifier('com.example.')).toThrow(/reverse-DNS/);

    const goodPng = makeSyntheticPng({ width: 32, height: 32, colorType: 6 });
    const goodMeta = validateWindowIconPng(goodPng, 'good.png');
    expect(goodMeta.colorType).toBe(6);
    const ico = wrapPngInIco(goodPng, 32, 32);
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(1);
    expect(ico.readUInt8(6)).toBe(32);
    expect(ico.readUInt8(7)).toBe(32);
    expect(ico.readUInt32LE(14)).toBe(goodPng.length);
    expect(ico.readUInt32LE(18)).toBe(22);
    expect(ico.subarray(22).equals(goodPng)).toBe(true);

    const bigIco = wrapPngInIco(goodPng, 256, 256);
    expect(bigIco.readUInt8(6)).toBe(0);
    expect(bigIco.readUInt8(7)).toBe(0);

    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(() => validateWindowIconPng(jpegBuf, 'fake.png')).toThrow(/JPEG/);
    const rgbPng = makeSyntheticPng({ width: 32, height: 32, colorType: 2 });
    expect(() => validateWindowIconPng(rgbPng, 'rgb.png')).toThrow(/alpha/);
    expect(() => validateWindowIconPng(Buffer.from('not-a-png'), 'bad.png')).toThrow(/not a valid PNG/);

    expect(windowBundleTargetsForPlatform('darwin')).toBe('app');
    expect(windowBundleTargetsForPlatform('win32')).toBe('nsis');
    expect(windowBundleTargetsForPlatform('linux', { isRust: true })).toBe('deb,appimage');
    expect(windowBundleTargetsForPlatform('linux', { isRust: false })).toBe('deb');
    expect(() => windowBundleTargetsForPlatform('freebsd')).toThrow(/does not support platform/);

    expect(buildWindowToolEnv('linux', {}).APPIMAGE_EXTRACT_AND_RUN).toBe('1');
    expect(buildWindowToolEnv('linux', { APPIMAGE_EXTRACT_AND_RUN: '0' }).APPIMAGE_EXTRACT_AND_RUN).toBe('0');

    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-win-icon-'));
    const outDir = path.join(projDir, '.window');
    try {
      fs.writeFileSync(path.join(projDir, 'app.png'), goodPng);
      await renderWindowProject({
        atom: { doc: { name: 'icon-test', version: '2.0.0', features: { cli: { app: { enabled: true, window: { enabled: true, icon: './app.png' } } } } } },
        projectRoot: projDir,
        outDir,
        programCmd: '/usr/bin/env',
      });
      expect(fs.readFileSync(path.join(outDir, 'icons', 'icon.png')).equals(goodPng)).toBe(true);
      expect(fs.readFileSync(path.join(outDir, 'icons', 'icon.ico')).equals(ico)).toBe(true);

      // Bad version fails before writing.
      const badVerOut = path.join(projDir, '.bad-ver');
      await expect(renderWindowProject({
        atom: { doc: { name: 'icon-test', version: '1.0', features: { cli: { app: { enabled: true, window: { enabled: true } } } } } },
        projectRoot: projDir,
        outDir: badVerOut,
        programCmd: '/usr/bin/env',
      })).rejects.toThrow(/SemVer/);
      expect(fs.existsSync(badVerOut)).toBe(false);

      // Bad RGB-only PNG fails before writing.
      fs.writeFileSync(path.join(projDir, 'rgb.png'), rgbPng);
      const badIconOut = path.join(projDir, '.bad-icon');
      await expect(renderWindowProject({
        atom: { doc: { name: 'icon-test', version: '1.0.0', features: { cli: { app: { enabled: true, window: { enabled: true, icon: './rgb.png' } } } } } },
        projectRoot: projDir,
        outDir: badIconOut,
        programCmd: '/usr/bin/env',
      })).rejects.toThrow(/alpha/);
      expect(fs.existsSync(badIconOut)).toBe(false);

      // Bad identifier with underscore fails before writing.
      const badIdOut = path.join(projDir, '.bad-id');
      await expect(renderWindowProject({
        atom: { doc: { name: 'icon-test', version: '1.0.0', features: { cli: { app: { enabled: true, window: { enabled: true, identifier: 'com.my_firm.app' } } } } } },
        projectRoot: projDir,
        outDir: badIdOut,
        programCmd: '/usr/bin/env',
      })).rejects.toThrow(/reverse-DNS/);
      expect(fs.existsSync(badIdOut)).toBe(false);
    } finally {
      fs.rmSync(projDir, { recursive: true, force: true });
    }
  });
});
