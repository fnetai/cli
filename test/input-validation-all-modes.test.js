import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseRustcVersion, assertRustcMsrv } from '../src/builder/runtimes/rust/api/run-cargo-build.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

const SENTINEL = 'SENSITIVE_SENTINEL_123';

function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

async function runCmd(cmd, args, { cwd, stdin, env } = {}) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

async function startServer(cmd, args, { cwd, portPattern }) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const reader = proc.stdout.getReader();
  const errReader = proc.stderr.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let errBuf = '';
  const drainErr = (async () => {
    try {
      while (true) {
        const { value, done } = await errReader.read();
        if (done) break;
        errBuf += decoder.decode(value, { stream: true });
      }
    } catch {}
  })();
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const m = portPattern.exec(buf);
      if (m) {
        return { proc, port: Number(m[1]), reader, errReader, drainErr };
      }
    }
    await drainErr;
    throw new Error(`Server did not report port in time. stdout=${buf} stderr=${errBuf}`);
  } catch (err) {
    proc.kill();
    throw err;
  }
}

async function stopServer(srv) {
  try {
    srv.proc.kill();
  } catch {}
  try {
    await srv.reader.cancel();
  } catch {}
  try {
    await srv.errReader.cancel();
  } catch {}
  try {
    await srv.proc.exited;
  } catch {}
}

function makeNodeFiles(runtime, { validateInput } = {}) {
  const runtimeLines = [
    `  s::runtime.type: ${runtime}`,
    ...(runtime === 'rust' ? ['  s::runtime.profile: debug'] : []),
    ...(validateInput === false ? ['  s::runtime.validate_input: false'] : []),
  ];
  const yml = [
    'name: val-modes',
    'features:',
    ...runtimeLines,
    '  cli:',
    '    enabled: true',
    '    http:',
    '      enabled: true',
    '    webhook:',
    '      enabled: true',
    '    websocket:',
    '      enabled: true',
    '    pipeline:',
    '      enabled: true',
    'input:',
    '  type: object',
    '  required: [name]',
    '  properties:',
    '    name:',
    '      type: string',
    '      pattern: "^[a-z]+$"',
    '    greeting:',
    '      type: string',
    '      default: hello',
    '    count:',
    '      type: integer',
    '      minimum: 1',
    '      default: 2',
  ].join('\n') + '\n';

  if (runtime === 'bun') {
    return {
      'fnode.yml': yml,
      'src/index.js': 'export default async (input) => ({ echo: input });\n',
    };
  }
  return {
    'fnode.yml': yml,
    'src/index.rs': [
      'use serde_json::{json, Value};',
      'pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {',
      '    Ok(json!({ "echo": input }))',
      '}',
      '',
    ].join('\n'),
  };
}

