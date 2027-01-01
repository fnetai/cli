import { describe, test, expect, afterAll } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const TMP_DIRS = [];

function makeTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function driveStdio(cmd, args, env, onMessage, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let buf = '';
    let stderr = '';
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { proc.kill('SIGTERM'); } catch {}
      if (err) reject(new Error(`${err.message}\nstderr=${stderr}`));
      else resolve({ value: val, stderr });
    };
    const timer = setTimeout(() => finish(new Error('timeout waiting for stdio MCP response')), timeoutMs);
    const send = (obj) => proc.stdin.write(JSON.stringify(obj) + '\n');
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        Promise.resolve(onMessage(msg, send, (val) => finish(null, val))).catch((e) => finish(e));
      }
    });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('exit', (code) => {
      if (!done) finish(new Error(`stdio MCP exited early (${code})`));
    });
    Promise.resolve(onMessage(null, send, (val) => finish(null, val))).catch((e) => finish(e));
  });
}

describe('Rust prompt: required: false without initial (2b)', () => {
  test.if(HAS_CARGO)('omits input, text, list, and multiselect from wire required and returns empty values, keeping numeral, confirm, and select required', async () => {
    const cargoTarget = resolveTestCargoTargetDir('fnet-671-rust-2b-');
    if (cargoTarget.owned) TMP_DIRS.push(cargoTarget.dir);
    const dir = makeTemp('fnet-671-rust-2b-');
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      `name: rust2b\nfeatures:\n  runtime:\n    type: rust\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:
  steps:
    - ok:
        return: ok

optPrompt:
  tool: Tests optional prompt fields in Rust replay schema.
  steps:
    - ask:
        prompt:
          - - type: input
              name: note
              message: Note?
              required: false
            - type: text
              name: body
              message: Body?
              required: false
            - type: list
              name: tags
              message: Tags?
              required: false
            - type: multiselect
              name: flags
              message: Flags?
              choices: [a, b]
              required: false
            - type: numeral
              name: count
              message: Count?
              required: false
            - type: confirm
              name: ok
              message: OK?
              required: false
            - type: select
              name: mode
              message: Mode?
              choices: [fast, safe]
              required: false
        result: out
    - done:
        return: v::out
`,
      'utf8'
    );
    const env = { ...process.env, HOME: home, CARGO_TARGET_DIR: cargoTarget.dir };
    const gen = spawnSync('bun', [FNET, 'build', '--mode', 'file'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(gen.status, `${gen.stdout}\n${gen.stderr}`).toBe(0);
    const ws = path.join(dir, '.workspace', 'rust');
    const c = spawnSync('cargo', ['build', '--release'], {
      cwd: ws,
      env,
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect(c.status, `${c.stdout}\n${c.stderr}`).toBe(0);
    const binName = process.platform === 'win32' ? 'rust2b.exe' : 'rust2b';
    const bin = path.join(cargoTarget.dir, 'release', binName);
    expect(fs.existsSync(bin)).toBe(true);

    let wireRequired;
    const res = await driveStdio(
      bin,
      ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'],
      env,
      (msg, send, done) => {
        if (!msg) {
          send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} }, clientInfo: { name: 'rust-2b', version: '1.0' } },
          });
          return;
        }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'optPrompt', arguments: {} } });
          return;
        }
        if (msg.method === 'elicitation/create') {
          wireRequired = msg.params.requestedSchema?.required;
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { action: 'accept', content: { count: 3, ok: true, mode: 'fast' } },
          });
          return;
        }
        if (msg.id === 2) done(msg);
      }
    );
    expect(wireRequired).toEqual(['count', 'ok', 'mode']);
    const toolOut = JSON.parse(res.value.result.content[0].text);
    expect(toolOut).toEqual({
      note: '',
      body: '',
      tags: [],
      flags: [],
      count: 3,
      ok: true,
      mode: 'fast',
    });
  }, 240_000);
});
