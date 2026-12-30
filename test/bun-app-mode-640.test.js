import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runAll, ask, multipart, start, stop } from './helpers/page-contract.js';
import { callApi } from '../template/fnet/bun/src/default/call-api.js';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');
const FIXTURE_DIR = path.resolve(import.meta.dir, 'fixtures', 'page-contract');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function makeTempCopy(srcDir, prefix = 'fnet-bun-app-640-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  copyDir(srcDir, dir);
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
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
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function findWorkspaceDir(projectDir) {
  const wsRoot = path.join(projectDir, '.workspace');
  const entries = fs.readdirSync(wsRoot).filter((n) => !n.startsWith('.'));
  if (entries.length !== 1) {
    throw new Error(`Expected 1 workspace under ${wsRoot}, found ${entries.join(', ')}`);
  }
  return path.join(wsRoot, entries[0]);
}

function findCompiledBinary(projectDir) {
  const wsDir = findWorkspaceDir(projectDir);
  const binDir = path.join(wsDir, '.bin');
  if (fs.existsSync(binDir)) {
    for (const e of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (e.isFile() && !e.name.endsWith('.fbin.json') && !e.name.endsWith('.map')) {
        return path.join(binDir, e.name);
      }
    }
  }
  throw new Error(`Could not locate compiled binary under ${binDir}`);
}

describe('#640 Commit 3: call-api.js unit tests', () => {
  const origFetch = globalThis.fetch;

  test('sends JSON POST to api/<flow>, handles 204 void, and throws structured refusal errors', async () => {
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url, init });
      if (url === 'api/echo') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'api/nothing') {
        return new Response(null, { status: 204 });
      }
      if (url === 'api/refuse') {
        return new Response(JSON.stringify({ error: 'flow.refused', name: 'claim.exists' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    };
    try {
      const res = await callApi({ flow: 'echo', hasArgs: true, args: { a: 1, note: 'çğ' } });
      expect(res).toEqual({ ok: true });
      expect(seen[0].url).toBe('api/echo');
      expect(seen[0].init.method).toBe('POST');
      expect(seen[0].init.headers['content-type']).toBe('application/json');
      expect(seen[0].init.body).toBeInstanceOf(Uint8Array);
      expect(JSON.parse(new TextDecoder().decode(seen[0].init.body))).toEqual({ a: 1, note: 'çğ' });

      const empty = await callApi({ flow: 'nothing' });
      expect(empty).toBeUndefined();

      let caught;
      try {
        await callApi({ flow: 'refuse', hasArgs: true, args: {} });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect(caught.status).toBe(409);
      expect(caught.code).toBe('flow.refused');
      expect(caught.name).toBe('claim.exists');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('encodes File values into a single Uint8Array multipart body with RFC 6901 pointers and enforces 64-file cap', async () => {
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = { url, init };
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    try {
      const file1 = new File([new Uint8Array([1, 2, 3])], 'şema ü.png', { type: 'image/png' });
      const file2 = new File(['hello'], 'b.txt', { type: 'text/plain' });
      await callApi({
        flow: 'upload',
        hasArgs: true,
        args: { 'a/b~c': file1, photos: [file2], note: 'çok' },
      });
      expect(captured.init.body).toBeInstanceOf(Uint8Array);
      expect(captured.init.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
      const raw = new TextDecoder('utf-8').decode(captured.init.body);
      expect(raw).toContain('name="args"');
      expect(raw).toContain('{"a/b~c":null,"photos":[null],"note":"çok"}');
      expect(raw).toContain('name="/a~1b~0c"; filename="şema ü.png"');
      expect(raw).toContain('name="/photos/0"; filename="b.txt"');

      const tooMany = Array.from({ length: 65 }, (_, i) => new File(['x'], `f${i}.txt`));
      await expect(callApi({ flow: 'upload', hasArgs: true, args: { files: tooMany } })).rejects.toThrow(/64/);

      const rawBlob = new Blob([new Uint8Array([9, 8, 7])], { type: 'application/octet-stream' });
      await callApi({ flow: 'upload', hasArgs: true, args: { blob: rawBlob } });
      const blobRaw = new TextDecoder('utf-8').decode(captured.init.body);
      expect(blobRaw).toContain('{"blob":null}');
      expect(blobRaw).toContain('name="/blob"; filename="file-0"');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('#640 Commit 3: Bun --cli-mode app contract (interpreted + compiled)', () => {
  test('page-contract.js passes 100% on Bun interpreted CLI and compiled binary from neutral cwd', async () => {
    const proj = makeTempCopy(FIXTURE_DIR);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-page-contract-bun-'));
    const neutralCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-neutral-cwd-'));
    try {
      const build = runFnet(['build', '--ftag', 'bun'], proj.dir, 120_000);
      expect({ status: build.status, stderr: build.stderr, stdout: build.stdout.slice(-1000) }).toMatchObject({ status: 0 });

      const wsDir = findWorkspaceDir(proj.dir);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
      expect(fs.existsSync(entry)).toBe(true);

      const interpreted = await runAll({
        command: [process.execPath, entry],
        envName: 'PAGE_CONTRACT_PORT',
        cwd: neutralCwd,
        tmp,
        runtime: 'bun',
      });
      const interpFails = interpreted.filter((r) => !r.ok);
      if (interpFails.length > 0) {
        console.log('INTERPRETED FAILURES:', interpFails);
      }
      expect(interpFails).toEqual([]);
      expect(interpreted.length).toBeGreaterThanOrEqual(90);

      // Own "constructor" slot is allowed via hasOwnProperty; missing "constructor" is still refused.
      const ownCheck = await start([process.execPath, entry], ['--cli-port', '0'], { cwd: neutralCwd });
      try {
        const okMp = multipart({ constructor: null }, [{ at: '/constructor', name: 'c.txt', bytes: Buffer.from('ok') }]);
        const okRes = await ask(ownCheck.port, { method: 'POST', target: '/api/echo', headers: { 'Content-Type': okMp.type }, body: okMp.body });
        expect(okRes.status).toBe(200);
        expect(JSON.parse(okRes.text).constructor.name).toBe('c.txt');
        const badMp = multipart({}, [{ at: '/constructor', name: 'c.txt', bytes: Buffer.from('no') }]);
        const badRes = await ask(ownCheck.port, { method: 'POST', target: '/api/echo', headers: { 'Content-Type': badMp.type }, body: badMp.body });
        expect(badRes.status).toBe(400);
      } finally {
        await stop(ownCheck);
      }

      const compile = runFnet(['cli:compile', '--ftag', 'bun'], proj.dir, 120_000);
      expect({ status: compile.status, stderr: compile.stderr, stdout: compile.stdout.slice(-1000) }).toMatchObject({ status: 0 });

      const binPath = findCompiledBinary(proj.dir);
      expect(fs.existsSync(binPath)).toBe(true);

      // Copy the compiled binary out and delete the entire workspace so the test proves
      // dist/app assets are truly embedded inside the standalone executable ($bunfs).
      const isolatedBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bin-only-'));
      const isolatedBin = path.join(isolatedBinDir, path.basename(binPath));
      try {
        fs.copyFileSync(binPath, isolatedBin);
        fs.chmodSync(isolatedBin, 0o755);
        proj.cleanup();

        const compiled = await runAll({
          command: [isolatedBin],
          envName: 'PAGE_CONTRACT_PORT',
          cwd: neutralCwd,
          tmp,
          runtime: 'bun',
        });
        const compFails = compiled.filter((r) => !r.ok);
        if (compFails.length > 0) {
          console.log('COMPILED FAILURES:', compFails);
        }
        expect(compFails).toEqual([]);
        expect(compiled.length).toBe(interpreted.length);
      } finally {
        fs.rmSync(isolatedBinDir, { recursive: true, force: true });
      }
    } finally {
      proj.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(neutralCwd, { recursive: true, force: true });
    }
  }, 180_000);

  test('Bun project without features.cli.app emits no app-assets.js and no app mode import', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-no-app-640-'));
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: plain-bun
features:
  runtime:
    type: bun
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
`, 'utf8');
      const res = runFnet(['build', '--ftag', 'bun', '--no-run'], proj, 60_000);
      // Either --no-run is supported or ignore; verify generated workspace directly
      const wsRoot = path.join(proj, '.workspace');
      if (!fs.existsSync(wsRoot)) {
        const res2 = runFnet(['build', '--ftag', 'bun'], proj, 60_000);
        expect({ status: res2.status, stderr: res2.stderr }).toMatchObject({ status: 0 });
      }
      const wsDir = findWorkspaceDir(proj);
      expect(fs.existsSync(path.join(wsDir, 'src', 'cli', 'app-assets.js'))).toBe(false);
      const cliIndex = fs.readFileSync(path.join(wsDir, 'src', 'cli', 'index.js'), 'utf8');
      expect(cliIndex).not.toContain('APP_ASSETS');
      expect(cliIndex).not.toContain('appMode');
      expect(cliIndex).not.toContain('case "app"');
      expect(cliIndex).not.toContain("case 'app'");
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 120_000);

  test('api: step evaluates args and fails to build on a broken template expression', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-api-bad-args-640-'));
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: bad-api-args
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: true
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - bad:
        call: api:echo
        args:
          note: "e::\`unclosed"
echo:
  params:
    - note
  steps:
    - done:
        return: v::note
`, 'utf8');
      const res = runFnet(['build', '--ftag', 'bun'], proj, 60_000);
      expect(res.status).not.toBe(0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  }, 120_000);

  test('Bun malformed Host returns 421 with security headers, trailing-slash Origin returns 403, and SIGHUP kills child', async () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-guards-sighup-640-'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-bun-sigmarks-640-'));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'fnet.yml'), `name: bun-guards-640
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: true
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'index.yml'), `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - a:
        call: api:echo
    - b:
        call: api:spawn-kid
echo:
  steps:
    - done:
        return: ok
spawn-kid:
  params:
    - mark
  steps:
    - run:
        call: kid
        args:
          mark: v::mark
`, 'utf8');
      fs.writeFileSync(path.join(proj, 'src', 'kid.js'), `import fs from 'node:fs';
import { spawn } from 'node:child_process';
export default async function ({ mark }) {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  fs.writeFileSync(mark, String(child.pid));
  await new Promise((r) => child.once('exit', r));
  return null;
}
`, 'utf8');
      const build = runFnet(['build', '--ftag', 'bun'], proj, 60_000);
      expect({ status: build.status, stderr: build.stderr }).toMatchObject({ status: 0 });
      const wsDir = findWorkspaceDir(proj);
      const entry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');

      const p = await start([process.execPath, entry], ['--cli-port', '0']);
      try {
        for (const badHost of ['a@127.0.0.1:3000', '127.0.0.1:x']) {
          const r = await ask(p.port, { method: 'POST', target: '/api/echo', host: badHost, headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{}') });
          expect(r.status).toBe(421);
          expect(JSON.parse(r.text)).toEqual({ error: 'host.unknown' });
          expect(r.headers['cache-control']).toBe('no-store');
          expect(r.headers['x-content-type-options']).toBe('nosniff');
        }
        const slashOrigin = await ask(p.port, {
          method: 'POST',
          target: '/api/echo',
          headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${p.port}/` },
          body: Buffer.from('{}'),
        });
        expect(slashOrigin.status).toBe(403);
        expect(JSON.parse(slashOrigin.text)).toEqual({ error: 'request.forged' });
      } finally {
        await stop(p);
      }

      if (process.platform !== 'win32') {
        const mark = path.join(tmp, 'bun-kid-SIGHUP');
        const p2 = await start([process.execPath, entry], ['--cli-port', '0']);
        try {
          ask(p2.port, { method: 'POST', target: '/api/spawn-kid', headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify({ mark })) }).catch(() => null);
          const until = Date.now() + 5000;
          while (Date.now() < until && !(fs.existsSync(mark) && fs.readFileSync(mark, 'utf8').trim())) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const pid = Number(fs.readFileSync(mark, 'utf8').trim());
          p2.child.kill('SIGHUP');
          await Promise.race([p2.ended, new Promise((r) => setTimeout(r, 5000))]);
          const deadBy = Date.now() + 2000;
          while (Date.now() < deadBy && alive(pid)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const stillAlive = alive(pid);
          if (stillAlive) { try { process.kill(pid, 'SIGTERM'); } catch {} }
          expect(stillAlive).toBe(false);
        } finally {
          await stop(p2);
        }
      }
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
