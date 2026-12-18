import { describe, test, expect, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import BpmnModdle from 'bpmn-moddle';
import atomJson from '../src/builder/bpmn/atom.json' with { type: 'json' };
import flownetJson from '../src/builder/bpmn/flownet.json' with { type: 'json' };

const REPO = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(REPO, 'src', 'fnet-cli', 'index.js');
const FNODE_CLI = path.join(REPO, 'src', 'fnode-cli', 'index.js');
const IS_WIN = process.platform === 'win32';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-call-bin-')));
const CACHE = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function makeEnv(homeDir, extraEnv = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  const fullPath = [path.join(REPO, 'node_modules', '.bin'), bunBinDir, existingPath]
    .filter(Boolean)
    .join(path.delimiter);
  return {
    ...baseEnv,
    HOME: homeDir,
    USERPROFILE: homeDir,
    BUN_INSTALL_CACHE_DIR: CACHE,
    PATH: fullPath,
    ...extraEnv,
  };
}

function makeFlowProject(name, flowsYaml, fnetExtra = '', runtimeType = 'bun') {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}
version: "1.0.0"
features:
  runtime:
    type: ${runtimeType}
${fnetExtra}flows: g::file://./flows.yml
`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'flows.yml'), flowsYaml, 'utf8');
  return dir;
}

function buildFlow(dir, homeDir, args = ['--mode', 'file']) {
  const res = Bun.spawnSync([process.execPath, FNET_CLI, 'build', ...args], {
    cwd: dir,
    env: makeEnv(homeDir),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: res.exitCode,
    stdout: res.stdout.toString('utf8'),
    stderr: res.stderr.toString('utf8'),
    said: `${res.stdout.toString('utf8')}\n${res.stderr.toString('utf8')}`,
  };
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeRegistry(homeDir, binaries) {
  const metaDir = path.join(homeDir, '.fnet', 'metadata');
  fs.mkdirSync(metaDir, { recursive: true });
  fs.writeFileSync(
    path.join(metaDir, 'binaries.json'),
    JSON.stringify({ binaries, lastUpdated: new Date().toISOString() }, null, 2),
    'utf8'
  );
}

/**
 * Creates an executable script (Unix #!/usr/bin/env bun or Windows .cmd wrapper around bun)
 * and registers it in fakeHome's binaries.json.
 */
function installMockBinary(homeDir, name, scriptBody, recordOverrides = {}) {
  const binDir = path.join(homeDir, '.fnet', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  let binPath;
  let registryKey = name;

  if (IS_WIN) {
    const jsPath = path.join(binDir, `${name}.mjs`);
    fs.writeFileSync(jsPath, scriptBody, 'utf8');
    binPath = path.join(binDir, `${name}.cmd`);
    registryKey = `${name}.cmd`;
    fs.writeFileSync(
      binPath,
      `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`,
      'utf8'
    );
  } else {
    binPath = path.join(binDir, name);
    fs.writeFileSync(binPath, `#!${process.execPath}\n${scriptBody}`, 'utf8');
    fs.chmodSync(binPath, 0o755);
  }

  const metaFile = path.join(homeDir, '.fnet', 'metadata', 'binaries.json');
  let existing = {};
  if (fs.existsSync(metaFile)) {
    try {
      existing = JSON.parse(fs.readFileSync(metaFile, 'utf8')).binaries || {};
    } catch {
      existing = {};
    }
  }

  const key = recordOverrides._registryKey || registryKey;
  const overrides = { ...recordOverrides };
  delete overrides._registryKey;

  existing[key] = {
    path: binPath,
    sha256: sha256File(binPath),
    protocols: ['call/1'],
    runtime: 'bun',
    isSymlink: false,
    ...overrides,
  };
  writeRegistry(homeDir, existing);
  return { binPath, registryKey: key };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidDead(pid, maxMs = 4000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

describe('Phase 7.2: call: bin:<name> build-time validation & BPMN (#317)', () => {
  const buildHome = path.join(ROOT, 'home-build');
  fs.mkdirSync(buildHome, { recursive: true });

  const refusedCases = [
    ['empty binary name', 'main:\n  steps:\n    - s:\n        call: "bin:"\n', 'no binary name'],
    ['dynamic expression in binary name', 'main:\n  steps:\n    - s:\n        call: "bin:v::name"\n', 'static'],
    ['path separator in binary name', 'main:\n  steps:\n    - s:\n        call: bin:foo/bar\n', 'invalid binary name'],
    ['traversal in binary name', 'main:\n  steps:\n    - s:\n        call: bin:../evil\n', 'invalid binary name'],
    ['whitespace in binary name', 'main:\n  steps:\n    - s:\n        call: "bin:foo bar"\n', 'invalid binary name'],
    ['new: next to call: bin:', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        new: {}\n', 'cannot combine'],
    ['new: next to call: bin: when another step validly calls same bin', 'main:\n  steps:\n    - ok:\n        call: bin:fx-rate\n    - bad:\n        call: bin:fx-rate\n        new: {}\n', 'cannot combine'],
    ['from: next to call: bin:', 'main:\n  steps:\n    - s:\n        from: node:fs\n        call: bin:fx-rate\n', 'cannot combine'],
    ['import: next to call: bin:', 'main:\n  steps:\n    - s:\n        import: node:fs\n        call: bin:fx-rate\n', 'cannot combine'],
    ['context: next to call: bin:', 'main:\n  steps:\n    - s:\n        context: {}\n        call: bin:fx-rate\n', 'cannot combine'],
    ['from: bin:foo', 'main:\n  steps:\n    - s:\n        from: bin:fx-rate\n        call: run\n', 'cannot combine'],
    ['import: bin:foo', 'main:\n  steps:\n    - s:\n        import: bin:fx-rate\n        call: run\n', 'cannot combine'],
    ['form: bin:foo', 'main:\n  steps:\n    - s:\n        form: bin:fx-rate\n', 'cannot be used as a form'],
    ['new: bin:foo', 'main:\n  steps:\n    - s:\n        new: bin:fx-rate\n', 'cannot combine'],
    ['literal null args', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        args: null\n', 'non-object args'],
    ['literal array args', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        args: [1, 2]\n', 'non-object args'],
    ['literal number args', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        args: 42\n', 'non-object args'],
    ['literal string args', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        args: "hello"\n', 'non-object args'],
    ['literal boolean args', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        args: false\n', 'non-object args'],
    ['zero timeout', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        timeout: 0\n', 'invalid timeout'],
    ['negative timeout', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        timeout: -5\n', 'invalid timeout'],
    ['malformed string timeout', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        timeout: "soon"\n', 'invalid timeout'],
    ['zero duration timeout', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        timeout: "0s"\n', 'invalid timeout'],
    ['invalid maxBytes', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        maxBytes: 0\n', 'invalid maxBytes'],
    ['non-integer maxBytes', 'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n        maxBytes: 12.5\n', 'invalid maxBytes'],
  ];

  for (const [label, flowsYaml, expectedText] of refusedCases) {
    test(`build refuses ${label}`, () => {
      const slug = `refuse-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
      const dir = makeFlowProject(slug, flowsYaml);
      const res = buildFlow(dir, buildHome);
      expect(res.code).toBe(1);
      expect(res.said.toLowerCase()).toContain(expectedText.toLowerCase());
    }, 30000);
  }

  test('build refuses call: bin: on deprecated node runtime', () => {
    const dir = makeFlowProject(
      'refuse-node-runtime',
      'main:\n  steps:\n    - s:\n        call: bin:fx-rate\n',
      '',
      'node'
    );
    const res = buildFlow(dir, buildHome);
    expect(res.code).toBe(1);
    expect(res.said).toContain('call: bin: is built for the bun runtime');
  }, 30000);

  test('zero-diff guard: flows without call: bin: omit call-bin.js and flownet:call attribute', () => {
    const dir = makeFlowProject(
      'no-bin-flow',
      `main:
  steps:
    - greet:
        assign:
          - msg: "hello"
        return: v::msg
`
    );
    const res = buildFlow(dir, buildHome, ['--mode', 'file', '--bpmn']);
    expect({ code: res.code, said: res.code === 0 ? '' : res.said }).toEqual({ code: 0, said: '' });
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'default', 'call-bin.js'))).toBe(false);
    const bpmn = fs.readFileSync(path.join(dir, '.workspace', 'flows.bpmn'), 'utf8');
    expect(bpmn).toContain('xmlns:flownet="http://flownet.ai/bpmn"');
    expect(bpmn).not.toContain('flownet:call');
  }, 30000);

  test('BPMN emits ServiceTask with additive flownet:call="bin:<name>" and roundtrips cleanly', async () => {
    const dir = makeFlowProject(
      'bpmn-bin-flow',
      `main:
  steps:
    - price:
        call: bin:fx-rate
        args: { from: EUR, to: TRY }
        timeout: 30s
        result: rate
    - plain:
        call: use:e::Math.abs
        args: -1
        return: v::rate
`
    );
    const res = buildFlow(dir, buildHome, ['--mode', 'file', '--bpmn']);
    expect({ code: res.code, said: res.code === 0 ? '' : res.said }).toEqual({ code: 0, said: '' });
    expect(fs.existsSync(path.join(dir, '.workspace', 'src', 'default', 'call-bin.js'))).toBe(true);

    const bpmn = fs.readFileSync(path.join(dir, '.workspace', 'flows.bpmn'), 'utf8');
    expect(bpmn).toContain('xmlns:flownet="http://flownet.ai/bpmn"');
    expect(bpmn).toMatch(/<bpmn:serviceTask [^>]*name="price"[^>]*flownet:call="bin:fx-rate"/);
    expect(bpmn).toMatch(/<bpmn:serviceTask [^>]*name="plain"/);
    const plainTag = bpmn.match(/<bpmn:serviceTask [^>]*name="plain"[^>]*>/)?.[0] || '';
    expect(plainTag).not.toContain('flownet:call');

    const moddle = new BpmnModdle({ atom: atomJson, flownet: flownetJson });
    const { rootElement } = await moddle.fromXML(bpmn);
    const proc = rootElement.rootElements.find((e) => e.$type === 'bpmn:Process');
    const priceTask = proc.flowElements.find((e) => e.name === 'price');
    const plainTask = proc.flowElements.find((e) => e.name === 'plain');
    expect(priceTask.$type).toBe('bpmn:ServiceTask');
    expect(priceTask.get('flownet:call')).toBe('bin:fx-rate');
    expect(plainTask.get('flownet:call')).toBeUndefined();
  }, 30000);
});

describe('Phase 7.2: call: bin:<name> runtime semantics, capability checks & process control (#317)', () => {
  test('capability & integrity refusals (BinaryNotCallable, no PATH fallback, sha256 cache & change, symlinks)', async () => {
    const homeDir = path.join(ROOT, 'home-cap');
    fs.mkdirSync(homeDir, { recursive: true });

    // Build a small flow that calls `bin:cap-tool` (and another step calling `bin:missing-tool`)
    const flowDir = makeFlowProject(
      'cap-flow',
      `main:
  params:
    - which: cap-tool
  steps:
    - branch:
        switch:
          - condition: e::v.which === 'missing'
            steps:
              - run_missing:
                  call: bin:missing-tool
                  return: v::out
          - condition: e::v.which === 'legacy'
            steps:
              - run_legacy:
                  call: bin:legacy-tool
                  return: v::out
          - condition: e::v.which === 'sym-no-proto'
            steps:
              - run_sym_no_proto:
                  call: bin:sym-no-proto
                  return: v::out
          - condition: e::v.which === 'sym-ok'
            steps:
              - run_sym_ok:
                  call: bin:sym-ok
                  result: out
                  return: v::out
    - run_cap:
        call: bin:cap-tool
        result: out
        return: v::out
`
    );
    const built = buildFlow(flowDir, homeDir);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });

    // Load generated call-bin.js directly inside a subprocess with isolated HOME
    const callBinPath = path.join(flowDir, '.workspace', 'src', 'default', 'call-bin.js');

    // Put a decoy executable on PATH for missing-tool to prove there is NO PATH fallback
    const decoyDir = path.join(ROOT, 'decoy-path');
    fs.mkdirSync(decoyDir, { recursive: true });
    const decoyFile = path.join(decoyDir, IS_WIN ? 'missing-tool.cmd' : 'missing-tool');
    fs.writeFileSync(decoyFile, IS_WIN ? '@echo {"decoy":true}\r\n' : '#!/bin/sh\necho \'{"decoy":true}\'\n', 'utf8');
    if (!IS_WIN) fs.chmodSync(decoyFile, 0o755);

    const legacyMarker = path.join(ROOT, 'legacy-ran.marker');
    installMockBinary(
      homeDir,
      'legacy-tool',
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(legacyMarker)}, 'ran'); console.log('{"oops":true}');`,
      { protocols: undefined }
    );

    const { binPath: capPath } = installMockBinary(
      homeDir,
      'cap-tool',
      `const txt = await new Response(Bun.stdin.stream()).text();
process.stdout.write(JSON.stringify({ ok: true, got: JSON.parse(txt) }) + '\\n');`
    );

    // Symlink target
    const targetScript = path.join(ROOT, IS_WIN ? 'sym-target.cmd' : 'sym-target.mjs');
    if (IS_WIN) {
      const targetJs = path.join(ROOT, 'sym-target.mjs');
      fs.writeFileSync(targetJs, `process.stdout.write('{"sym":true}\\n');\n`, 'utf8');
      fs.writeFileSync(targetScript, `@echo off\r\n"${process.execPath}" "${targetJs}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(targetScript, `#!${process.execPath}\nprocess.stdout.write('{"sym":true}\\n');\n`, 'utf8');
      fs.chmodSync(targetScript, 0o755);
    }

    // Add symlink records (one with call/1 + bogus sha256 to prove sha256 is skipped for symlinks, one without protocols)
    // plus L5 records (missing sha256 on non-symlink, string "false" / "true" for isSymlink)
    const metaFile = path.join(homeDir, '.fnet', 'metadata', 'binaries.json');
    const reg = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    reg.binaries['sym-ok'] = { path: targetScript, isSymlink: true, sha256: '000000', protocols: ['call/1'] };
    reg.binaries['sym-no-proto'] = { path: targetScript, isSymlink: true };
    reg.binaries['gone-tool'] = { path: path.join(ROOT, 'does-not-exist-bin'), sha256: 'abc', protocols: ['call/1'] };
    reg.binaries['no-sha'] = { path: capPath, isSymlink: false, protocols: ['call/1'] };
    reg.binaries['str-false-sym'] = { path: capPath, isSymlink: 'false', protocols: ['call/1'] };
    reg.binaries['str-true-sym'] = { path: capPath, isSymlink: 'true', protocols: ['call/1'] };
    fs.writeFileSync(metaFile, JSON.stringify(reg, null, 2), 'utf8');

    // L3: separate binary for same-size in-place swap with restored mtime (ctimeMs changes)
    // and atomic rename onto a new inode (ino changes)
    const { binPath: swapPath } = installMockBinary(
      homeDir,
      'swap-tool',
      `process.stdout.write(JSON.stringify({ v: "AAAA" }) + '\\n');`
    );
    const { binPath: renamePath } = installMockBinary(
      homeDir,
      'rename-tool',
      `process.stdout.write(JSON.stringify({ v: "BBBB" }) + '\\n');`
    );

    const probeCode = `
      import fs from 'node:fs';
      import { callBin } from ${JSON.stringify(callBinPath)};
      const out = {};
      async function cap(fn) {
        try { return { ok: true, value: await fn() }; }
        catch (e) { return { ok: false, name: e.name, code: e.code, message: e.message }; }
      }
      out.missing = await cap(() => callBin({ name: 'missing-tool', step: 's' }));
      out.legacy = await cap(() => callBin({ name: 'legacy-tool', step: 's' }));
      out.gone = await cap(() => callBin({ name: 'gone-tool', step: 's' }));
      out.symNoProto = await cap(() => callBin({ name: 'sym-no-proto', step: 's' }));
      out.symOk = await cap(() => callBin({ name: 'sym-ok', step: 's' }));
      out.noSha = await cap(() => callBin({ name: 'no-sha', step: 's' }));
      out.strFalseSym = await cap(() => callBin({ name: 'str-false-sym', step: 's' }));
      out.strTrueSym = await cap(() => callBin({ name: 'str-true-sym', step: 's' }));
      // First call hashes & caches; second call hits cache
      out.cap1 = await cap(() => callBin({ name: 'cap-tool', step: 's', hasArgs: true, args: { a: 1 } }));
      out.cap2 = await cap(() => callBin({ name: 'cap-tool', step: 's', hasArgs: true, args: { a: 2 } }));
      // Modify file on disk (size + mtime change) -> cache invalidates -> BinaryNotCallable changed
      fs.appendFileSync(${JSON.stringify(capPath)}, '\\n// tampered\\n');
      out.capTampered = await cap(() => callBin({ name: 'cap-tool', step: 's' }));

      // L3a: same-size in-place overwrite with mtime restored (ctimeMs still advances)
      out.swap1 = await cap(() => callBin({ name: 'swap-tool', step: 's' }));
      const swapStat = fs.statSync(${JSON.stringify(swapPath)});
      const origText = fs.readFileSync(${JSON.stringify(swapPath)}, 'utf8');
      const swappedText = origText.replace('AAAA', 'XXXX');
      if (Buffer.byteLength(swappedText) === Buffer.byteLength(origText)) {
        fs.writeFileSync(${JSON.stringify(swapPath)}, swappedText, 'utf8');
        fs.utimesSync(${JSON.stringify(swapPath)}, swapStat.atime, swapStat.mtime);
      }
      out.swap2 = await cap(() => callBin({ name: 'swap-tool', step: 's' }));

      // L3b: atomic rename onto a new inode with identical size and mtime
      out.ren1 = await cap(() => callBin({ name: 'rename-tool', step: 's' }));
      const renStat = fs.statSync(${JSON.stringify(renamePath)});
      const renOrig = fs.readFileSync(${JSON.stringify(renamePath)}, 'utf8');
      const renTmp = ${JSON.stringify(renamePath)} + '.new';
      fs.writeFileSync(renTmp, renOrig.replace('BBBB', 'YYYY'), 'utf8');
      if (process.platform !== 'win32') fs.chmodSync(renTmp, 0o755);
      fs.utimesSync(renTmp, renStat.atime, renStat.mtime);
      fs.renameSync(renTmp, ${JSON.stringify(renamePath)});
      out.ren2 = await cap(() => callBin({ name: 'rename-tool', step: 's' }));

      // L7: missing cwd, non-scalar env, NUL in env (must NOT echo secret value)
      out.badCwd = await cap(() => callBin({ name: 'sym-ok', step: 's', cwd: ${JSON.stringify(path.join(ROOT, 'no-such-cwd-dir'))} }));
      out.badEnvObj = await cap(() => callBin({ name: 'sym-ok', step: 's', env: { BAD: { nested: 1 } } }));
      out.badEnvNull = await cap(() => callBin({ name: 'sym-ok', step: 's', env: { BAD: null } }));
      out.badEnvNul = await cap(() => callBin({ name: 'sym-ok', step: 's', env: { SECRET_KEY: 'topsecret-value\\0tail' } }));
      console.log(JSON.stringify(out));
    `;
    const run = Bun.spawnSync([process.execPath, '-e', probeCode], {
      env: makeEnv(homeDir, { PATH: `${decoyDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || process.env.Path || ''}` }),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: run.exitCode, stderr: run.stderr.toString('utf8') }).toEqual({ code: 0, stderr: '' });
    const out = JSON.parse(run.stdout.toString('utf8'));

    expect(out.missing).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.missing.message).toContain('bin:missing-tool is not installed with fbin');

    expect(out.legacy).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.legacy.message).toContain('was built before the call/1 protocol or with the deprecated node runtime; set runtime.type: bun (or rust/python), rebuild and reinstall');
    expect(fs.existsSync(legacyMarker)).toBe(false); // NEVER spawned!

    expect(out.gone).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.gone.message).toContain('missing');

    expect(out.symNoProto).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.symNoProto.message).toContain('was built before the call/1 protocol or with the deprecated node runtime; set runtime.type: bun (or rust/python), rebuild and reinstall');

    expect(out.noSha).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.noSha.message).toContain('missing sha256');
    expect(out.strFalseSym).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.strTrueSym).toMatchObject({ ok: false, name: 'BinaryNotCallable' });

    expect(out.symOk).toEqual({ ok: true, value: { sym: true } });
    expect(out.cap1).toEqual({ ok: true, value: { ok: true, got: { a: 1 } } });
    expect(out.cap2).toEqual({ ok: true, value: { ok: true, got: { a: 2 } } });

    expect(out.capTampered).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.capTampered.message).toContain('changed');

    if (!IS_WIN) {
      // On Unix, swapPath is the executable itself so same-size overwrite changes ctimeMs and rename changes ino
      expect(out.swap1).toEqual({ ok: true, value: { v: 'AAAA' } });
      expect(out.swap2).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
      expect(out.swap2.message).toContain('sha256 mismatch');
      expect(out.ren1).toEqual({ ok: true, value: { v: 'BBBB' } });
      expect(out.ren2).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
      expect(out.ren2.message).toContain('sha256 mismatch');
    }

    expect(out.badCwd).toMatchObject({ ok: false, name: 'InputError' });
    expect(out.badCwd.message).toContain('cwd does not exist');
    expect(out.badEnvObj).toMatchObject({ ok: false, name: 'InputError' });
    expect(out.badEnvNull).toMatchObject({ ok: false, name: 'InputError' });
    expect(out.badEnvNul).toMatchObject({ ok: false, name: 'InputError' });
    expect(out.badEnvNul.message).toContain('NUL');
    expect(out.badEnvNul.message).not.toContain('topsecret-value');
  }, 60000);

  test('computed non-object args refused with InputError before spawning; omitted args sends {}', async () => {
    const homeDir = path.join(ROOT, 'home-args');
    fs.mkdirSync(homeDir, { recursive: true });
    const ranMarker = path.join(ROOT, 'args-ran.marker');

    installMockBinary(
      homeDir,
      'echo-args',
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(ranMarker)}, 'yes');
const txt = await new Response(Bun.stdin.stream()).text();
process.stdout.write(JSON.stringify({ received: JSON.parse(txt), argv: process.argv.slice(2) }) + '\\n');`
    );

    const flowDir = makeFlowProject(
      'args-flow',
      `main:
  params:
    - mode: omitted
    - payload: null
  steps:
    - choose:
        switch:
          - condition: e::v.mode === 'omitted'
            steps:
              - call_omitted:
                  call: bin:echo-args
                  result: out
                  return: v::out
          - condition: e::v.mode === 'computed'
            steps:
              - try_call:
                  try:
                    call: bin:echo-args
                    args: e::v.payload
                    result: out
                    return: v::out
                  except:
                    return:
                      caught: true
                      name: e::error.name
                      message: e::error.message
`
    );
    const built = buildFlow(flowDir, homeDir);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });

    const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
    const runner = `
      import Engine from ${JSON.stringify(enginePath)};
      const engine = new Engine();
      const badNull = await engine.run({ mode: 'computed', payload: null });
      const badArr = await engine.run({ mode: 'computed', payload: [1, 2] });
      const badStr = await engine.run({ mode: 'computed', payload: 'nope' });
      const markerBefore = (await import('node:fs')).existsSync(${JSON.stringify(ranMarker)});
      const omitted = await engine.run({ mode: 'omitted' });
      const okObj = await engine.run({ mode: 'computed', payload: { msg: 'héllo 🚀' } });
      console.log(JSON.stringify({ badNull, badArr, badStr, markerBefore, omitted, okObj }));
    `;
    const run = Bun.spawnSync([process.execPath, '-e', runner], {
      env: makeEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: run.exitCode, stderr: run.stderr.toString('utf8') }).toEqual({ code: 0, stderr: '' });
    const out = JSON.parse(run.stdout.toString('utf8'));

    expect(out.badNull).toMatchObject({ caught: true, name: 'InputError' });
    expect(out.badArr).toMatchObject({ caught: true, name: 'InputError' });
    expect(out.badStr).toMatchObject({ caught: true, name: 'InputError' });
    expect(out.markerBefore).toBe(false); // Never spawned for non-object args!
    expect(out.omitted).toEqual({ received: {}, argv: ['--cli-mode', 'call'] });
    expect(out.okObj).toEqual({ received: { msg: 'héllo 🚀' }, argv: ['--cli-mode', 'call'] });
  }, 60000);

  test('process control: timeout + grandchild cleanup, cancellation, maxBytes, crash + 4KiB stderr tail, EPIPE backpressure, stderr prefixing, and post-exit stdout grace', async () => {
    const homeDir = path.join(ROOT, 'home-proc');
    fs.mkdirSync(homeDir, { recursive: true });

    const grandchildPidFile = path.join(ROOT, 'grandchild.pid');
    const cancelGrandchildPidFile = path.join(ROOT, 'cancel-grandchild.pid');

    // 1. Slow binary that spawns a grandchild and logs to stderr
    installMockBinary(
      homeDir,
      'slow-tree',
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const txt = await new Response(Bun.stdin.stream()).text();
const input = JSON.parse(txt);
const child = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
process.stderr.write('line-one\\nline-two');
if (input.pidFile) fs.writeFileSync(input.pidFile, String(child.pid), 'utf8');
await new Promise((r) => setTimeout(r, 30000));
`
    );

    // 2. Crash binary (exit 42 with > 4 KiB stderr, or exit 1 without valid envelope)
    installMockBinary(
      homeDir,
      'crash-tool',
      `const txt = await new Response(Bun.stdin.stream()).text();
const input = JSON.parse(txt);
if (input.mode === 'bad-exit-1') {
  process.stderr.write('plain stderr on exit 1\\n');
  process.stdout.write('not json');
  process.exit(1);
}
if (input.mode === 'big-output') {
  process.stdout.write(JSON.stringify({ pad: 'x'.repeat(2048) }) + '\\n');
  process.exit(0);
}
if (input.mode === 'epipe') {
  // Exit immediately without reading stdin!
  process.stdout.write(JSON.stringify({ error: { message: 'rejected early', name: 'EarlyError', code: 'E_EARLY', status: 400 } }) + '\\n');
  process.exit(1);
}
process.stderr.write('HEAD_' + 'A'.repeat(6000) + '_TAIL_MARKER\\n');
process.exit(42);
`
    );

    // 3. Binary whose grandchild holds stdout open after parent exits 0
    const holderPidFile = path.join(ROOT, 'holder.pid');
    installMockBinary(
      homeDir,
      'stdout-holder',
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const holder = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setTimeout(() => {}, 20000)'], {
  stdio: ['ignore', 'inherit', 'ignore'],
  detached: false,
});
fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid), 'utf8');
process.stdout.write(JSON.stringify({ held: true }) + '\\n');
process.exit(0);
`
    );

    const flowDir = makeFlowProject(
      'proc-flow',
      `main:
  steps:
    - timed:
        call: bin:slow-tree
        timeout: 250ms
        return: v::x
`
    );
    const built = buildFlow(flowDir, homeDir);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });
    const callBinPath = path.join(flowDir, '.workspace', 'src', 'default', 'call-bin.js');

    const probeCode = `
      import { callBin } from ${JSON.stringify(callBinPath)};
      async function cap(fn) {
        try { return { ok: true, value: await fn() }; }
        catch (e) { return { ok: false, name: e.name, code: e.code, status: e.status, message: e.message }; }
      }
      const res = {};
      res.timeout = await cap(() => callBin({
        name: 'slow-tree',
        step: 'price',
        hasArgs: true,
        args: { pidFile: ${JSON.stringify(grandchildPidFile)} },
        timeout: '900ms',
      }));

      const ac = new AbortController();
      const cancelPromise = cap(() => callBin({
        name: 'slow-tree',
        step: 'cancel-step',
        hasArgs: true,
        args: { pidFile: ${JSON.stringify(cancelGrandchildPidFile)} },
        signal: ac.signal,
      }));
      // Wait deterministically until the child has booted and written the grandchild PID before cancelling.
      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline && !(await import('node:fs')).existsSync(${JSON.stringify(cancelGrandchildPidFile)})) {
        await new Promise((r) => setTimeout(r, 25));
      }
      ac.abort();
      res.cancel = await cancelPromise;

      res.crash42 = await cap(() => callBin({ name: 'crash-tool', step: 'crash', hasArgs: true, args: { mode: 'crash' } }));
      res.badExit1 = await cap(() => callBin({ name: 'crash-tool', step: 'crash', hasArgs: true, args: { mode: 'bad-exit-1' } }));
      res.maxBytes = await cap(() => callBin({ name: 'crash-tool', step: 'big', hasArgs: true, args: { mode: 'big-output' }, maxBytes: 256 }));
      // EPIPE / backpressure: send > 256 KiB to a child that exits immediately without reading stdin
      res.epipe = await cap(() => callBin({ name: 'crash-tool', step: 'ep', hasArgs: true, args: { mode: 'epipe', blob: 'Z'.repeat(300 * 1024) } }));
      // Grandchild holding stdout open after parent exit 0 resolves after 5s grace
      const t0 = Date.now();
      res.held = await cap(() => callBin({ name: 'stdout-holder', step: 'hold' }));
      res.heldMs = Date.now() - t0;

      console.log(JSON.stringify(res));
    `;

    const run = Bun.spawnSync([process.execPath, '-e', probeCode], {
      env: makeEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(run.exitCode).toBe(0);
    const out = JSON.parse(run.stdout.toString('utf8'));
    const forwardedStderr = run.stderr.toString('utf8');

    // Verify stderr forwarding prefixed with step name (deterministic: cancel-step waited for pidFile written after stderr)
    expect(forwardedStderr).toContain('[cancel-step] line-one\n[cancel-step] line-two\n');

    // Timeout
    expect(out.timeout).toMatchObject({ ok: false, name: 'BinaryCallError', code: 'TIMEOUT' });
    if (fs.existsSync(grandchildPidFile)) {
      const gpid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
      if (gpid > 0) expect(await waitForPidDead(gpid)).toBe(true);
    }

    // Cancellation
    expect(out.cancel).toMatchObject({ ok: false, name: 'BinaryCallError', code: 'CANCELLED' });
    if (fs.existsSync(cancelGrandchildPidFile)) {
      const cpid = Number(fs.readFileSync(cancelGrandchildPidFile, 'utf8').trim());
      if (cpid > 0) expect(await waitForPidDead(cpid)).toBe(true);
    }

    // Crash exit 42 with last 4 KiB stderr tail (HEAD_ dropped, _TAIL_MARKER kept)
    expect(out.crash42).toMatchObject({ ok: false, name: 'BinaryCallError', code: 42 });
    expect(out.crash42.message).toContain('_TAIL_MARKER');
    expect(out.crash42.message).not.toContain('HEAD_');

    // Exit 1 without valid envelope -> BinaryCallError code 1
    expect(out.badExit1).toMatchObject({ ok: false, name: 'BinaryCallError', code: 1 });
    expect(out.badExit1.message).toContain('plain stderr on exit 1');

    // maxBytes cap
    expect(out.maxBytes).toMatchObject({ ok: false, name: 'BinaryCallError', code: 'OUTPUT_TOO_LARGE' });
    expect(out.maxBytes.message).toContain('output larger than 256');

    // EPIPE backpressure: outcome decided by exit-1 envelope
    expect(out.epipe).toEqual({
      ok: false,
      name: 'EarlyError',
      code: 'E_EARLY',
      status: 400,
      message: 'rejected early',
    });

    // Grandchild holding stdout open: resolved cleanly via 5 s post-exit grace on Unix (not hung for 20s)
    expect(out.held).toEqual({ ok: true, value: { held: true } });
    if (!IS_WIN) expect(out.heldMs).toBeGreaterThanOrEqual(4500);
    expect(out.heldMs).toBeLessThan(15000);
    // Clean up background holder process if still alive
    if (fs.existsSync(holderPidFile)) {
      const hpid = Number(fs.readFileSync(holderPidFile, 'utf8').trim());
      if (hpid > 0) {
        try { process.kill(hpid, 'SIGKILL'); } catch {}
      }
    }
  }, 60000);

  test('E2E: Bun flow calls fbin-installed Bun node binary AND Bun flow binary (success, FlowError except:, ValidationError, stderr, env/cwd)', () => {
    const homeDir = path.join(ROOT, 'home-e2e');
    fs.mkdirSync(homeDir, { recursive: true });
    const env = makeEnv(homeDir);

    // 1. Build & install a real Bun node binary with input schema + FlowError + console.log stdout diversion
    const nodeDir = path.join(ROOT, 'fx-rate');
    fs.mkdirSync(path.join(nodeDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(nodeDir, 'fnode.yml'),
      `name: fx-rate
version: "1.0.0"
input:
  type: object
  required: [from, to]
  properties:
    from: { type: string }
    to: { type: string }
    fail: { type: boolean }
features:
  runtime:
    type: bun
  cli:
    enabled: true
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(nodeDir, 'src', 'index.js'),
      `export default async function ({ from, to, fail }) {
  console.log('diverted-from-core', from, to);
  process.stderr.write('stderr-from-core\\n');
  if (fail) {
    const err = new Error('Pair ' + from + '/' + to + ' unavailable');
    err.name = 'RateError';
    err.code = 'NO_PAIR';
    err.status = 503;
    throw err;
  }
  return {
    pair: from + '/' + to,
    rate: 38.5,
    envTag: process.env.FX_TAG || null,
    cwdBase: (await import('node:path')).basename(process.cwd()),
  };
}
`,
      'utf8'
    );

    const buildNode = Bun.spawnSync([process.execPath, FNODE_CLI, 'build'], {
      cwd: nodeDir,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: buildNode.exitCode, out: buildNode.stdout.toString(), err: buildNode.stderr.toString() }).toMatchObject({ code: 0 });

    const instNode = Bun.spawnSync([process.execPath, FNODE_CLI, 'install', '--yes', '--name', 'fx-rate'], {
      cwd: nodeDir,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: instNode.exitCode, out: instNode.stdout.toString(), err: instNode.stderr.toString() }).toMatchObject({ code: 0 });

    // 2. Build & install a real Bun flow binary (verifies flow calling compiled flow binary!)
    const subFlowDir = makeFlowProject(
      'sub-flow-bin',
      `main:
  params:
    - amount: 1
  steps:
    - compute:
        assign:
          - doubled: e::v.amount * 2
        return:
          doubled: v::doubled
`,
      '  cli:\n    enabled: true\n'
    );
    const buildSubFlow = buildFlow(subFlowDir, homeDir, []);
    expect({ code: buildSubFlow.code, said: buildSubFlow.code === 0 ? '' : buildSubFlow.said }).toEqual({ code: 0, said: '' });

    const instSubFlow = Bun.spawnSync([process.execPath, FNET_CLI, 'install', '--yes', '--name', 'sub-flow-bin'], {
      cwd: subFlowDir,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: instSubFlow.exitCode, out: instSubFlow.stdout.toString(), err: instSubFlow.stderr.toString() }).toMatchObject({ code: 0 });

    // 3. Build caller Bun flow invoking both `bin:fx-rate` and `bin:sub-flow-bin`
    const workSubDir = path.join(ROOT, 'custom-cwd');
    fs.mkdirSync(workSubDir, { recursive: true });
    const callerDir = makeFlowProject(
      'caller-flow',
      `main:
  params:
    - mode: ok
  steps:
    - dispatch:
        switch:
          - condition: e::v.mode === 'ok'
            steps:
              - price:
                  call: bin:fx-rate
                  args: { from: EUR, to: TRY }
                  timeout: 30s
                  env: { FX_TAG: live }
                  cwd: ${JSON.stringify(workSubDir)}
                  result: quote
              - scale:
                  call: bin:sub-flow-bin
                  args: { amount: 21 }
                  timeout: 30s
                  result: scaled
                  return:
                    quote: v::quote
                    scaled: v::scaled
          - condition: e::v.mode === 'flow-error'
            steps:
              - guarded:
                  try:
                    call: bin:fx-rate
                    args: { from: EUR, to: XYZ, fail: true }
                    return: v::never
                  except:
                    return:
                      caught: true
                      name: e::error.name
                      code: e::error.code
                      status: e::error.status
                      message: e::error.message
          - condition: e::v.mode === 'validation'
            steps:
              - guarded_val:
                  try:
                    call: bin:fx-rate
                    args: { from: EUR }
                    return: v::never
                  except:
                    return:
                      caught: true
                      name: e::error.name
                      message: e::error.message
`,
      '  cli:\n    enabled: true\n'
    );
    const builtCaller = buildFlow(callerDir, homeDir, ['--mode', 'build']);
    expect({ code: builtCaller.code, said: builtCaller.code === 0 ? '' : builtCaller.said }).toEqual({ code: 0, said: '' });

    const cliDist = path.join(callerDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');
    expect(fs.existsSync(cliDist)).toBe(true);

    // Run ok mode via built CLI (--cli-mode call!)
    const rOk = Bun.spawnSync([process.execPath, cliDist, '--cli-mode', 'call'], {
      env,
      stdin: Buffer.from(JSON.stringify({ mode: 'ok' }) + '\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: rOk.exitCode, stdout: rOk.stdout.toString(), stderr: rOk.stderr.toString() }).toMatchObject({ code: 0 });
    expect(JSON.parse(rOk.stdout.toString('utf8'))).toEqual({
      quote: {
        pair: 'EUR/TRY',
        rate: 38.5,
        envTag: 'live',
        cwdBase: 'custom-cwd',
      },
      scaled: { doubled: 42 },
    });
    const okStderr = rOk.stderr.toString('utf8');
    expect(okStderr).toContain('[price] diverted-from-core EUR TRY');
    expect(okStderr).toContain('[price] stderr-from-core');

    // Run flow-error mode -> except: catches structured FlowError facts
    const rErr = Bun.spawnSync([process.execPath, cliDist, '--cli-mode', 'call'], {
      env,
      stdin: Buffer.from(JSON.stringify({ mode: 'flow-error' }) + '\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(rErr.exitCode).toBe(0);
    expect(JSON.parse(rErr.stdout.toString('utf8'))).toEqual({
      caught: true,
      name: 'RateError',
      code: 'NO_PAIR',
      status: 503,
      message: 'Pair EUR/XYZ unavailable',
    });

    // Run validation error mode -> except: catches ValidationError
    const rVal = Bun.spawnSync([process.execPath, cliDist, '--cli-mode', 'call'], {
      env,
      stdin: Buffer.from(JSON.stringify({ mode: 'validation' }) + '\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(rVal.exitCode).toBe(0);
    const valOut = JSON.parse(rVal.stdout.toString('utf8'));
    expect(valOut.caught).toBe(true);
    expect(valOut.name).toBe('ValidationError');
  }, 180000);

  test('L1: stderr prefix inside try: and retry: uses the call step own key', () => {
    const homeDir = path.join(ROOT, 'home-l1');
    fs.mkdirSync(homeDir, { recursive: true });
    installMockBinary(
      homeDir,
      'noisy-l1',
      `const txt = await new Response(Bun.stdin.stream()).text();
const { tag } = JSON.parse(txt);
process.stderr.write('hello-' + tag + '\\n');
process.stdout.write(JSON.stringify({ ok: true, tag }) + '\\n');`
    );

    const flowDir = makeFlowProject(
      'l1-prefix-flow',
      `main:
  steps:
    - fetch_guarded:
        try:
          call: bin:noisy-l1
          args: { tag: from-try }
          result: a
        except:
          return: { err: true }
    - fetch_retried:
        retry: 2
        call: bin:noisy-l1
        args: { tag: from-retry }
        result: b
        return: { a: v::a, b: v::b }
`
    );
    const built = buildFlow(flowDir, homeDir);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });

    const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
    const run = Bun.spawnSync(
      [process.execPath, '-e', `import Engine from ${JSON.stringify(enginePath)}; console.log(JSON.stringify(await new Engine().run()));`],
      { env: makeEnv(homeDir), stdout: 'pipe', stderr: 'pipe' }
    );
    expect(run.exitCode).toBe(0);
    const stderr = run.stderr.toString('utf8');
    expect(stderr).toContain('[fetch_guarded] hello-from-try\n');
    expect(stderr).not.toContain('[try] hello-from-try');
    expect(stderr).toContain('[fetch_retried] hello-from-retry\n');
    expect(stderr).not.toContain('[fetch_retried_retryable]');
  }, 60000);

  test('M1/N1: grandchild holding stderr open after exit 0 resolves promptly without 5 s delay and flow exits immediately (not 15 s)', () => {
    const homeDir = path.join(ROOT, 'home-m1');
    fs.mkdirSync(homeDir, { recursive: true });
    const holderPidFile = path.join(ROOT, 'm1-stderr-holder.pid');
    installMockBinary(
      homeDir,
      'stderr-holder',
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const holder = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setTimeout(() => {}, 15000)'], {
  stdio: ['ignore', 'ignore', 'inherit'],
  detached: false,
});
fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid), 'utf8');
process.stderr.write('before-exit\\n');
process.stdout.write(JSON.stringify({ ok: 'm1' }) + '\\n');
process.exit(0);`
    );

    const flowDir = makeFlowProject(
      'm1-flow',
      `main:
  steps:
    - call_holder:
        call: bin:stderr-holder
        result: out
        return: v::out
`
    );
    const built = buildFlow(flowDir, homeDir);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });
    const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');

    const t0 = Date.now();
    const run = Bun.spawnSync(
      [process.execPath, '-e', `import Engine from ${JSON.stringify(enginePath)}; console.log(JSON.stringify(await new Engine().run()));`],
      { env: makeEnv(homeDir), stdout: 'pipe', stderr: 'pipe' }
    );
    const elapsed = Date.now() - t0;

    if (fs.existsSync(holderPidFile)) {
      const hpid = Number(fs.readFileSync(holderPidFile, 'utf8').trim());
      if (hpid > 0) {
        try { process.kill(hpid, 'SIGKILL'); } catch {}
      }
    }

    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString('utf8').trim())).toEqual({ ok: 'm1' });
    expect(run.stderr.toString('utf8')).toContain('[call_holder] before-exit');
    // N1/M1: On exit 0, step resolves on exit + stdout closed (<= 50 ms stderr drain) and
    // destroys stderr so the flow exits promptly — neither 5 s nor 15 s!
    expect(elapsed).toBeLessThan(2500);
  }, 30000);

  test.skipIf(IS_WIN)('H1/H2/N2/N3: parent SIGINT leaves call pending (no except:/next steps), re-raises 130 in default and --cli-mode call; 2nd SIGINT skips 5s wait; refd SIGKILL kills TERM-trapping grandchild', async () => {
    const homeDir = path.join(ROOT, 'home-sig');
    fs.mkdirSync(homeDir, { recursive: true });

    // Binary that traps SIGTERM if requested, writes readyFile + grandchildPidFile
    installMockBinary(
      homeDir,
      'sig-worker',
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const txt = await new Response(Bun.stdin.stream()).text();
const cfg = JSON.parse(txt);
if (cfg.trapTerm) {
  process.on('SIGTERM', () => {});
}
let gpid = 0;
if (cfg.spawnTrappingGrandchild) {
  const g = spawn(${JSON.stringify(process.execPath)}, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  gpid = g.pid;
  if (cfg.grandchildPidFile) fs.writeFileSync(cfg.grandchildPidFile, String(gpid), 'utf8');
}
if (cfg.readyFile) fs.writeFileSync(cfg.readyFile, String(process.pid), 'utf8');
await new Promise((r) => setTimeout(r, 30000));
`
    );

    const flowDir = makeFlowProject(
      'sig-flow',
      `main:
  params:
    - readyFile: ""
    - secondLog: ""
    - trapTerm: false
    - spawnTrappingGrandchild: false
    - grandchildPidFile: ""
    - mode: try-except
  steps:
    - pick:
        switch:
          - condition: e::v.mode === 'no-except'
            steps:
              - bare_call:
                  call: bin:sig-worker
                  args:
                    readyFile: v::readyFile
                    trapTerm: v::trapTerm
                    spawnTrappingGrandchild: v::spawnTrappingGrandchild
                    grandchildPidFile: v::grandchildPidFile
                  return: v::x
          - condition: e::v.mode === 'timeout-trapping'
            steps:
              - timed_call:
                  try:
                    call: bin:sig-worker
                    args:
                      readyFile: v::readyFile
                      spawnTrappingGrandchild: true
                      grandchildPidFile: v::grandchildPidFile
                    timeout: 400ms
                    return: { never: true }
                  except:
                    return: { caught: e::error.code }
    - guarded_call:
        try:
          call: bin:sig-worker
          args:
            readyFile: v::readyFile
            trapTerm: v::trapTerm
          return: { ok: true }
        except:
          steps:
            - record_err:
                call: use:e::globalThis.__recordExcept
                args:
                  name: e::error.name
                  code: e::error.code
            - try_second:
                try:
                  call: bin:sig-worker
                  args: {}
                  return: { secondRan: true }
                except:
                  call: use:e::globalThis.__recordSecond
                  args:
                    name: e::error.name
                    code: e::error.code
                  return: { swallowed: true }
`,
      '  cli:\n    enabled: true\n'
    );
    const built = buildFlow(flowDir, homeDir, ['--mode', 'build']);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });
    const enginePath = path.join(flowDir, '.workspace', 'src', 'default', 'index.js');
    const cliDist = path.join(flowDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

    // H1a / N2: SIGINT during try/except leaves call pending so neither except: nor any further step runs,
    // even while waiting for a TERM-trapping child/grandchild, and re-raises SIGINT (never rc=0!)
    const readyA = path.join(ROOT, 'h1a.ready');
    const logA = path.join(ROOT, 'h1a.log.json');
    const runnerA = `
      import fs from 'node:fs';
      import Engine from ${JSON.stringify(enginePath)};
      const log = {};
      globalThis.__recordExcept = (x) => { log.first = x; fs.writeFileSync(${JSON.stringify(logA)}, JSON.stringify(log)); };
      globalThis.__recordSecond = (x) => { log.second = x; fs.writeFileSync(${JSON.stringify(logA)}, JSON.stringify(log)); };
      await new Engine().run({ mode: 'try-except', readyFile: ${JSON.stringify(readyA)} });
    `;
    const childA = Bun.spawn([process.execPath, '-e', runnerA], { env: makeEnv(homeDir), stdout: 'pipe', stderr: 'pipe' });
    const waitA = Date.now() + 5000;
    while (Date.now() < waitA && !fs.existsSync(readyA)) await new Promise((r) => setTimeout(r, 25));
    expect(fs.existsSync(readyA)).toBe(true);
    const workerPidA = Number(fs.readFileSync(readyA, 'utf8').trim());
    process.kill(childA.pid, 'SIGINT');
    await childA.exited;
    expect(childA.signalCode === 'SIGINT' || childA.exitCode === 130).toBe(true);
    expect(await waitForPidDead(workerPidA)).toBe(true);
    expect(fs.existsSync(logA)).toBe(false);

    // H1b: SIGINT on flow CLI WITHOUT except: exits with SIGINT (130), NOT exit 1
    const readyB = path.join(ROOT, 'h1b.ready');
    const childB = Bun.spawn([process.execPath, cliDist, '--mode', 'no-except', '--readyFile', readyB], {
      env: makeEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const waitB = Date.now() + 5000;
    while (Date.now() < waitB && !fs.existsSync(readyB)) await new Promise((r) => setTimeout(r, 25));
    expect(fs.existsSync(readyB)).toBe(true);
    process.kill(childB.pid, 'SIGINT');
    await childB.exited;
    expect(childB.signalCode === 'SIGINT' || childB.exitCode === 130).toBe(true);

    // N3: SIGINT on flow CLI in `--cli-mode call` re-raises SIGINT (130) with NO CANCELLED error envelope
    const readyCall = path.join(ROOT, 'n3-call.ready');
    const childCall = Bun.spawn([process.execPath, cliDist, '--cli-mode', 'call'], {
      env: makeEnv(homeDir),
      stdin: Buffer.from(JSON.stringify({ mode: 'no-except', readyFile: readyCall }) + '\n'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const waitCall = Date.now() + 5000;
    while (Date.now() < waitCall && !fs.existsSync(readyCall)) await new Promise((r) => setTimeout(r, 25));
    expect(fs.existsSync(readyCall)).toBe(true);
    const workerPidCall = Number(fs.readFileSync(readyCall, 'utf8').trim());
    process.kill(childCall.pid, 'SIGINT');
    await childCall.exited;
    const callStdout = await new Response(childCall.stdout).text();
    expect(childCall.signalCode === 'SIGINT' || childCall.exitCode === 130).toBe(true);
    expect(callStdout.trim()).toBe('');
    expect(await waitForPidDead(workerPidCall)).toBe(true);

    // H1c: 2nd SIGINT during 5 s grace (child traps SIGTERM) skips wait, SIGKILLs immediately, exits SIGINT in < 2 s
    const readyC = path.join(ROOT, 'h1c.ready');
    const childC = Bun.spawn([process.execPath, cliDist, '--mode', 'no-except', '--trapTerm', 'true', '--readyFile', readyC], {
      env: makeEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const waitC = Date.now() + 5000;
    while (Date.now() < waitC && !fs.existsSync(readyC)) await new Promise((r) => setTimeout(r, 25));
    expect(fs.existsSync(readyC)).toBe(true);
    const workerPidC = Number(fs.readFileSync(readyC, 'utf8').trim());
    const tSig2 = Date.now();
    process.kill(childC.pid, 'SIGINT');
    await new Promise((r) => setTimeout(r, 150));
    process.kill(childC.pid, 'SIGINT');
    await childC.exited;
    const sig2Elapsed = Date.now() - tSig2;
    expect(childC.signalCode === 'SIGINT' || childC.exitCode === 130).toBe(true);
    expect(sig2Elapsed).toBeLessThan(2500);
    expect(await waitForPidDead(workerPidC)).toBe(true);

    // H2: Timeout with SIGTERM-trapping grandchild -> ref'd escalation kills grandchild even though flow catches TIMEOUT and finishes immediately
    const readyD = path.join(ROOT, 'h2.ready');
    const gpidFileD = path.join(ROOT, 'h2.gpid');
    const runD = Bun.spawnSync(
      [process.execPath, '-e', `import Engine from ${JSON.stringify(enginePath)}; console.log(JSON.stringify(await new Engine().run({ mode: 'timeout-trapping', readyFile: ${JSON.stringify(readyD)}, grandchildPidFile: ${JSON.stringify(gpidFileD)} })));`],
      { env: makeEnv(homeDir), stdout: 'pipe', stderr: 'pipe' }
    );
    expect(runD.exitCode).toBe(0);
    expect(JSON.parse(runD.stdout.toString('utf8').trim())).toEqual({ caught: 'TIMEOUT' });
    expect(fs.existsSync(gpidFileD)).toBe(true);
    const gpidD = Number(fs.readFileSync(gpidFileD, 'utf8').trim());
    expect(gpidD).toBeGreaterThan(0);
    // Grandchild must ALREADY be dead by the time the flow process exited!
    expect(await waitForPidDead(gpidD, 1500)).toBe(true);
  }, 60000);

  test.skipIf(!IS_WIN)('H3/L6 (Windows): <name>/.exe/.cmd lookup, .cmd invocation, % refusal, Python direct spawn bypassing cmd.exe, and taskkill /T /F on timeout', async () => {
    const homeDir = path.join(ROOT, 'home-win');
    fs.mkdirSync(homeDir, { recursive: true });

    const flowDir = makeFlowProject(
      'win-flow',
      `main:
  steps:
    - s:
        call: bin:win-cmd-tool
        return: v::out
`
    );
    const built = buildFlow(flowDir, homeDir);
    expect({ code: built.code, said: built.code === 0 ? '' : built.said }).toEqual({ code: 0, said: '' });
    const callBinPath = path.join(flowDir, '.workspace', 'src', 'default', 'call-bin.js');

    // 1. Plain .cmd invocation + <name>.cmd fallback lookup
    installMockBinary(
      homeDir,
      'win-cmd-tool',
      `const txt = await new Response(Bun.stdin.stream()).text();
process.stdout.write(JSON.stringify({ via: 'cmd', got: JSON.parse(txt) }) + '\\n');`
    );

    // 2. Real compiled .exe takes precedence over .cmd when both exist (<name> -> .exe -> .cmd)
    const binDir = path.join(homeDir, '.fnet', 'bin');
    const exeSrc = path.join(ROOT, 'prio-tool-src.js');
    fs.writeFileSync(
      exeSrc,
      `const txt = await new Response(Bun.stdin.stream()).text();
process.stdout.write(JSON.stringify({ via: 'exe', got: JSON.parse(txt) }) + '\\n');\n`,
      'utf8'
    );
    const exeReal = path.join(binDir, 'prio-tool.exe');
    const compExe = Bun.spawnSync([process.execPath, 'build', '--compile', exeSrc, '--outfile', exeReal], {
      env: makeEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: compExe.exitCode, err: compExe.stderr.toString('utf8') }).toMatchObject({ code: 0 });
    const cmdDummy = path.join(binDir, 'prio-tool.cmd');
    fs.writeFileSync(cmdDummy, '@echo {"via":"cmd"}\r\n', 'utf8');

    // 3. Non-Python .cmd path containing '%' must be refused with BinaryNotCallable (L6)
    const pctDir = path.join(ROOT, 'dir%TEMP%win');
    fs.mkdirSync(pctDir, { recursive: true });
    const pctCmd = path.join(pctDir, 'unsafe.cmd');
    fs.writeFileSync(pctCmd, '@echo {"bad":true}\r\n', 'utf8');

    // 4. Python record whose .cmd path contains '%' bypasses cmd.exe and spawns record.python directly (L6)
    const pyWs = path.join(ROOT, 'py%TEMP%ws', '.workspace');
    const pyCliIndex = path.join(pyWs, 'src', 'cli', 'index.py');
    fs.mkdirSync(path.dirname(pyCliIndex), { recursive: true });
    fs.mkdirSync(path.join(pyWs, '.bin'), { recursive: true });
    // Use Bun as the recorded "python" executable so this runs cleanly even if python.exe is not installed
    fs.writeFileSync(
      pyCliIndex,
      `const txt = await new Response(Bun.stdin.stream()).text();
process.stdout.write(JSON.stringify({ direct: true, pythonpath: process.env.PYTHONPATH, got: JSON.parse(txt) }) + '\\n');\n`,
      'utf8'
    );
    const pyCmdSource = path.join(pyWs, '.bin', 'py-direct.cmd');
    fs.writeFileSync(pyCmdSource, '@echo SHOULD_NOT_USE_CMD\r\n', 'utf8');
    const pyInstalledCmd = path.join(pctDir, 'py-direct.cmd');
    fs.copyFileSync(pyCmdSource, pyInstalledCmd);

    // 5. Slow Windows binary spawning a grandchild to verify taskkill /T /F kills both on timeout
    const winGpidFile = path.join(ROOT, 'win-grandchild.pid');
    installMockBinary(
      homeDir,
      'win-slow-tree',
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';
const child = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(winGpidFile)}, String(child.pid), 'utf8');
await new Promise((r) => setTimeout(r, 30000));`
    );

    const metaFile = path.join(homeDir, '.fnet', 'metadata', 'binaries.json');
    const reg = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    reg.binaries['prio-tool.exe'] = { path: exeReal, sha256: sha256File(exeReal), protocols: ['call/1'], isSymlink: false };
    reg.binaries['prio-tool.cmd'] = { path: cmdDummy, sha256: sha256File(cmdDummy), protocols: ['call/1'], isSymlink: false };
    reg.binaries['pct-cmd.cmd'] = { path: pctCmd, sha256: sha256File(pctCmd), protocols: ['call/1'], isSymlink: false };
    reg.binaries['py-direct.cmd'] = {
      path: pyInstalledCmd,
      source: pyCmdSource,
      sha256: sha256File(pyInstalledCmd),
      protocols: ['call/1'],
      runtime: 'python',
      python: process.execPath,
      isSymlink: false,
    };
    fs.writeFileSync(metaFile, JSON.stringify(reg, null, 2), 'utf8');

    const probeCode = `
      import { callBin } from ${JSON.stringify(callBinPath)};
      async function cap(fn) {
        try { return { ok: true, value: await fn() }; }
        catch (e) { return { ok: false, name: e.name, code: e.code, message: e.message }; }
      }
      const out = {};
      out.cmdOk = await cap(() => callBin({ name: 'win-cmd-tool', step: 'w', hasArgs: true, args: { x: 7 } }));
      out.exeFirst = await cap(() => callBin({ name: 'prio-tool', step: 'w', hasArgs: true, args: { k: 9 } }));
      out.pctRefused = await cap(() => callBin({ name: 'pct-cmd', step: 'w' }));
      out.pyDirect = await cap(() => callBin({ name: 'py-direct', step: 'w', hasArgs: true, args: { ok: 1 } }));
      out.timeout = await cap(() => callBin({ name: 'win-slow-tree', step: 'w', timeout: '2500ms' }));
      console.log(JSON.stringify(out));
    `;
    const run = Bun.spawnSync([process.execPath, '-e', probeCode], {
      env: makeEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect({ code: run.exitCode, stderr: run.stderr.toString('utf8') }).toEqual({ code: 0, stderr: '' });
    const out = JSON.parse(run.stdout.toString('utf8'));

    expect(out.cmdOk).toEqual({ ok: true, value: { via: 'cmd', got: { x: 7 } } });
    // Real compiled prio-tool.exe was selected before prio-tool.cmd and executed cleanly
    expect(out.exeFirst).toEqual({ ok: true, value: { via: 'exe', got: { k: 9 } } });
    expect(out.pctRefused).toMatchObject({ ok: false, name: 'BinaryNotCallable' });
    expect(out.pctRefused.message).toContain('%');
    expect(out.pyDirect).toEqual({
      ok: true,
      value: { direct: true, pythonpath: path.join(pyWs, 'src'), got: { ok: 1 } },
    });
    expect(out.timeout).toMatchObject({ ok: false, name: 'BinaryCallError', code: 'TIMEOUT' });
    // Unconditional: prove the grandchild actually spawned AND was killed by taskkill /T /F
    expect(fs.existsSync(winGpidFile)).toBe(true);
    const wgpid = Number(fs.readFileSync(winGpidFile, 'utf8').trim());
    expect(wgpid).toBeGreaterThan(0);
    expect(await waitForPidDead(wgpid, 5000)).toBe(true);
  }, 60000);
});