async function exerciseAllModes({ runtime, binCmd, binArgs, cwd, expectValidated }) {
  // 1. default CLI
  const defOk = await runCmd(binCmd, [...binArgs, '--name', 'alice', '--stdout-format', 'json'], { cwd });
  expect(defOk.status, `default ok (${runtime}): ${defOk.stderr}`).toBe(0);
  if (expectValidated) {
    const j = JSON.parse(defOk.stdout.trim());
    expect(j.echo.greeting).toBe('hello');
    expect(j.echo.count).toBe(2);
  }
  const defBad = await runCmd(binCmd, [...binArgs, '--name', SENTINEL, '--stdout-format', 'json'], { cwd });
  if (expectValidated) {
    expect(defBad.status).not.toBe(0);
  } else {
    expect(defBad.status).toBe(0);
  }

  // 2. call/1
  const callOk = await runCmd(binCmd, [...binArgs, '--cli-mode', 'call'], {
    cwd,
    stdin: JSON.stringify({ name: 'alice' }),
  });
  expect(callOk.status, `call ok (${runtime}): ${callOk.stderr}`).toBe(0);
  if (expectValidated) {
    expect(JSON.parse(callOk.stdout.trim()).echo.greeting).toBe('hello');
  }
  const callBad = await runCmd(binCmd, [...binArgs, '--cli-mode', 'call'], {
    cwd,
    stdin: JSON.stringify({ name: SENTINEL, count: 0 }),
  });
  if (expectValidated) {
    expect(callBad.status).not.toBe(0);
    expect(callBad.stdout).not.toContain(SENTINEL);
    expect(callBad.stderr).not.toContain(SENTINEL);
  } else {
    expect(callBad.status).toBe(0);
  }

  // 3. pipeline JSON lines
  const pipeLines = await runCmd(binCmd, [...binArgs, '--cli-mode', 'pipeline', '--pipeline-mode', 'lines', '--pipeline-format', 'json'], {
    cwd,
    stdin: `${JSON.stringify({ name: 'alice' })}\n${JSON.stringify({ name: SENTINEL })}\n`,
  });
  expect(pipeLines.status).toBe(0);
  const outLines = pipeLines.stdout.trim().split('\n').filter(Boolean);
  if (expectValidated) {
    expect(outLines.length).toBe(1);
    expect(JSON.parse(outLines[0]).echo.greeting).toBe('hello');
    expect(pipeLines.stderr).toContain('Validation Errors');
    expect(pipeLines.stderr).not.toContain(SENTINEL);
  } else {
    expect(outLines.length).toBe(2);
  }

  // 4. pipeline JSON full
  const pipeFullOk = await runCmd(binCmd, [...binArgs, '--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], {
    cwd,
    stdin: JSON.stringify({ name: 'bob' }),
  });
  expect(pipeFullOk.status).toBe(0);
  if (expectValidated) {
    expect(JSON.parse(pipeFullOk.stdout).echo.greeting).toBe('hello');
  }
  const pipeFullBad = await runCmd(binCmd, [...binArgs, '--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'json'], {
    cwd,
    stdin: JSON.stringify({ name: SENTINEL }),
  });
  if (expectValidated) {
    expect(pipeFullBad.status).not.toBe(0);
    expect(pipeFullBad.stderr).not.toContain(SENTINEL);
  } else {
    expect(pipeFullBad.status).toBe(0);
  }

  // 5. HTTP
  const httpSrv = await startServer(binCmd, [...binArgs, '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
    cwd,
    portPattern: /port (\d+)/i,
  });
  try {
    const okRes = await fetch(`http://127.0.0.1:${httpSrv.port}/val-modes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'carol' }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    if (expectValidated) {
      expect(okBody.echo.greeting).toBe('hello');
      expect(okBody.echo.count).toBe(2);
    }

    const badRes = await fetch(`http://127.0.0.1:${httpSrv.port}/val-modes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: SENTINEL }),
    });
    const badText = await badRes.text();
    if (expectValidated) {
      expect(badRes.status).toBe(400);
      expect(badText).toContain('Validation Errors');
      expect(badText).not.toContain(SENTINEL);
    } else {
      expect(badRes.status).toBe(200);
    }
  } finally {
    await stopServer(httpSrv);
  }

  // 6. Webhook
  const whSrv = await startServer(binCmd, [...binArgs, '--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
    cwd,
    portPattern: /port (\d+)/i,
  });
  try {
    const okRes = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dave' }),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    if (expectValidated) {
      expect(okBody.echo.greeting).toBe('hello');
    }

    const badRes = await fetch(`http://127.0.0.1:${whSrv.port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: SENTINEL }),
    });
    const badText = await badRes.text();
    if (expectValidated) {
      expect(badRes.status).toBe(400);
      expect(badText).toContain('Validation Errors');
      expect(badText).not.toContain(SENTINEL);
    } else {
      expect(badRes.status).toBe(200);
    }
  } finally {
    await stopServer(whSrv);
  }

  // 7. WebSocket
  const wsSrv = await startServer(binCmd, [...binArgs, '--cli-mode', 'websocket', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
    cwd,
    portPattern: /port (\d+)/i,
  });
  try {
    const wsExchange = (payload) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsSrv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('WS timeout'));
        }, 5000);
        ws.addEventListener('open', () => ws.send(JSON.stringify(payload)));
        ws.addEventListener('message', (ev) => {
          clearTimeout(timer);
          ws.close();
          resolve(String(ev.data));
        });
        ws.addEventListener('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    const okText = await wsExchange({ name: 'eve' });
    if (expectValidated) {
      expect(JSON.parse(okText).echo.greeting).toBe('hello');
    }
    const badText = await wsExchange({ name: SENTINEL });
    if (expectValidated) {
      expect(JSON.parse(badText).type).toBe('validation_error');
      expect(badText).not.toContain(SENTINEL);
    } else {
      expect(JSON.parse(badText).echo.name).toBe(SENTINEL);
    }
  } finally {
    await stopServer(wsSrv);
  }
}

describe('Group 3: input validation across all CLI modes & Rust MSRV (fnetai/cli#269, fnetai/cli#531)', () => {
  test('parseRustcVersion & assertRustcMsrv check 1.88.0 threshold and name both ways out', () => {
    expect(parseRustcVersion('rustc 1.87.0 (abc 2025-01-01)')).toEqual({ major: 1, minor: 87, patch: 0 });
    expect(parseRustcVersion('rustc 1.88.0 (def 2025-06-01)')).toEqual({ major: 1, minor: 88, patch: 0 });
    expect(parseRustcVersion('not rustc')).toBeNull();

    expect(() => assertRustcMsrv('rustc 1.87.0 (abc)', { validateInput: true })).toThrow(/1\.88\.0.*rustup update.*validate_input: false/s);
    expect(() => assertRustcMsrv('rustc 1.88.0 (abc)', { validateInput: true })).not.toThrow();
    expect(() => assertRustcMsrv('rustc 1.92.0 (abc)', { validateInput: true })).not.toThrow();
    expect(() => assertRustcMsrv('rustc 1.71.0 (abc)', { validateInput: false })).not.toThrow();
  });

  test('Bun validates & applies defaults across all modes when ON, and skips when validate_input: false', async () => {
    const tmpOn = mkTemp('fnet-g3-bun-on-', makeNodeFiles('bun'));
    const tmpOff = mkTemp('fnet-g3-bun-off-', makeNodeFiles('bun', { validateInput: false }));
    try {
      const b1 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOn });
      expect(b1.status, b1.stderr).toBe(0);
      await exerciseAllModes({
        runtime: 'bun',
        binCmd: process.execPath,
        binArgs: [path.join(tmpOn, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')],
        cwd: tmpOn,
        expectValidated: true,
      });

      const b2 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOff });
      expect(b2.status, b2.stderr).toBe(0);
      await exerciseAllModes({
        runtime: 'bun',
        binCmd: process.execPath,
        binArgs: [path.join(tmpOff, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js')],
        cwd: tmpOff,
        expectValidated: false,
      });
    } finally {
      fs.rmSync(tmpOn, { recursive: true, force: true });
      fs.rmSync(tmpOff, { recursive: true, force: true });
    }
  }, 120_000);

  test('Rust validates & applies defaults across all modes by default, and skips when validate_input: false', async () => {
    const tmpOn = mkTemp('fnet-g3-rust-on-', makeNodeFiles('rust'));
    const tmpOff = mkTemp('fnet-g3-rust-off-', makeNodeFiles('rust', { validateInput: false }));
    try {
      const b1 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOn });
      expect(b1.status, b1.stderr).toBe(0);
      const binOn = path.join(tmpOn, '.workspace', 'rust', '.bin', process.platform === 'win32' ? 'val-modes.exe' : 'val-modes');
      await exerciseAllModes({
        runtime: 'rust',
        binCmd: binOn,
        binArgs: [],
        cwd: tmpOn,
        expectValidated: true,
      });

      const b2 = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: tmpOff });
      expect(b2.status, b2.stderr).toBe(0);
      const binOff = path.join(tmpOff, '.workspace', 'rust', '.bin', process.platform === 'win32' ? 'val-modes.exe' : 'val-modes');
      await exerciseAllModes({
        runtime: 'rust',
        binCmd: binOff,
        binArgs: [],
        cwd: tmpOff,
        expectValidated: false,
      });
    } finally {
      fs.rmSync(tmpOn, { recursive: true, force: true });
      fs.rmSync(tmpOff, { recursive: true, force: true });
    }
  }, 240_000);

  test('Bun and Rust emit identical AJV validation error text for type, enum, and additionalProperties', async () => {
    const schemaYml = [
      'name: val-parity',
      'features:',
      '  s::runtime.type: __RT__',
      '__PROF__',
      '  cli:',
      '    enabled: true',
      '    http:',
      '      enabled: true',
      'input:',
      '  type: object',
      '  additionalProperties: false',
      '  properties:',
      '    count: { type: integer }',
      '    color: { type: string, enum: [red, blue] }',
    ].join('\n') + '\n';

    const bunDir = mkTemp('fnet-g3-eq-bun-', {
      'fnode.yml': schemaYml.replace('__RT__', 'bun').replace('__PROF__', ''),
      'src/index.js': 'export default async (x) => x;\n',
    });
    const rustDir = mkTemp('fnet-g3-eq-rust-', {
      'fnode.yml': schemaYml.replace('__RT__', 'rust').replace('__PROF__', '  s::runtime.profile: debug'),
      'src/index.rs': 'pub fn default(x: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(x) }\n',
    });
    try {
      expect((await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: bunDir })).status).toBe(0);
      expect((await runCmd(process.execPath, [FNODE_ENTRY, 'build'], { cwd: rustDir })).status).toBe(0);

      const bunSrv = await startServer(process.execPath, [path.join(bunDir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js'), '--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: bunDir, portPattern: /port (\d+)/i });
      const rustBin = path.join(rustDir, '.workspace', 'rust', '.bin', process.platform === 'win32' ? 'val-parity.exe' : 'val-parity');
      const rustSrv = await startServer(rustBin, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], { cwd: rustDir, portPattern: /port (\d+)/i });
      try {
        for (const [label, payload] of [
          ['type', { count: 'not-an-int' }],
          ['enum', { color: 'green' }],
          ['additionalProperties', { extraField: 1 }],
        ]) {
          const [bRes, rRes] = await Promise.all([
            fetch(`http://127.0.0.1:${bunSrv.port}/val-parity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
            fetch(`http://127.0.0.1:${rustSrv.port}/val-parity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
          ]);
          expect(bRes.status).toBe(400);
          expect(rRes.status).toBe(400);
          const bErr = (await bRes.json()).error;
          const rErr = (await rRes.json()).error;
          expect(rErr, `error text parity for ${label}`).toBe(bErr);
        }
      } finally {
        await stopServer(bunSrv);
        await stopServer(rustSrv);
      }
    } finally {
      fs.rmSync(bunDir, { recursive: true, force: true });
      fs.rmSync(rustDir, { recursive: true, force: true });
    }
  }, 180_000);
});
