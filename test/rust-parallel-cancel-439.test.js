import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import yaml from 'yaml';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const IS_WIN = process.platform === 'win32';
const EXE_EXT = IS_WIN ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-439-rust-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function makeEnv(extra = {}) {
  const baseEnv = { ...process.env };
  const existingPath = baseEnv.PATH || baseEnv.Path || '';
  if (IS_WIN) delete baseEnv.Path;
  const bunBinDir = path.dirname(process.execPath);
  return {
    ...baseEnv,
    PATH: [bunBinDir, existingPath].filter(Boolean).join(path.delimiter),
    CARGO_TARGET_DIR: SHARED_CARGO_TARGET,
    ...extra,
  };
}

function runBin(binPath, args, { env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      env: makeEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out after ${timeoutMs}ms running ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function makeHttpBarrierServer() {
  let slowArrived = false;
  let slowAborted = false;
  let resolveWaiters = [];
  let resolveAborted = null;
  const abortedPromise = new Promise((r) => { resolveAborted = r; });

  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      slowArrived = true;
      for (const r of resolveWaiters.splice(0)) r();
      req.on('close', () => {
        if (!res.writableEnded) {
          slowAborted = true;
          if (resolveAborted) resolveAborted(true);
        }
      });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.flushHeaders();
      // Hold body open until client disconnects or server closes.
      return;
    }
    if (req.url === '/wait-slow') {
      const done = () => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('slow-arrived');
      };
      if (slowArrived) {
        done();
      } else {
        resolveWaiters.push(done);
        req.on('close', () => {
          resolveWaiters = resolveWaiters.filter((fn) => fn !== done);
        });
      }
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  return {
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    })),
    waitAborted: (timeoutMs = 5_000) => Promise.race([
      abortedPromise,
      new Promise((resolve) => {
        const t = setTimeout(() => resolve(false), timeoutMs);
        t.unref?.();
      }),
    ]),
    wasSlowArrived: () => slowArrived,
    wasSlowAborted: () => slowAborted,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

