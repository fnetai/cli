import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE = path.join(ROOT, 'bin', 'fnode');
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

describe('Rust HTTP & webhook truncated body returns 400 (8b)', () => {
  test('truncated POST + SHUT_WR returns 400 on both http and webhook modes', async () => {
    const cargoTarget = resolveTestCargoTargetDir('rust-8b-target-');
    if (cargoTarget.owned) TMP_DIRS.push(cargoTarget.dir);
    const dir = makeTemp('rust-8b-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnode.yml'),
      `name: trunc8b\nfeatures:\n  runtime:\n    type: rust\n    profile: debug\n  cli:\n    enabled: true\n    http: { enabled: true }\n    webhook: { enabled: true }\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'index.rs'),
      `use serde_json::{json, Value};\npub async fn default(_args: Value) -> Result<Value, String> { Ok(json!({ "ok": true })) }\n`,
      'utf8'
    );
    const b = spawnSync(FNODE, ['build'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir },
      timeout: 180_000,
    });
    expect(b.status, `${b.stdout}\n${b.stderr}`).toBe(0);
    const bin = path.join(dir, '.workspace', 'rust', '.bin', 'trunc8b');

    for (const [mode, reqPath] of [
      ['http', '/trunc8b'],
      ['webhook', '/webhook'],
    ]) {
      const proc = spawn(bin, ['--cli-mode', mode, '--cli-port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        const port = await new Promise((resolve, reject) => {
          let out = '';
          const t = setTimeout(() => reject(new Error(`timeout starting ${mode}: ${out}`)), 8_000);
          proc.stdout.on('data', (d) => {
            out += d.toString();
            const m = out.match(/port (\d+)/i);
            if (m) {
              clearTimeout(t);
              resolve(Number(m[1]));
            }
          });
        });
        const resp = await new Promise((resolve) => {
          const sock = net.createConnection({ host: '127.0.0.1', port });
          let buf = '';
          const t = setTimeout(() => { sock.destroy(); resolve(buf); }, 3_000);
          sock.on('connect', () => {
            sock.write(`POST ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{"a":`);
            sock.end();
          });
          sock.on('data', (d) => { buf += d.toString(); });
          sock.on('end', () => { clearTimeout(t); resolve(buf); });
          sock.on('error', () => { clearTimeout(t); resolve(buf); });
        });
        expect(resp.split('\r\n')[0], `${mode}: ${resp}`).toBe('HTTP/1.1 400 Bad Request');
      } finally {
        proc.kill();
      }
    }
  }, 240_000);
});
