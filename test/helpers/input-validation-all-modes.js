import { expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
export const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');

export const SENTINEL = 'SENSITIVE_SENTINEL_123';

export function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

export async function runCmd(cmd, args, { cwd, stdin, env } = {}) {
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

export async function startServer(cmd, args, { cwd, portPattern }) {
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

export async function stopServer(srv) {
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

export function makeNodeFiles(runtime, { validateInput } = {}) {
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

export async function exerciseAllModes({ runtime, binCmd, binArgs, cwd, expectValidated }) {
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
    expect(pipeLines.stderr).toContain('name: must match pattern');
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
      expect(badText).toContain('name: must match pattern');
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
      expect(badText).toContain('name: must match pattern');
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