describe.skipIf(!HAS_CARGO)('Rust parallel: cancel: true runtime semantics (#439)', () => {
  let projDir = '';
  let binPath = '';
  let trapScript = '';

  beforeAll(() => {
    projDir = makeTempDir('fnet-439-rust-proj-');
    fs.mkdirSync(path.join(projDir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });

    if (!IS_WIN) {
      trapScript = path.join(projDir, 'w.sh');
      fs.writeFileSync(
        trapScript,
        `#!/bin/sh\ntrap 'echo told-$1 >> "$PC_LOG"; sleep $2; echo ended-$1 >> "$PC_LOG"; exit 0' TERM\necho started-$1 >> "$PC_LOG"\nwhile true; do sleep 0.05; done\n`,
        'utf8',
      );
      fs.chmodSync(trapScript, 0o755);
    }

    fs.writeFileSync(
      path.join(projDir, 'fnet.yml'),
      `name: pc439\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  s::runtime.type: rust\n`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(projDir, 'src', 'helpers.rs'),
      `use std::fs::OpenOptions;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tokio::sync::Notify;

fn log_line(path: &str, line: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{line}");
        let _ = f.flush();
    }
}

struct DropLogger {
    path: String,
    msg: &'static str,
    completed: bool,
}

impl Drop for DropLogger {
    fn drop(&mut self) {
        if !self.completed {
            log_line(&self.path, self.msg);
        }
    }
}

fn async_entered() -> &'static Notify {
    static N: OnceLock<Notify> = OnceLock::new();
    N.get_or_init(Notify::new)
}

static ASYNC_FLAG: AtomicBool = AtomicBool::new(false);

pub async fn slow_async(log_path: String) -> String {
    let mut guard = DropLogger { path: log_path.clone(), msg: "dropped-async", completed: false };
    log_line(&log_path, "started-async");
    ASYNC_FLAG.store(true, Ordering::Release);
    async_entered().notify_one();
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    guard.completed = true;
    log_line(&log_path, "finished-async");
    "finished".to_string()
}

pub async fn wait_async_entered() -> String {
    if !ASYNC_FLAG.load(Ordering::Acquire) {
        async_entered().notified().await;
    }
    ASYNC_FLAG.store(false, Ordering::Release);
    "entered".to_string()
}

pub fn sync_log(log_path: String, label: String) -> String {
    log_line(&log_path, &label);
    label
}

pub fn sync_block_ms(log_path: String, label: String, ms: u64) -> String {
    log_line(&log_path, &format!("{label}-start"));
    std::thread::sleep(std::time::Duration::from_millis(ms));
    log_line(&log_path, &format!("{label}-end"));
    label
}

pub fn raise_run_stopped() -> Result<serde_json::Value, crate::FlowError> {
    Err(crate::FlowError::new("external stop").with_code("RUN_STOPPED"))
}
`,
      'utf8',
    );

    const shCmd = (name, delay) => `${trapScript} ${name} ${delay}`;

    const A = { assign: [{ _t: 1 }] };
    const flows = {
      main: { steps: [{ ok: { return: true } }] },
      race_sleep: {
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                { b0: { steps: [{ w: { ...A, sleep: 20, print: 'winner' } }] } },
                { b1: { steps: [{ s: { ...A, sleep: 5000, print: 'LATE' } }] } },
              ],
            },
          },
          { after: { print: 'after', return: 'ok' } },
        ],
      },
      any_all_cancel: {
        steps: [
          {
            p_any: {
              strategy: 'any',
              cancel: true,
              parallel: [
                { b0: { steps: [{ e0: { raise: 'fail-first' } }] } },
                { b1: { steps: [{ w1: { ...A, sleep: 20, print: 'any-win' } }] } },
                { b2: { steps: [{ s2: { ...A, sleep: 5000, print: 'ANY-LATE' } }] } },
              ],
            },
          },
          {
            t_all: {
              try: {
                steps: [
                  {
                    p_all: {
                      strategy: 'all',
                      cancel: true,
                      parallel: [
                        { a0: { steps: [{ e0: { sleep: 20, raise: 'all-fail' } }] } },
                        { a1: { steps: [{ s1: { ...A, sleep: 5000, print: 'ALL-LATE' } }] } },
                      ],
                    },
                  },
                ],
              },
              except: {
                steps: [{ c: { assign: [{ m: 'e::error["message"].clone()' }], print: 'caught-all' } }],
              },
            },
          },
          { done: { print: 'after-all', return: 'ok' } },
        ],
      },
      wait_cancel: {
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                { b0: { steps: [{ w: { ...A, sleep: 20, print: 'win-wait' } }] } },
                {
                  b1: {
                    steps: [
                      { wt: { wait: 'never', assign: [{ x: 1 }] } },
                      { late: { ...A, print: 'WAIT-LATE' } },
                    ],
                  },
                },
              ],
            },
          },
          { done: { print: 'after-wait', return: 'ok' } },
        ],
      },
      retry_cancel: {
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                { b0: { steps: [{ w: { ...A, sleep: 20, print: 'win-retry' } }] } },
                {
                  b1: {
                    steps: [
                      {
                        rt: {
                          retry: { attempts: 10, delay: 2000 },
                          steps: [{ f: { print: 'retry-attempt', raise: 'nope' } }],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
          { done: { print: 'after-retry', return: 'ok' } },
        ],
      },
      case_d_unord: {
        steps: [
          {
            p: {
              strategy: 'race',
              unordered: true,
              cancel: true,
              parallel: [
                { b0: { steps: [{ w: { ...A, sleep: 100, print: 'winner' } }] } },
                {
                  b1: {
                    for: {
                      as: 'i',
                      in: [1, 2, 3, 4, 5, 6, 7, 8],
                      steps: [{ l: { ...A, sleep: 40, print: 'loser' } }],
                    },
                  },
                },
              ],
            },
          },
          { after: { ...A, print: 'after' } },
          { end_wait: { sleep: 250, print: 'end', return: 'ok' } },
        ],
      },
      case_e_tryexcept: {
        steps: [
          {
            outer: {
              try: {
                steps: [
                  {
                    p: {
                      cancel: true,
                      parallel: [
                        { b0: { steps: [{ r: { sleep: 50, raise: 'first' } }] } },
                        {
                          b1: {
                            try: { steps: [{ s: { ...A, sleep: 5000, print: 'LATE' } }] },
                            except: { steps: [{ bad: { ...A, print: 'EXCEPT-RAN' } }] },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
              except: {
                steps: [{ c: { ...A, print: 'caught' } }],
              },
            },
          },
          { after: { print: 'after', return: 'ok' } },
        ],
      },
      ext_run_stopped: {
        steps: [
          {
            t: {
              try: {
                steps: [{ rs: { import: 'src:helpers', call: 'raise_run_stopped' } }],
              },
              except: {
                steps: [{ c: { print: 'caught-external', return: 'caught' } }],
              },
            },
          },
        ],
      },
      http_cancel: {
        params: [{ base: '' }],
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                {
                  fast: {
                    steps: [
                      { h_wait: { http: 'e::format!("{}/wait-slow", v::base.as_str().unwrap_or(""))' } },
                      { w: { ...A, print: 'http-win' } },
                    ],
                  },
                },
                {
                  slow: {
                    steps: [
                      { h_slow: { http: 'e::format!("{}/slow", v::base.as_str().unwrap_or(""))', timeout: 10000 } },
                      { late: { ...A, print: 'HTTP-LATE' } },
                    ],
                  },
                },
              ],
            },
          },
          { after: { print: 'after-http', return: 'ok' } },
        ],
      },
      async_src_cancel: {
        params: [{ log: '' }],
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                {
                  fast: {
                    steps: [
                      { w: { import: 'src:helpers', call: 'wait_async_entered' } },
                      { done: { ...A, print: 'async-win' } },
                    ],
                  },
                },
                {
                  slow: {
                    steps: [
                      { s: { import: 'src:helpers', call: 'slow_async', args: ['v::log'] } },
                      { late: { ...A, print: 'ASYNC-LATE' } },
                    ],
                  },
                },
              ],
            },
          },
          { after: { print: 'after-async', return: 'ok' } },
        ],
      },
      sync_src_skipped: {
        params: [{ log: '' }],
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                {
                  fast: {
                    steps: [{ w: { import: 'src:helpers', call: 'sync_log', args: ['v::log', 'sync-win'] } }],
                  },
                },
                {
                  slow: {
                    steps: [
                      { s: { ...A, sleep: 5000 } },
                      { after_s: { import: 'src:helpers', call: 'sync_log', args: ['v::log', 'SYNC-SHOULD-NOT-RUN'] } },
                    ],
                  },
                },
              ],
            },
          },
          { after: { print: 'after-sync', return: 'ok' } },
        ],
      },
      sync_running_inline: {
        params: [{ log: '' }],
        steps: [
          {
            p: {
              strategy: 'race',
              unordered: true,
              cancel: true,
              parallel: [
                {
                  fast: {
                    steps: [{ w: { ...A, sleep: 40, print: 'fast-win' } }],
                  },
                },
                {
                  slow: {
                    steps: [
                      { run: { import: 'src:helpers', call: 'sync_block_ms', args: ['v::log', 'sync-inline', 180] } },
                      { next_step: { import: 'src:helpers', call: 'sync_log', args: ['v::log', 'SYNC-AFTER-SHOULD-NOT-RUN'] } },
                    ],
                  },
                },
              ],
            },
          },
          { after: { import: 'src:helpers', call: 'sync_log', args: ['v::log', 'after-inline'], print: 'after-inline', return: 'ok' } },
        ],
      },
      no_spurious_cancel: {
        steps: [
          {
            t_any: {
              try: {
                steps: [
                  {
                    p_any: {
                      strategy: 'any',
                      cancel: true,
                      parallel: [
                        {
                          a0: {
                            steps: [
                              {
                                inner: {
                                  strategy: 'race',
                                  parallel: [
                                    { i0: { ...A, print: 'any-inner-win' } },
                                    { i1: { ...A, sleep: 150, print: 'any-leftover-alive' } },
                                  ],
                                },
                              },
                              { e0: { raise: 'fail-0' } },
                            ],
                          },
                        },
                        { a1: { steps: [{ e1: { ...A, sleep: 30, raise: 'fail-1' } }] } },
                      ],
                    },
                  },
                ],
              },
              except: {
                steps: [{ c: { ...A, print: 'any-aggregate' } }],
              },
            },
          },
          {
            p_all: {
              strategy: 'all',
              cancel: true,
              parallel: [
                {
                  l0: {
                    steps: [
                      {
                        inner2: {
                          strategy: 'race',
                          parallel: [
                            { j0: { ...A, print: 'all-inner-win' } },
                            { j1: { ...A, sleep: 150, print: 'all-leftover-alive' } },
                          ],
                        },
                      },
                      { ok0: { return: 'ok0' } },
                    ],
                  },
                },
                { l1: { steps: [{ ok1: { ...A, sleep: 30, return: 'ok1' } }] } },
              ],
            },
          },
          { wait_end: { sleep: 300, print: 'done', return: 'ok' } },
        ],
      },
    };

    if (!IS_WIN) {
      flows.case_a = {
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                {
                  b0: {
                    steps: [
                      {
                        inner: {
                          strategy: 'race',
                          parallel: [
                            { i0: { steps: [{ s: { ...A, sleep: 200, print: 'inner-win' } }] } },
                            { i1: { shell: shCmd('left', 0.1) } },
                          ],
                        },
                      },
                      { win: { ...A, print: 'winner' } },
                    ],
                  },
                },
                { b1: { steps: [{ s: { ...A, sleep: 9000, print: 'LATE' } }] } },
              ],
            },
          },
          { after: { ...A, print: 'after' } },
          { hold: { sleep: 1500, print: 'end', return: 'ok' } },
        ],
      };

      flows.case_b = {
        params: [{ log: '' }],
        steps: [
          {
            p: {
              strategy: 'race',
              cancel: true,
              parallel: [
                { b0: { steps: [{ s: { ...A, sleep: 250, print: 'winner' } }] } },
                {
                  b1: {
                    parallel: [
                      { q: { shell: shCmd('quick', 0) } },
                      { sl: { shell: shCmd('slow', 0.5) } },
                    ],
                  },
                },
              ],
            },
          },
          { after: { import: 'src:helpers', call: 'sync_log', args: ['v::log', 'after'], print: 'after', return: 'ok' } },
        ],
      };

      flows.case_c = {
        steps: [
          {
            p: {
              strategy: 'any',
              cancel: true,
              parallel: [
                {
                  b0: {
                    steps: [
                      {
                        inner: {
                          strategy: 'race',
                          parallel: [
                            { i0: { steps: [{ s: { ...A, sleep: 150, print: 'inner-win' } }] } },
                            { i1: { shell: shCmd('lost', 0.1) } },
                          ],
                        },
                      },
                      { err: { raise: 'boom' } },
                    ],
                  },
                },
                { b1: { steps: [{ s: { ...A, sleep: 450, print: 'winner' } }] } },
              ],
            },
          },
          { after: { ...A, print: 'after' } },
          { hold: { sleep: 400, print: 'end', return: 'ok' } },
        ],
      };
    }

    const mkRustAnyStop = (unordered, cancel, wrapTry) => {
      const parStep = {
        strategy: 'any',
        ...(unordered ? { unordered: true } : {}),
        ...(cancel ? { cancel: true } : {}),
        parallel: [
          { a: { ...A, sleep: 300, print: 'a-late' } },
          { b: { ...A, sleep: 300, print: 'b-late' } },
        ],
      };
      if (!wrapTry) return { steps: [{ p: parStep }] };
      return {
        steps: [
          {
            t: {
              try: { steps: [{ p: parStep }] },
              except: { ...A, print: 'EXCEPT-RAN', return: 'caught' },
            },
          },
        ],
      };
    };
    const mkRustAnyAllFail = (unordered, cancel, wrapTry) => {
      const parStep = {
        strategy: 'any',
        ...(unordered ? { unordered: true } : {}),
        ...(cancel ? { cancel: true } : {}),
        parallel: [
          { a: { raise: 'fail-a' } },
          { b: { raise: 'fail-b' } },
        ],
      };
      if (!wrapTry) return { steps: [{ p: parStep }] };
      return {
        steps: [
          {
            t: {
              try: { steps: [{ p: parStep }] },
              except: { ...A, print: 'EXCEPT-RAN', return: 'e::error["name"].clone()' },
            },
          },
        ],
      };
    };
    flows.any_ord_stop_nc = mkRustAnyStop(false, false, false);
    flows.any_unord_stop_nc = mkRustAnyStop(true, false, false);
    flows.any_ord_stop_c = mkRustAnyStop(false, true, false);
    flows.any_unord_stop_c = mkRustAnyStop(true, true, false);
    flows.any_ord_try_stop_nc = mkRustAnyStop(false, false, true);
    flows.any_unord_try_stop_nc = mkRustAnyStop(true, false, true);
    flows.any_ord_try_stop_c = mkRustAnyStop(false, true, true);
    flows.any_unord_try_stop_c = mkRustAnyStop(true, true, true);
    flows.any_ord_fail_nc = mkRustAnyAllFail(false, false, false);
    flows.any_unord_fail_nc = mkRustAnyAllFail(true, false, false);
    flows.any_ord_fail_c = mkRustAnyAllFail(false, true, false);
    flows.any_unord_fail_c = mkRustAnyAllFail(true, true, false);
    flows.any_ord_try_fail_c = mkRustAnyAllFail(false, true, true);
    flows.any_unord_try_fail_c = mkRustAnyAllFail(true, true, true);
    const L30 = Array.from({ length: 30 }, (_, i) => i);
    flows.unordered_cancel_900 = {
      steps: [
        { init: { assign: [{ a: L30 }, { b: L30 }] } },
        {
          outer: {
            for: {
              as: 'i',
              in: 'v::a',
              steps: [
                {
                  inner: {
                    for: {
                      as: 'j',
                      in: 'v::b',
                      steps: [
                        {
                          g: {
                            strategy: 'race',
                            unordered: true,
                            cancel: true,
                            parallel: [
                              { p: { steps: [{ w: { assign: [{ x: 1 }] } }] } },
                              { q: { steps: [{ sl: { assign: [{ x: 2 }], sleep: 5000 } }] } },
                              {
                                r: {
                                  strategy: 'any',
                                  cancel: true,
                                  parallel: [
                                    { r1: { steps: [{ s1: { assign: [{ x: 3 }], sleep: 5000 } }] } },
                                    {
                                      r2: {
                                        steps: [
                                          { s2: { assign: [{ x: 4 }] } },
                                          { s3: { assign: [{ x: 5 }], sleep: 5000 } },
                                        ],
                                      },
                                    },
                                  ],
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
        { done: { assign: [{ _d: 1 }], print: 'BURST900_OK', return: 'ok' } },
      ],
    };

    fs.writeFileSync(path.join(projDir, 'fnet', 'flows.yaml'), JSON.stringify(flows, null, 2), 'utf8');

    const buildRes = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: projDir,
      env: makeEnv(),
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect({ step: 'fnet-build', status: buildRes.status, err: buildRes.stderr }).toMatchObject({ status: 0 });

    const binDir = path.join(projDir, '.workspace', 'rust', 'src', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'pc439.rs'),
      `use pc439::core::flow_engine::{CancelToken, FlowContext};
use pc439::core::flows;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flow = &args[0];
    let stop_ms: u64 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let input: serde_json::Value = args
        .get(2)
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| serde_json::json!({}));

    let cancel = CancelToken::new();
    let ctx = FlowContext::with_cancel(cancel.clone());
    if stop_ms > 0 {
        let c = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(stop_ms)).await;
            println!("--stop");
            c.cancel();
        });
    }

    let t0 = Instant::now();
    let res = tokio::time::timeout(
        Duration::from_secs(6),
        flows::run_flow(flow, input, &ctx),
    )
    .await;
    let ms = t0.elapsed().as_millis();
    match res {
        Err(_) => println!("@RESULT={ms} HANG"),
        Ok(Ok(v)) => println!("@RESULT={ms} OK {}", serde_json::to_string(&v).unwrap_or_default()),
        Ok(Err(e)) => println!(
            "@RESULT={ms} ERR {} {} [{}]",
            e.code.map(|c| c.to_string()).unwrap_or_default(),
            e.message,
            e.name.as_deref().unwrap_or("")
        ),
    }
    tokio::time::sleep(Duration::from_millis(600)).await;
}
`,
      'utf8',
    );

    const cargoRes = spawnSync('cargo', ['build', '--bin', 'pc439'], {
      cwd: path.join(projDir, '.workspace', 'rust'),
      env: makeEnv(),
      encoding: 'utf8',
      timeout: 300_000,
    });
    expect({ step: 'cargo-build', status: cargoRes.status, err: cargoRes.stderr }).toMatchObject({ status: 0 });
    binPath = path.join(SHARED_CARGO_TARGET, 'debug', `pc439${EXE_EXT}`);
    expect(fs.existsSync(binPath)).toBe(true);
  }, 360_000);

  afterAll(() => {
    while (TMP_DIRS.length > 0) {
      const d = TMP_DIRS.pop();
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  test('ordered race, any, all, wait, and retry cancel losing branches promptly', async () => {
    const rRace = await runBin(binPath, ['race_sleep', '0']);
    expect(rRace.code).toBe(0);
    expect(rRace.stdout).toContain('winner');
    expect(rRace.stdout).toContain('after');
    expect(rRace.stdout).not.toContain('LATE');
    expect(rRace.stdout).toContain('OK "ok"');

    const rAnyAll = await runBin(binPath, ['any_all_cancel', '0']);
    expect(rAnyAll.code).toBe(0);
    expect(rAnyAll.stdout).toContain('any-win');
    expect(rAnyAll.stdout).toContain('caught-all');
    expect(rAnyAll.stdout).toContain('after-all');
    expect(rAnyAll.stdout).not.toContain('ANY-LATE');
    expect(rAnyAll.stdout).not.toContain('ALL-LATE');

    const rWait = await runBin(binPath, ['wait_cancel', '0']);
    expect(rWait.code).toBe(0);
    expect(rWait.stdout).toContain('win-wait');
    expect(rWait.stdout).toContain('after-wait');
    expect(rWait.stdout).not.toContain('WAIT-LATE');

    const rRetry = await runBin(binPath, ['retry_cancel', '0']);
    expect(rRetry.code).toBe(0);
    expect(rRetry.stdout).toContain('win-retry');
    expect(rRetry.stdout).toContain('after-retry');
    expect(rRetry.stdout.match(/retry-attempt/g)?.length || 0).toBeLessThanOrEqual(1);
  }, 60_000);

  test('Case D unordered loop and Case E try/except preserve cancel semantics and still catch external RUN_STOPPED', async () => {
    const rD = await runBin(binPath, ['case_d_unord', '0']);
    expect(rD.code).toBe(0);
    const dLines = rD.stdout.trim().split('\n');
    const afterIdx = dLines.indexOf('after');
    expect(afterIdx).toBeGreaterThanOrEqual(0);
    expect(dLines.slice(afterIdx + 1)).not.toContain('loser');

    const rE = await runBin(binPath, ['case_e_tryexcept', '0']);
    expect(rE.code).toBe(0);
    expect(rE.stdout).toContain('caught');
    expect(rE.stdout).toContain('after');
    expect(rE.stdout).not.toContain('EXCEPT-RAN');
    expect(rE.stdout).not.toContain('LATE');

    const rExt = await runBin(binPath, ['ext_run_stopped', '0']);
    expect(rExt.code).toBe(0);
    expect(rExt.stdout).toContain('caught-external');
    expect(rExt.stdout).toContain('OK "caught"');
  }, 60_000);

  test('in-flight http: request is cancelled on sibling win without timeout', async () => {
    const srv = makeHttpBarrierServer();
    const base = await srv.start();
    try {
      const res = await runBin(binPath, ['http_cancel', '0', JSON.stringify({ base })], { timeoutMs: 15_000 });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('http-win');
      expect(res.stdout).toContain('after-http');
      expect(res.stdout).not.toContain('HTTP-LATE');
      expect(res.stdout).toContain('OK "ok"');
      expect(srv.wasSlowArrived()).toBe(true);
      const aborted = await srv.waitAborted(3_000);
      expect(aborted).toBe(true);
    } finally {
      await srv.close();
    }
  }, 30_000);

  test('async src: function is cancelled on sibling win and skipped sync src: never runs', async () => {
    const asyncLog = path.join(projDir, 'async.log');
    const rAsync = await runBin(binPath, ['async_src_cancel', '0', JSON.stringify({ log: asyncLog })]);
    expect(rAsync.code).toBe(0);
    expect(rAsync.stdout).toContain('async-win');
    expect(rAsync.stdout).toContain('after-async');
    expect(rAsync.stdout).not.toContain('ASYNC-LATE');
    const asyncText = fs.readFileSync(asyncLog, 'utf8');
    expect(asyncText).toContain('started-async');
    expect(asyncText).toContain('dropped-async');
    expect(asyncText).not.toContain('finished-async');

    const syncLog = path.join(projDir, 'sync.log');
    const rSync = await runBin(binPath, ['sync_src_skipped', '0', JSON.stringify({ log: syncLog })]);
    expect(rSync.code).toBe(0);
    const syncText = fs.readFileSync(syncLog, 'utf8');
    expect(syncText).toContain('sync-win');
    expect(syncText).not.toContain('SYNC-SHOULD-NOT-RUN');

    const inlineLog = path.join(projDir, 'sync-inline.log');
    const rInline = await runBin(binPath, ['sync_running_inline', '0', JSON.stringify({ log: inlineLog })]);
    expect(rInline.code).toBe(0);
    const inlineText = fs.readFileSync(inlineLog, 'utf8');
    expect(inlineText).toContain('sync-inline-start');
    expect(inlineText).toContain('sync-inline-end');
    expect(inlineText).not.toContain('SYNC-AFTER-SHOULD-NOT-RUN');
    expect(inlineText.indexOf('sync-inline-end')).toBeLessThan(inlineText.indexOf('after-inline'));

    const rNoSpurious = await runBin(binPath, ['no_spurious_cancel', '0']);
    expect(rNoSpurious.code).toBe(0);
    expect(rNoSpurious.stdout).toContain('any-aggregate');
    expect(rNoSpurious.stdout).toContain('any-leftover-alive');
    expect(rNoSpurious.stdout).toContain('all-leftover-alive');
  }, 30_000);

  test('stopped strategy: any returns RUN_STOPPED (not AggregateError) and skips except:, while real all-fail keeps AggregateError', async () => {
    for (const flowName of [
      'any_ord_stop_nc',
      'any_unord_stop_nc',
      'any_ord_stop_c',
      'any_unord_stop_c',
      'any_ord_try_stop_nc',
      'any_unord_try_stop_nc',
      'any_ord_try_stop_c',
      'any_unord_try_stop_c',
    ]) {
      const r = await runBin(binPath, [flowName, '100']);
      expect(r.code, `${flowName}: ${r.stderr}`).toBe(0);
      expect(r.stdout, flowName).toContain('ERR "RUN_STOPPED" The run was stopped. []');
      expect(r.stdout, flowName).not.toContain('AggregateError');
      expect(r.stdout, flowName).not.toContain('EXCEPT-RAN');
    }

    for (const flowName of [
      'any_ord_fail_nc',
      'any_unord_fail_nc',
      'any_ord_fail_c',
      'any_unord_fail_c',
    ]) {
      const r = await runBin(binPath, [flowName, '0']);
      expect(r.code, `${flowName}: ${r.stderr}`).toBe(0);
      expect(r.stdout, flowName).toContain('[AggregateError]');
      expect(r.stdout, flowName).not.toContain('RUN_STOPPED');
    }

    for (const flowName of ['any_ord_try_fail_c', 'any_unord_try_fail_c']) {
      const r = await runBin(binPath, [flowName, '0']);
      expect(r.code, `${flowName}: ${r.stderr}`).toBe(0);
      expect(r.stdout, flowName).toContain('EXCEPT-RAN');
      expect(r.stdout, flowName).toContain('OK "AggregateError"');
    }
  }, 60_000);

  test('900 unordered cancel groups never let a cancelled branch beat the winner', async () => {
    const r = await runBin(binPath, ['unordered_cancel_900', '0'], { timeoutMs: 30_000 });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('BURST900_OK');
    expect(r.stdout).toContain('OK "ok"');
    expect(r.stdout).not.toContain('RUN_STOPPED');
  }, 60_000);

  test.skipIf(IS_WIN)('real OS subprocess Cases A, B, and C propagate SIGTERM and await teardown', async () => {
    const logA = path.join(projDir, 'A.log');
    const rA = await runBin(binPath, ['case_a', '600'], { env: { PC_LOG: logA } });
    expect(rA.code).toBe(0);
    const textA = fs.readFileSync(logA, 'utf8');
    expect(textA).toContain('told-left');
    expect(textA).toContain('ended-left');
    expect(rA.stdout).toContain('RUN_STOPPED');

    const logB = path.join(projDir, 'B.log');
    const rB = await runBin(binPath, ['case_b', '0', JSON.stringify({ log: logB })], { env: { PC_LOG: logB } });
    expect(rB.code).toBe(0);
    const textB = fs.readFileSync(logB, 'utf8');
    expect(textB).toContain('told-quick');
    expect(textB).toContain('ended-quick');
    expect(textB).toContain('told-slow');
    expect(textB).toContain('ended-slow');
    expect(textB).toContain('after');
    expect(textB.indexOf('ended-slow')).toBeLessThan(textB.indexOf('after'));
    expect(rB.stdout).toContain('OK "ok"');

    const logC = path.join(projDir, 'C.log');
    const rC = await runBin(binPath, ['case_c', '0'], { env: { PC_LOG: logC } });
    expect(rC.code).toBe(0);
    const textC = fs.readFileSync(logC, 'utf8');
    expect(textC).toContain('told-lost');
    expect(textC).toContain('ended-lost');
    expect(rC.stdout).toContain('winner');
    expect(rC.stdout).toContain('after');
    expect(rC.stdout).toContain('OK "ok"');
  }, 60_000);
});

describe.skipIf(!HAS_CARGO)('shared conformance/parallel-cancel corpus (Rust)', () => {
  const CORPUS_DIR = path.join(ROOT, 'conformance', 'parallel-cancel');
  const PROJECT_DIR = path.join(CORPUS_DIR, 'project');
  const EXPECTED = yaml.parse(fs.readFileSync(path.join(CORPUS_DIR, 'expected.yml'), 'utf8'));

  const unwrapSlot = (v) => (v && typeof v === 'object' && v.type === 'return' && 'value' in v ? v.value : v === undefined ? null : v);
  const normalizeResult = (v) => (Array.isArray(v) ? v.map(unwrapSlot) : v === undefined ? null : v);

  let confBinPath = '';

  beforeAll(() => {
    const dir = makeTempDir('fnet-439-conf-rust-');
    fs.cpSync(PROJECT_DIR, dir, { recursive: true });
    const fnetYml = fs.readFileSync(path.join(dir, 'fnet.yml'), 'utf8').replace('type: bun', 'type: rust');
    fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');

    const buildRes = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: dir,
      env: makeEnv(),
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect({ step: 'conf-fnet-build', status: buildRes.status, err: buildRes.stderr }).toMatchObject({ status: 0 });

    const binDir = path.join(dir, '.workspace', 'rust', 'src', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, 'pc439_conf.rs'),
      `use parallel_cancel::core::flow_engine::{CancelToken, FlowContext};
use parallel_cancel::core::flows;
use std::time::Duration;

#[tokio::main]
async fn main() {
    let flow = std::env::args().nth(1).expect("missing flow name");
    let cancel = CancelToken::new();
    let ctx = FlowContext::with_cancel(cancel.clone());
    let res = tokio::time::timeout(
        Duration::from_secs(4),
        flows::run_flow(&flow, serde_json::json!({}), &ctx),
    )
    .await;
    cancel.cancel();
    match res {
        Err(_) => {
            eprintln!("timeout running {flow}");
            std::process::exit(124);
        }
        Ok(Err(e)) => {
            eprintln!("error running {flow}: {}", e.message);
            std::process::exit(1);
        }
        Ok(Ok(val)) => {
            let json = serde_json::to_string(&val.unwrap_or(serde_json::Value::Null)).unwrap();
            println!("@CONF_RESULT={json}");
        }
    }
}
`,
      'utf8',
    );

    const cargoRes = spawnSync('cargo', ['build', '--bin', 'pc439_conf'], {
      cwd: path.join(dir, '.workspace', 'rust'),
      env: makeEnv(),
      encoding: 'utf8',
      timeout: 300_000,
    });
    expect({ step: 'conf-cargo-build', status: cargoRes.status, err: cargoRes.stderr }).toMatchObject({ status: 0 });
    confBinPath = path.join(SHARED_CARGO_TARGET, 'debug', `pc439_conf${EXE_EXT}`);
    expect(fs.existsSync(confBinPath)).toBe(true);
  }, 360_000);

  for (const c of EXPECTED.cases) {
    test(`conformance: ${c.id}`, async () => {
      const run = await runBin(confBinPath, [c.flow], { timeoutMs: 15_000 });
      expect(run.code, `${c.id}: ${run.stdout}\n${run.stderr}`).toBe(0);
      const lines = run.stdout.trim().split('\n').filter(Boolean);
      const resLine = lines.find((l) => l.startsWith('@CONF_RESULT='));
      expect(resLine, `${c.id}: missing @CONF_RESULT`).toBeDefined();
      const trace = lines.filter((l) => !l.startsWith('@CONF_RESULT='));
      const result = JSON.parse(resLine.slice('@CONF_RESULT='.length));
      if (c.exact_trace) expect(trace).toEqual(c.exact_trace);
      for (const tok of c.must_contain || []) expect(trace).toContain(tok);
      for (const tok of c.must_not_contain || []) expect(trace).not.toContain(tok);
      if (c.max_occurrences) {
        for (const [tok, max] of Object.entries(c.max_occurrences)) {
          expect(trace.filter((t) => t === tok).length).toBeLessThanOrEqual(max);
        }
      }
      if (c.silent_after) {
        const idx = trace.indexOf(c.silent_after.marker);
        expect(idx).toBeGreaterThanOrEqual(0);
        const after = trace.slice(idx + 1);
        for (const tok of c.silent_after.forbidden) expect(after).not.toContain(tok);
      }
      if (Object.hasOwn(c, 'expected_result')) {
        expect(normalizeResult(result)).toEqual(c.expected_result);
      }
    }, 20_000);
  }
});
