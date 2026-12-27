import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Rust outer stop without parallel: cancel: true (#595)', () => {
  test('http:, standalone/parallel sleep:, wait:, and unordered/ordered last-step groups stop promptly with RUN_STOPPED', async () => {
    const server = http.createServer((_req, _res) => {
      // Intentionally hang until client cancels.
    });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const url = `http://127.0.0.1:${server.address().port}/hang`;

    try {
      const dir = makeTempDir('fnet-595-rust-');
      const afterRaceFile = path.join(dir, 'after_race.txt');
      const afterAllFile = path.join(dir, 'after_all.txt');
      fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'helpers.rs'),
        [
          'pub fn slow_sync_700() -> serde_json::Value {',
          '    std::thread::sleep(std::time::Duration::from_millis(700));',
          '    serde_json::json!("done")',
          '}',
          'pub fn mark_after(path: String) -> serde_json::Value {',
          '    let _ = std::fs::write(&path, "RAN");',
          '    serde_json::json!("marked")',
          '}',
          '',
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        path.join(dir, 'fnet.yml'),
        [
          'name: outer_stop_595',
          'features:',
          '  s::runtime.type: rust',
          '  app: false',
          '  cli: false',
          '  print_steps: false',
          '',
        ].join('\n'),
        'utf8'
      );
      // Include one unreachable shell: branch so flowNeedsCancel is true while flowNeedsParallelCancel stays false.
      const cases = [
        'http_hang',
        'sleep_plain',
        'sleep_par',
        'wait_hang',
        'unordered_race',
        'unordered_any',
        'unordered_all',
        'unordered_allsettled',
        'ordered_race',
        'ordered_any',
        'ordered_all',
        'ordered_allsettled',
        'unordered_race_slow_call',
        'unordered_all_slow_call',
      ];
      const flows = {
        main: {
          params: [{ name: '' }],
          steps: [
            {
              pick: {
                switch: cases.map((name) => ({
                  condition: `e::v::name == "${name}"`,
                  call: name,
                  return: 'result',
                })),
              },
            },
          ],
        },
        keep_cancel: {
          steps: [
            { sh: { shell: { commands: ['echo never'] } } },
          ],
        },
        http_hang: {
          steps: [
            { r: { http: { url, timeout: 10000 } } },
            { done: { return: 'bad' } },
          ],
        },
        sleep_plain: {
          steps: [
            { s: { sleep: 2000, assign: [{ a: 1 }] } },
            { done: { return: 'bad' } },
          ],
        },
        sleep_par: {
          steps: [
            {
              p: {
                strategy: 'all',
                parallel: [
                  { a: { steps: [{ sa: { sleep: 2000, assign: [{ x: 1 }] } }] } },
                  { b: { steps: [{ sb: { sleep: 2000, assign: [{ y: 2 }] } }] } },
                ],
              },
            },
            { done: { return: 'bad' } },
          ],
        },
        wait_hang: {
          steps: [
            { w: { wait: 'never_emitted' } },
            { done: { return: 'bad' } },
          ],
        },
      };
      for (const strategy of ['race', 'any', 'all', 'allsettled']) {
        flows[`unordered_${strategy}`] = {
          steps: [
            {
              p: {
                unordered: true,
                strategy,
                parallel: [
                  { a: { steps: [{ sa: { sleep: 1500, assign: [{ x: 1 }] } }] } },
                  { b: { steps: [{ sb: { sleep: 1500, assign: [{ y: 2 }] } }] } },
                ],
              },
            },
          ],
        };
        flows[`ordered_${strategy}`] = {
          steps: [
            {
              p: {
                strategy,
                parallel: [
                  { a: { steps: [{ sa: { sleep: 1500, assign: [{ x: 1 }] } }] } },
                  { b: { steps: [{ sb: { sleep: 1500, assign: [{ y: 2 }] } }] } },
                ],
              },
            },
          ],
        };
      }
      for (const [strategy, markerFile] of [['race', afterRaceFile], ['all', afterAllFile]]) {
        flows[`unordered_${strategy}_slow_call`] = {
          steps: [
            {
              p: {
                unordered: true,
                strategy,
                parallel: [
                  { a: { steps: [{ sa: { sleep: 2000, assign: [{ x: 1 }] } }] } },
                  {
                    b: {
                      steps: [
                        { sb1: { import: 'src:helpers', call: 'slow_sync_700' } },
                        { sb2: { import: 'src:helpers', call: 'mark_after', args: [markerFile] } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), JSON.stringify(flows), 'utf8');

      const build = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect({ status: build.status, out: build.stdout, err: build.stderr }).toMatchObject({ status: 0 });

      const rustDir = path.join(dir, '.workspace', 'rust');
      fs.mkdirSync(path.join(rustDir, 'src', 'bin'), { recursive: true });
      fs.writeFileSync(
        path.join(rustDir, 'src', 'bin', 'probe595.rs'),
        [
          'use std::time::{Duration, Instant};',
          'use outer_stop_595::CallError;',
          'use outer_stop_595::core::flow_engine::CancelToken;',
          '',
          '#[tokio::main]',
          'async fn main() {',
          '    let cases = [',
          ...cases.map((c) => `        "${c}",`),
          '    ];',
          '    for name in cases {',
          '        let cancel = CancelToken::new();',
          '        let c = cancel.clone();',
          '        let cancel_ms = if name.ends_with("_slow_call") { 100 } else { 60 };',
          '        tokio::spawn(async move {',
          '            tokio::time::sleep(Duration::from_millis(cancel_ms)).await;',
          '            c.cancel();',
          '        });',
          '        let t0 = Instant::now();',
          '        let res = tokio::time::timeout(',
          '            Duration::from_millis(1500),',
          '            outer_stop_595::call_checked_with_cancel(serde_json::json!({ "name": name }), cancel),',
          '        ).await;',
          '        let ms = t0.elapsed().as_millis();',
          '        match res {',
          '            Err(_) => println!("{name}|TIMEOUT|{ms}||"),',
          '            Ok(Ok(v)) => println!("{name}|OK|{ms}|{v}"),',
          '            Ok(Err(CallError::Core(e))) => {',
          '                if let Some(fe) = e.downcast_ref::<outer_stop_595::FlowError>() {',
          '                    println!("{name}|ERR|{ms}|{}|{}", fe.code.as_deref().unwrap_or(""), fe.message);',
          '                } else {',
          '                    println!("{name}|ERR|{ms}||{e}");',
          '                }',
          '            }',
          '            Ok(Err(CallError::InvalidInput(e))) => println!("{name}|ERR|{ms}|INVALID|{e}"),',
          '        }',
          '    }',
          '    tokio::time::sleep(Duration::from_millis(850)).await;',
          '}',
          '',
        ].join('\n'),
        'utf8'
      );

      const env = { ...process.env };
      if (!env.CARGO_TARGET_DIR && process.env.FNET_TEST_CARGO_TARGET_DIR) {
        env.CARGO_TARGET_DIR = process.env.FNET_TEST_CARGO_TARGET_DIR;
      }
      const run = spawnSync('cargo', ['run', '--quiet', '--bin', 'probe595'], {
        cwd: rustDir,
        env,
        encoding: 'utf8',
        timeout: 180_000,
      });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);

      const lines = run.stdout.trim().split('\n').filter(Boolean);
      expect(lines.length).toBe(14);
      for (const line of lines) {
        const [name, kind, msStr, code, msg] = line.split('|');
        const ms = Number(msStr);
        expect({ name, kind, code, msg }).toEqual({
          name,
          kind: 'ERR',
          code: 'RUN_STOPPED',
          msg: 'The run was stopped.',
        });
        const limit = name.endsWith('_slow_call') ? 400 : 800;
        expect(ms, `${name} should stop promptly (took ${ms}ms)`).toBeLessThan(limit);
      }
      expect(fs.existsSync(afterRaceFile)).toBe(false);
      expect(fs.existsSync(afterAllFile)).toBe(false);
    } finally {
      server.close();
    }
  }, 240_000);

  test('MCP notifications/cancelled stops unordered: true parallel branches without shell: or cancel: true', async () => {
    const dir = makeTempDir('fnet-595-mcp-unord-');
    const startFile = path.join(dir, 'started.txt');
    const markFile = path.join(dir, 'wrote.txt');
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'fnet.yml'),
      [
        'name: mcp_unord_stop_595',
        'features:',
        '  s::runtime.type: rust',
        '  app: false',
        '  print_steps: false',
        '  cli:',
        '    enabled: true',
        '    mcp:',
        '      enabled: true',
        '      transport: stdio',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'mark.rs'),
      'pub fn default(input: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error + Send + Sync>> { let p = input["p"].as_str().unwrap_or(""); let t = input["t"].as_str().unwrap_or(""); std::fs::write(p, t)?; Ok(serde_json::json!(t)) }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      JSON.stringify({
        main: {
          tool: { name: 'run_unord', description: 'Run unordered parallel' },
          steps: [
            {
              p: {
                unordered: true,
                strategy: 'all',
                parallel: [
                  {
                    a: {
                      steps: [
                        { s0: { call: 'src:mark', args: { p: startFile, t: 'STARTED' } } },
                        { s1: { sleep: 400, assign: [{ x: 1 }] } },
                        { s2: { call: 'src:mark', args: { p: markFile, t: 'WROTE' } } },
                      ],
                    },
                  },
                  { b: { steps: [{ s3: { sleep: 600, assign: [{ y: 2 }] } }] } },
                ],
              },
            },
            { d: { return: 'ok' } },
          ],
        },
      }),
      'utf8'
    );

    const build = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect({ status: build.status, out: build.stdout, err: build.stderr }).toMatchObject({ status: 0 });

    const rustDir = path.join(dir, '.workspace', 'rust');
    const env = { ...process.env };
    if (!env.CARGO_TARGET_DIR && process.env.FNET_TEST_CARGO_TARGET_DIR) {
      env.CARGO_TARGET_DIR = process.env.FNET_TEST_CARGO_TARGET_DIR;
    }
    const cb = spawnSync('cargo', ['build', '--quiet'], { cwd: rustDir, env, encoding: 'utf8', timeout: 180_000 });
    expect({ status: cb.status, err: cb.stderr }).toMatchObject({ status: 0 });

    const child = spawn('cargo', ['run', '--quiet', '--', '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
      cwd: rustDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      let stdoutBuf = '';
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
      });
      const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
      send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1.0' } } });
      const initDeadline = Date.now() + 5000;
      while (!stdoutBuf.includes('"id":0') && Date.now() < initDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(stdoutBuf).toContain('"id":0');
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_unord', arguments: {} } });

      const deadline = Date.now() + 5000;
      while (!fs.existsSync(startFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(fs.existsSync(startFile)).toBe(true);
      send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'probe' } });
      const settleDeadline = Date.now() + 900;
      while (!fs.existsSync(markFile) && Date.now() < settleDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(markFile)).toBe(false);
    } finally {
      child.kill('SIGTERM');
    }
  }, 240_000);
});
