/**
 * Conformance runner and scheduler unit tests for deterministic `parallel:` scheduling on Rust (fnetai/cli#468).
 *
 * Reads the shared portable corpus under `conformance/parallel-order/` (`expected.yml` and `project/`),
 * compiles ONE binary harness (`parallel_order_runner`) with 0 warnings, and asserts every row plus the
 * 7 required Rust scheduler/e2e tests.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import yaml from 'yaml';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const CORPUS_DIR = path.join(ROOT, 'conformance', 'parallel-order');
const PROJECT_DIR = path.join(CORPUS_DIR, 'project');
const EXPECTED_PATH = path.join(CORPUS_DIR, 'expected.yml');
const IS_WIN = process.platform === 'win32';
const EXE_EXT = IS_WIN ? '.exe' : '';
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const CLEANUP_TIMEOUT_MS = 180_000;

const CARGO_TARGET = resolveTestCargoTargetDir('fnet-468-rust-target-');
const SHARED_CARGO_TARGET = CARGO_TARGET.dir;
const TMP_DIRS = CARGO_TARGET.owned ? [SHARED_CARGO_TARGET] : [];

function makeChildEnv(extra = {}) {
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

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function unwrapSlot(value) {
  if (value && typeof value === 'object' && value.type === 'return' && 'value' in value) {
    return value.value;
  }
  return value === undefined ? null : value;
}

function normalizeResult(value) {
  if (Array.isArray(value)) return value.map(unwrapSlot);
  return unwrapSlot(value);
}

function parseLines(stdout) {
  const trace = [];
  let resultJson = null;
  let errorMsg = null;
  let timedOut = false;
  let aborted = false;
  for (const raw of (stdout || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (line.startsWith('__FNET_RESULT__:')) {
      resultJson = JSON.parse(line.slice('__FNET_RESULT__:'.length));
    } else if (line.startsWith('__FNET_ERROR__:')) {
      errorMsg = line.slice('__FNET_ERROR__:'.length);
    } else if (line === '__FNET_TIMED_OUT__') {
      timedOut = true;
    } else if (line === '__FNET_ABORTED__') {
      aborted = true;
    } else {
      trace.push(line);
    }
  }
  return { trace, result: resultJson, errorMsg, timedOut, aborted };
}

function assertZeroWarnings(cargoStdout, label) {
  const warnings = [];
  for (const line of (cargoStdout || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.reason === 'compiler-message' && msg.message?.level === 'warning') {
        warnings.push(msg.message.rendered || msg.message.message);
      }
    } catch {}
  }
  expect(warnings, `cargo warnings in ${label}`).toEqual([]);
}

const RUNNER_RS = `use parallel_order::core::flow_engine::{
    drive_root, FlowContext, FlowStepError, SignalHub,
};
use parallel_order::core::flows;
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

fn build_params(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or_else(|_| json!({}))
}

async fn run_unit_scheduler() -> Result<(), String> {
    // 1. Self-wake: waking the running task sets notified and re-queues it on external Pending with used = false.
    {
        let ctx = FlowContext::new();
        let res = drive_root(&ctx, |rctx| async move {
            rctx.begin_leaf().await;
            if !rctx.scheduler.is_used(rctx.task_id) {
                return Err(FlowStepError::new("expected used=true after begin_leaf"));
            }
            let woken = Arc::new(AtomicBool::new(false));
            let woken_c = Arc::clone(&woken);
            let sched_c = Arc::clone(&rctx.scheduler);
            let tid = rctx.task_id;
            std::future::poll_fn(move |cx| {
                if !woken_c.swap(true, Ordering::AcqRel) {
                    cx.waker().wake_by_ref();
                    let _ = &sched_c;
                    let _ = tid;
                    Poll::Pending
                } else {
                    Poll::Ready(())
                }
            })
            .await;
            if rctx.scheduler.is_used(rctx.task_id) {
                return Err(FlowStepError::new("expected used=false after external Pending self-wake"));
            }
            Ok(Some(json!("ok")))
        })
        .await
        .map_err(|e| format!("self-wake failed: {}", e.message))?;
        if res != Some(json!("ok")) {
            return Err("self-wake bad result".to_string());
        }
    }

    // 2. Cross-thread wake x 10,000.
    {
        let ctx = FlowContext::new();
        drive_root(&ctx, |_rctx| async move {
            let hub = Arc::new(SignalHub::new());
            for _ in 0..10_000 {
                let g = hub.enter_flow(None);
                let fid = g.id();
                let w = hub.register_wait(fid, "s", "go");
                let hub_c = Arc::clone(&hub);
                let t = std::thread::spawn(move || {
                    hub_c.emit_signal(fid, "em", "go");
                });
                w.wait().await;
                t.join().map_err(|_| FlowStepError::new("thread join failed"))?;
            }
            Ok(None)
        })
        .await
        .map_err(|e| format!("cross-thread wake failed: {}", e.message))?;
    }

    // 3. No-delay cross-thread value x 10,000.
    {
        let ctx = FlowContext::new();
        let sum = drive_root(&ctx, |_rctx| async move {
            let mut total: u64 = 0;
            for i in 1u64..=10_000 {
                let (tx, rx) = tokio::sync::oneshot::channel::<u64>();
                let t = std::thread::spawn(move || {
                    let _ = tx.send(i);
                });
                let v = rx.await.map_err(|_| FlowStepError::new("oneshot dropped"))?;
                total += v;
                t.join().map_err(|_| FlowStepError::new("thread join failed"))?;
            }
            Ok(Some(json!(total)))
        })
        .await
        .map_err(|e| format!("no-delay cross-thread value failed: {}", e.message))?;
        let expected: u64 = (10_000 * 10_001) / 2;
        if sum != Some(json!(expected)) {
            return Err(format!("cross-thread sum mismatch: got {sum:?}, expected {expected}"));
        }
    }

    // 4. Hundreds of ready Tokio channel ops under unconstrained do not spuriously park or interleave.
    {
        let ctx = FlowContext::new();
        let trace = drive_root(&ctx, |rctx| async move {
            let log = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<u32>();
            for i in 0..500u32 {
                tx.send(i).unwrap();
            }
            drop(tx);

            let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
            let log_a = Arc::clone(&log);
            let tid_a = rctx.scheduler.alloc_task_id();
            let actx = rctx.with_scheduler(Arc::clone(&rctx.scheduler), tid_a);
            rctx.scheduler.submit_branch(
                tid_a,
                Box::pin(async move {
                    actx.begin_leaf().await;
                    let mut count = 0u32;
                    while rx.recv().await.is_some() {
                        count += 1;
                    }
                    assert_eq!(count, 500);
                    log_a.lock().unwrap().push("A_done");
                    let _ = done_tx.send(());
                }),
            );

            let (done_b_tx, done_b_rx) = tokio::sync::oneshot::channel::<()>();
            let log_b = Arc::clone(&log);
            let tid_b = rctx.scheduler.alloc_task_id();
            let bctx = rctx.with_scheduler(Arc::clone(&rctx.scheduler), tid_b);
            rctx.scheduler.submit_branch(
                tid_b,
                Box::pin(async move {
                    bctx.begin_leaf().await;
                    log_b.lock().unwrap().push("B_step");
                    let _ = done_b_tx.send(());
                }),
            );

            done_rx.await.unwrap();
            done_b_rx.await.unwrap();
            let out = log.lock().unwrap().clone();
            Ok(Some(json!(out)))
        })
        .await
        .map_err(|e| format!("unconstrained mpsc test failed: {}", e.message))?;
        if trace != Some(json!(["A_done", "B_step"])) {
            return Err(format!("unconstrained ordering mismatch: {trace:?}"));
        }
    }

    // 5. Mid-flight drop counter: dropping drive_root while a branch is parked drops the branch immediately.
    {
        struct DropCounter(Arc<AtomicUsize>);
        impl Drop for DropCounter {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::AcqRel);
            }
        }
        let drops = Arc::new(AtomicUsize::new(0));
        let drops_c = Arc::clone(&drops);
        let ctx = FlowContext::new();
        let fut = drive_root(&ctx, |rctx| async move {
            let hub = Arc::new(SignalHub::new());
            let g = hub.enter_flow(None);
            let w = hub.register_wait(g.id(), "p", "never");
            let tid = rctx.scheduler.alloc_task_id();
            let bctx = rctx.with_scheduler(Arc::clone(&rctx.scheduler), tid);
            rctx.scheduler.submit_branch(
                tid,
                Box::pin(async move {
                    let _guard = DropCounter(drops_c);
                    let _ctx = bctx;
                    w.wait().await;
                }),
            );
            // Park root forever until dropped.
            std::future::pending::<()>().await;
            Ok(None)
        });
        let timed_out = tokio::time::timeout(Duration::from_millis(50), fut).await;
        if timed_out.is_ok() {
            return Err("expected mid-flight drop test to time out".to_string());
        }
        if drops.load(Ordering::Acquire) != 1 {
            return Err(format!(
                "expected drop counter == 1 immediately after drop, got {}",
                drops.load(Ordering::Acquire)
            ));
        }
    }

    // Keep unused Pin/Future imports happy across configs.
    let _p: Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(async {});
    let _ = |cx: &mut TaskContext<'_>| {
        let mut p = _p;
        let _ = p.as_mut().poll(cx);
    };

    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: parallel_order_runner <run|hang|abort|concurrent|unit_scheduler> ...");
        std::process::exit(2);
    }
    match args[1].as_str() {
        "run" => {
            let flow = &args[2];
            let params = args.get(3).map(|s| build_params(s)).unwrap_or_else(|| json!({}));
            match flows::run_flow(flow, params, &FlowContext::new()).await {
                Ok(v) => {
                    println!("__FNET_RESULT__:{}", serde_json::to_string(&v.unwrap_or(Value::Null)).unwrap());
                }
                Err(e) => {
                    println!("__FNET_ERROR__:{}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "run_drained" => {
            let flow = &args[2];
            let params = args.get(3).map(|s| build_params(s)).unwrap_or_else(|| json!({}));
            let res = flows::run_flow(flow, params, &FlowContext::new()).await;
            parallel_order::core::flow_engine::drain_detached().await;
            match res {
                Ok(v) => {
                    println!("__FNET_RESULT__:{}", serde_json::to_string(&v.unwrap_or(Value::Null)).unwrap());
                }
                Err(e) => {
                    println!("__FNET_ERROR__:{}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "batch" => {
            let prefix = &args[2];
            let count: usize = args[3].parse().unwrap();
            let ms: u64 = args[4].parse().unwrap();
            for i in 0..count {
                let name = format!("{prefix}{i}");
                println!("@@{name}");
                let status = match tokio::time::timeout(
                    Duration::from_millis(ms),
                    flows::run_flow(&name, json!({}), &FlowContext::new()),
                )
                .await
                {
                    Err(_) => "HANG".to_string(),
                    Ok(Ok(_)) => "OK".to_string(),
                    Ok(Err(e)) => format!("ERR {}", e.message),
                };
                let _ = tokio::time::timeout(
                    Duration::from_millis(ms),
                    parallel_order::core::flow_engine::drain_detached(),
                )
                .await;
                println!("@={status}");
            }
        }
        "hang" => {
            let flow = &args[2];
            let ms: u64 = args[3].parse().unwrap();
            let params = args.get(4).map(|s| build_params(s)).unwrap_or_else(|| json!({}));
            match tokio::time::timeout(
                Duration::from_millis(ms),
                flows::run_flow(flow, params, &FlowContext::new()),
            )
            .await
            {
                Err(_) => println!("__FNET_TIMED_OUT__"),
                Ok(Ok(v)) => println!("__FNET_RESULT__:{}", serde_json::to_string(&v.unwrap_or(Value::Null)).unwrap()),
                Ok(Err(e)) => println!("__FNET_ERROR__:{}", e.message),
            }
        }
        "abort" => {
            let flow = &args[2];
            let ms: u64 = args[3].parse().unwrap();
            let params = args.get(4).map(|s| build_params(s)).unwrap_or_else(|| json!({}));
            match tokio::time::timeout(
                Duration::from_millis(ms),
                flows::run_flow(flow, params, &FlowContext::new()),
            )
            .await
            {
                Err(_) => println!("__FNET_ABORTED__"),
                Ok(Ok(_)) => {
                    println!("__FNET_ERROR__:flow finished unexpectedly before abort");
                    std::process::exit(1);
                }
                Ok(Err(e)) => {
                    println!("__FNET_ERROR__:{}", e.message);
                    std::process::exit(1);
                }
            }
        }
        "concurrent" => {
            let f1 = args[2].clone();
            let f2 = args[3].clone();
            let (c1, c2) = (FlowContext::new(), FlowContext::new());
            let (r1, r2) = tokio::join!(
                flows::run_flow(&f1, json!({}), &c1),
                flows::run_flow(&f1, json!({}), &c2),
            );
            r1.unwrap();
            r2.unwrap();
            let (c3, c4) = (FlowContext::new(), FlowContext::new());
            let (s1, s2) = tokio::join!(
                flows::run_flow(&f2, json!({}), &c3),
                flows::run_flow(&f2, json!({}), &c4),
            );
            s1.unwrap();
            s2.unwrap();
            println!("__FNET_RESULT__:true");
        }
        "unit_scheduler" => {
            if let Err(msg) = run_unit_scheduler().await {
                eprintln!("{msg}");
                std::process::exit(1);
            }
            println!("__FNET_RESULT__:true");
        }
        other => {
            eprintln!("unknown subcommand: {other}");
            std::process::exit(2);
        }
    }
}
`;

const spec = yaml.parse(fs.readFileSync(EXPECTED_PATH, 'utf8'));

function generateDifferentialFlows(seed, count) {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

  let id = 0;
  let depth = 0;
  const leaf = () => ({ assign: [{ _t: 1 }], print: `P${++id}` });
  const list = (n) => Array.from({ length: n }, () => ({ [`s${++id}`]: leaf() }));
  const brs = (k) =>
    Array.from({ length: ri(1, 3) }, () => ({
      [`b${++id}`]: rnd() < 0.5 ? leaf() : { steps: mix(k) },
    }));

  const kinds = {
    steps: () => ({ steps: mix('steps') }),
    stepsEnd: () => ({ steps: mix('stepsEnd'), ...leaf() }),
    stepsSignal: () => ({ steps: mix('stepsSignal'), signal: 'zz' }),
    par: () => ({ parallel: brs('par') }),
    parEnd: () => ({ parallel: brs('parEnd'), ...leaf() }),
    race: () => ({ parallel: brs('race'), strategy: 'race' }),
    any: () => ({ parallel: brs('any'), strategy: 'any' }),
    settled: () => ({ parallel: brs('settled'), strategy: 'all-settled' }),
    for1: () => ({ for: { as: `i${++id}`, in: [1, 2, 3].slice(0, ri(1, 3)), steps: mix('for1') } }),
    for0: () => ({ for: { as: `i${++id}`, in: [], steps: list(1) } }),
    forEnd: () => ({ for: { as: `i${++id}`, in: [1, 2], steps: mix('forEnd') }, ...leaf() }),
    forSignal: () => ({ for: { as: `i${++id}`, in: [1, 2], steps: mix('forSignal') }, signal: 'zz' }),
    sw: () => ({ switch: [{ condition: false, steps: list(1) }, { condition: true, steps: mix('sw') }] }),
    swNone: () => ({ switch: [{ condition: false, steps: list(1) }] }),
    swEnd: () => ({ switch: [{ condition: true, steps: mix('swEnd') }], ...leaf() }),
    tryOk: () => ({ try: { steps: mix('tryOk') }, except: { steps: list(1) } }),
    tryBad: () => ({ try: { steps: [...list(ri(0, 2)), { [`r${++id}`]: { raise: 'boom' } }] }, except: { steps: mix('tryBad') } }),
    tryEnd: () => ({ try: { steps: list(1) }, except: { steps: list(1) }, ...leaf() }),
    retry: () => ({
      try: {
        steps: [
          {
            [`y${++id}`]: {
              retry: { attempts: 2, delay: 0 },
              steps: [...list(ri(1, 2)), { [`z${++id}`]: { raise: 'again' } }],
            },
          },
        ],
      },
      except: { steps: list(1) },
    }),
    retryEnd: () => ({ retry: { attempts: 2, delay: 0 }, steps: list(ri(1, 2)), ...leaf() }),
    call: () => ({ call: pick(['diff_sub0', 'diff_sub1']) }),
    callEnd: () => ({ call: pick(['diff_sub0', 'diff_sub1']), ...leaf() }),
    callAssign: () => ({ call: 'diff_sub1', assign: [{ q: 1 }] }),
    callRet: () => ({ call: 'diff_sub1', return: 'x' }),
    sleep0: () => ({ sleep: 0, ...leaf() }),
    sleepSteps: () => ({ sleep: 0, steps: mix('sleepSteps') }),
    sleepStepsEnd: () => ({ sleep: 0, steps: mix('sleepStepsEnd'), ...leaf() }),
    forWait: () => ({ for: { as: `i${++id}`, in: [1, 2], steps: mix('forWait') }, wait: 'g', ...leaf() }),
    stepsWaitRet: () => ({ steps: mix('stepsWaitRet'), wait: 'g', return: 'x' }),
    callResult: () => ({ call: 'diff_sub1', result: 'cr' }),
    trySleepEnd: () => ({ sleep: 0, try: { steps: list(1) }, except: { steps: list(1) }, ...leaf() }),
    waitSig: () => pick([() => ({ wait: 'g', ...leaf() }), () => ({ signal: 'g', ...leaf() })])(),
    ret: () => ({ return: 'x', print: `R${++id}` }),
    raise: () => ({ raise: 'top' }),
  };

  function mix(k) {
    const n = ri(1, 3);
    return Array.from({ length: n }, () => {
      const deep = depth < 2 && rnd() < 0.45;
      depth++;
      const body = deep ? kinds[k]() : leaf();
      depth--;
      return { [`s${++id}`]: body };
    });
  }

  const keys = Object.keys(kinds);
  const flows = {
    diff_sub0: { steps: [{ u: { assign: [{ _t: 1 }], print: 'U1' } }, { v: { assign: [{ _t: 1 }], print: 'U2' } }] },
    diff_sub1: { steps: [{ u: { assign: [{ _t: 1 }], print: 'V1' } }] },
  };
  for (let i = 0; i < count; i++) {
    id = 0;
    const k = keys[i % keys.length];
    const a = [...list(ri(0, 1)), { [`k${++id}`]: kinds[k]() }, ...list(ri(1, 2))];
    const b = i % 2 ? list(ri(3, 6)) : [...list(ri(0, 2)), { [`k${++id}`]: kinds[k]() }, ...list(ri(1, 3))];
    flows[`diff_${i}`] = {
      steps: [
        {
          pp: {
            parallel: [{ ba: { steps: a } }, { bb: { steps: b } }, ...(i % 4 === 3 ? [{ bc: { steps: list(3) } }] : [])],
          },
        },
        ...list(2),
      ],
    };
  }
  return flows;
}

const DIFF_SEED = Number(process.env.DIFF_SEED || '468');
const DIFF_COUNT = Number(process.env.DIFF_COUNT || '40');
const DIFF_FLOWS = generateDifferentialFlows(DIFF_SEED, DIFF_COUNT);

let tmpDir;
let tmpBunDir;
let BunEngine;
let runnerBin;
let httpServer;
let httpBaseUrl;
let runSeq = 0;

function buildParams(c) {
  const params = {};
  if (c.uses_run_id) params.run_id = `run-${++runSeq}`;
  if (c.http_ms !== undefined) params.url = `${httpBaseUrl}?ms=${c.http_ms}`;
  return params;
}

function runRunnerAsync(argv, timeout = 30_000) {
  return new Promise((resolve) => {
    const child = spawn(runnerBin, argv, {
      cwd: tmpDir,
      env: makeChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeout);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? null : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function buildTempRustProject(name, flowsYaml, { extraFeatures = '', extraBins = {} } = {}) {
  const dir = makeTempDir(`fnet-468-rs-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  app: false\n  print_steps: false\n  runtime:\n    type: rust\n    profile: debug\n${extraFeatures}`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    env: makeChildEnv(),
    timeout: 60_000,
  });
  if (gen.status !== 0) {
    return { dir, gen, binPath: null };
  }
  for (const [binName, src] of Object.entries(extraBins)) {
    const binDir = path.join(dir, '.workspace', 'rust', 'src', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, `${binName}.rs`), src, 'utf8');
  }
  return { dir, gen, binPath: path.join(SHARED_CARGO_TARGET, 'debug', `${name}${EXE_EXT}`) };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('#468 deterministic parallel ordering (Rust conformance)', () => {
  beforeAll(async () => {
    if (!HAS_CARGO) return;

    httpServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const ms = Number(u.searchParams.get('ms') || '0');
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ms }));
      }, ms);
    });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    httpBaseUrl = `http://127.0.0.1:${httpServer.address().port}/wait`;

    tmpDir = makeTempDir('fnet-468-rs-corpus-');
    fs.cpSync(PROJECT_DIR, tmpDir, {
      recursive: true,
      filter: (s) => !s.endsWith('.js'),
    });
    const baseFlows = yaml.parse(fs.readFileSync(path.join(tmpDir, 'fnet', 'flows.yaml'), 'utf8'));
    const combinedFlows = { ...baseFlows, ...DIFF_FLOWS };
    fs.writeFileSync(path.join(tmpDir, 'fnet', 'flows.yaml'), yaml.stringify(combinedFlows), 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'fnet.yml'),
      `name: parallel-order\nfeatures:\n  app: false\n  cli: false\n  print_steps: false\n  runtime:\n    type: rust\n    profile: debug\n`,
      'utf8'
    );

    const env = makeChildEnv();
    const gen = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
      cwd: tmpDir,
      encoding: 'utf8',
      env,
      timeout: 120_000,
    });
    if (gen.status !== 0) {
      throw new Error(`fnet build --mode file failed (${gen.status}):\n${gen.stdout}\n${gen.stderr}`);
    }

    const binDir = path.join(tmpDir, '.workspace', 'rust', 'src', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'parallel_order_runner.rs'), RUNNER_RS, 'utf8');

    const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'parallel_order_runner'], {
      cwd: path.join(tmpDir, '.workspace', 'rust'),
      encoding: 'utf8',
      env,
      timeout: 240_000,
    });
    if (cargo.status !== 0) {
      throw new Error(`cargo build failed:\n${cargo.stdout}\n${cargo.stderr}`);
    }
    assertZeroWarnings(cargo.stdout, 'parallel_order_runner');
    runnerBin = path.join(SHARED_CARGO_TARGET, 'debug', `parallel_order_runner${EXE_EXT}`);

    // Build Bun twin of the same differential project for the Bun-vs-Rust comparison test.
    tmpBunDir = makeTempDir('fnet-468-bun-diff-');
    fs.cpSync(PROJECT_DIR, tmpBunDir, {
      recursive: true,
      filter: (s) => !s.endsWith('.rs'),
    });
    fs.writeFileSync(path.join(tmpBunDir, 'fnet', 'flows.yaml'), yaml.stringify(combinedFlows), 'utf8');
    const bunBuild = spawnSync(process.execPath, [FNET_CLI, 'build'], {
      cwd: tmpBunDir,
      encoding: 'utf8',
      env: makeChildEnv(),
      timeout: 120_000,
    });
    if (bunBuild.status !== 0) {
      throw new Error(`bun fnet build failed (${bunBuild.status}):\n${bunBuild.stdout}\n${bunBuild.stderr}`);
    }
    const mod = await import(
      pathToFileURL(path.join(tmpBunDir, '.workspace', 'bun', 'dist', 'default', 'esm', 'index.js')).href
    );
    BunEngine = mod.default;
  }, 240_000);

  afterAll(async () => {
    if (httpServer) await new Promise((r) => httpServer.close(r));
    while (TMP_DIRS.length > 0) {
      const dir = TMP_DIRS.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, CLEANUP_TIMEOUT_MS);

  for (const c of spec.cases) {
    const label = `${c.id} ${c.flow}`;

    if (c.kind === 'exact') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace } = parseLines(res.stdout);
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
        }
      }, 60_000);
    } else if (c.kind === 'exact_drained') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run_drained', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace } = parseLines(res.stdout);
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
        }
      }, 60_000);
    } else if (c.kind === 'result_and_trace') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace, result } = parseLines(res.stdout);
          expect(trace, `${label} trace (run ${i + 1}/${repeat})`).toEqual(c.expected_trace);
          expect(normalizeResult(result), `${label} result (run ${i + 1}/${repeat})`).toEqual(c.expected_result);
        }
      }, 60_000);
    } else if (c.kind === 'wait_keeps_turn') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace } = parseLines(res.stdout);
          const iDone = trace.indexOf('A_done');
          const iA2 = trace.indexOf('A2');
          const iA3 = trace.indexOf('A3');
          expect(iDone, `${label} (run ${i + 1}/${repeat}): expected B before A_done`).toBeGreaterThan(0);
          expect(iA2, `${label} (run ${i + 1}/${repeat}): expected A2 directly after A_done`).toBe(iDone + 1);
          expect(iA3, `${label} (run ${i + 1}/${repeat}): expected B between A2 and A3`).toBeGreaterThan(iA2 + 1);
        }
      }, 60_000);
    } else if (c.kind === 'retry_multistep_yields') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace } = parseLines(res.stdout);
          const tryIndices = trace.reduce((acc, v, idx) => (v === 'TRY' ? [...acc, idx] : acc), []);
          expect(tryIndices, `${label} (run ${i + 1}/${repeat}): expected 2 TRY`).toHaveLength(2);
          const iTry2 = tryIndices[1];
          const iTry2Done = trace.indexOf('A_try2');
          expect(trace.filter((x) => x === 'A_try1')).toHaveLength(1);
          expect(trace.filter((x) => x === 'A_try2')).toHaveLength(1);
          expect(trace.filter((x) => x === 'A2')).toHaveLength(1);
          expect(iTry2Done, `${label} (run ${i + 1}/${repeat}): expected A_try2 after 2nd TRY`).toBeGreaterThan(iTry2);
          expect(trace.slice(iTry2 + 1, iTry2Done), `${label} (run ${i + 1}/${repeat}): expected B between 2nd TRY and A_try2`).toContain('B');
        }
      }, 60_000);
    } else if (c.kind === 'hang_trace') {
      test.if(HAS_CARGO)(label, async () => {
        const res = await runRunnerAsync(['hang', c.flow, String(c.timeout_ms), JSON.stringify(buildParams(c))]);
        expect(res.status, `${label} exit: ${res.stderr}`).toBe(0);
        const { trace, timedOut } = parseLines(res.stdout);
        expect(timedOut, `${label}: expected flow to remain waiting`).toBe(true);
        expect(trace, `${label} trace`).toEqual(c.expected_trace);
      }, 60_000);
    } else if (c.kind === 'uncaught_reject') {
      test.if(HAS_CARGO)(label, async () => {
        const started = Date.now();
        const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
        const elapsed = Date.now() - started;
        expect(res.status).not.toBe(0);
        const { trace, errorMsg } = parseLines(res.stdout);
        expect(errorMsg || '').toMatch(new RegExp(c.error_pattern));
        expect(elapsed).toBeLessThan(c.max_ms);
        for (const tag of c.must_contain || []) expect(trace).toContain(tag);
        for (const tag of c.must_not_contain || []) expect(trace).not.toContain(tag);
      }, 60_000);
    } else if (c.kind === 'many_short') {
      test.if(HAS_CARGO)(label, async () => {
        const expected = Array.from({ length: c.count }, (_, i) => `B${i}`);
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace } = parseLines(res.stdout);
          expect(trace, `${label} (run ${i + 1}/${repeat})`).toEqual(expected);
        }
      }, 60_000);
    } else if (c.kind === 'unordered_inner') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 20;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['run', c.flow, JSON.stringify(buildParams(c))]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { trace } = parseLines(res.stdout);
          expect(trace).toContain(c.outer_tag);
          expect(trace.filter((x) => x !== c.outer_tag), `${label} inner trace (run ${i + 1}/${repeat})`).toEqual(
            c.expected_inner_trace
          );
        }
      }, 60_000);
    } else if (c.kind === 'concurrent') {
      test.if(HAS_CARGO)(label, async () => {
        const repeat = c.repeat || 5;
        for (let i = 0; i < repeat; i++) {
          const res = await runRunnerAsync(['concurrent', c.flow, c.signal_flow]);
          expect(res.status, `${label} exit (run ${i + 1}/${repeat}): ${res.stderr}`).toBe(0);
          const { result } = parseLines(res.stdout);
          expect(result).toBe(true);
        }
      }, 60_000);
    } else if (c.kind === 'abort') {
      test.if(HAS_CARGO)(label, async () => {
        const started = Date.now();
        const res = await runRunnerAsync(['abort', c.flow, String(c.abort_ms), JSON.stringify(buildParams(c))]);
        const elapsed = Date.now() - started;
        expect(res.status, `${label} exit: ${res.stderr}`).toBe(0);
        const { trace, aborted } = parseLines(res.stdout);
        expect(aborted).toBe(true);
        expect(trace).toEqual(c.expected_trace);
        expect(elapsed).toBeLessThan(c.max_ms);
      }, 60_000);
    }
  }

  test.if(HAS_CARGO)('unit: self-wake, cross-thread wake x10k, value x10k, unconstrained mpsc, drop counter', async () => {
    const res = await runRunnerAsync(['unit_scheduler'], 60_000);
    expect({ status: res.status, stderr: res.stderr, stdout: res.stdout }).toMatchObject({ status: 0 });
  }, 60_000);

  test.if(HAS_CARGO)(`differential: Bun vs Rust match on ${DIFF_COUNT} seeded flows (seed=${DIFF_SEED})`, async () => {
    const rustRes = await runRunnerAsync(['batch', 'diff_', String(DIFF_COUNT), '250'], 120_000);
    expect({ status: rustRes.status, stderr: rustRes.stderr }).toMatchObject({ status: 0 });
    const rustEntries = rustRes.stdout
      .split(/^@@/m)
      .slice(1)
      .map((chunk) => {
        const lines = chunk.trim().split(/\r?\n/);
        const name = lines[0];
        const status = (lines.find((l) => l.startsWith('@=')) || '@=ERR missing').slice(2);
        const trace = lines.slice(1).filter((l) => !l.startsWith('@='));
        return { name, status, trace };
      });
    expect(rustEntries).toHaveLength(DIFF_COUNT);

    const als = new AsyncLocalStorage();
    const origLog = console.log;
    const mismatches = [];
    console.log = (...args) => {
      const sink = als.getStore();
      if (sink) {
        sink.push(args.map(String).join(' '));
        return;
      }
      origLog(...args);
    };
    try {
      for (let i = 0; i < DIFF_COUNT; i++) {
        const name = `diff_${i}`;
        const bunTrace = [];
        const ac = new AbortController();
        let bunStatus = 'OK';
        let timedOut = false;
        let timer;
        await als.run(bunTrace, async () => {
          await Promise.race([
            new BunEngine({ signal: ac.signal })
              .flow(name)
              .run({})
              .catch((e) => {
                if (!timedOut) bunStatus = `ERR ${e.message}`;
              }),
            new Promise((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                bunStatus = 'HANG';
                resolve();
              }, 250);
            }),
          ]);
          clearTimeout(timer);
          await new Promise((r) => setTimeout(r, 25));
          ac.abort();
          await new Promise((r) => setTimeout(r, 3));
        });
        const rust = rustEntries[i];
        const bunLine = `${bunStatus} ${bunTrace.join(' ')}`.trim();
        const rustLine = `${rust.status} ${rust.trace.join(' ')}`.trim();
        if (bunLine !== rustLine) {
          mismatches.push(
            `MISMATCH ${name} (seed=${DIFF_SEED}):\n  FLOW: ${JSON.stringify(DIFF_FLOWS[name])}\n  BUN : ${bunLine}\n  RUST: ${rustLine}`
          );
        }
      }
    } finally {
      console.log = origLog;
    }
    expect(mismatches.join('\n\n')).toBe('');
  }, 120_000);

  describe('unordered: build-time validation (Rust)', () => {
    for (const val of ['true', 'false']) {
      test(`accepts unordered: ${val} with no unknown-key warning`, () => {
        const { gen } = buildTempRustProject(
          `unordered-${val}`,
          `main:\n  steps:\n    - p:\n        unordered: ${val}\n        parallel:\n          - a: { assign: [ { _t: 1 } ] }\n`,
          { extraFeatures: '  cli: false\n' }
        );
        expect({ status: gen.status, stderr: gen.stderr }).toMatchObject({ status: 0 });
        expect(gen.stderr).not.toMatch(/unordered|unknown/i);
      }, 60_000);
    }

    for (const [tag, raw] of [
      ['string', '"yes"'],
      ['number', '1'],
    ]) {
      test(`rejects unordered: ${raw} with step path`, () => {
        const { gen } = buildTempRustProject(
          `unordered-bad-${tag}`,
          `main:\n  steps:\n    - p:\n        unordered: ${raw}\n        parallel:\n          - a: { assign: [ { _t: 1 } ] }\n`,
          { extraFeatures: '  cli: false\n' }
        );
        expect(gen.status).not.toBe(0);
        expect(`${gen.stdout}\n${gen.stderr}`).toContain('/main/p');
      }, 60_000);
    }
  });

  describe('additional Rust scheduler e2e tests', () => {
    test.if(HAS_CARGO)('race sleeping loser drains before --cli-mode call exits', () => {
      const markerDir = makeTempDir('fnet-468-race-marker-');
      const markerFile = path.join(markerDir, 'loser.done');
      const touchScript = path.join(markerDir, 'touch.mjs');
      fs.writeFileSync(
        touchScript,
        `import fs from 'node:fs';\nfs.writeFileSync(process.argv[2], 'done', 'utf8');\nprocess.stdout.write(JSON.stringify({ ok: true }) + '\\n');\n`,
        'utf8'
      );
      const flowsYaml = `main:
  steps:
    - p:
        strategy: race
        parallel:
          - winner:
              return: win
          - loser:
              steps:
                - sl:
                    sleep: 80
                    assign: [ { _t: 1 } ]
                - mark:
                    pipeline: ${JSON.stringify(process.execPath)}
                    args:
                      - ${JSON.stringify(touchScript)}
                      - ${JSON.stringify(markerFile)}
        result: out
    - done:
        return: v::out
`;
      const built = buildTempRustProject('race-drain-rs', flowsYaml, {
        extraFeatures: '  cli: true\n',
      });
      expect(built.gen.status).toBe(0);
      const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'race-drain-rs'], {
        cwd: path.join(built.dir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 240_000,
      });
      expect(cargo.status, cargo.stderr).toBe(0);
      assertZeroWarnings(cargo.stdout, 'race-drain-rs');

      const run = spawnSync(built.binPath, ['--cli-mode', 'call'], {
        cwd: built.dir,
        input: '{}',
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 30_000,
      });
      expect({ status: run.status, stderr: run.stderr }).toMatchObject({ status: 0 });
      expect(normalizeResult(JSON.parse(run.stdout))).toEqual(['win']);
      expect(fs.existsSync(markerFile)).toBe(true);
    }, 240_000);

    test.if(HAS_CARGO)('mid-flight drop with pipeline: and wait: reaps child process', () => {
      const markerDir = makeTempDir('fnet-468-drop-pid-');
      const pidFile = path.join(markerDir, 'child.pid');
      const sleeperScript = path.join(markerDir, 'sleeper.mjs');
      fs.writeFileSync(
        sleeperScript,
        `import fs from 'node:fs';\nfs.writeFileSync(process.argv[2], String(process.pid), 'utf8');\nsetTimeout(() => {}, 30000);\n`,
        'utf8'
      );
      const flowsYaml = `main:
  steps:
    - p:
        parallel:
          - proc:
              pipeline: ${JSON.stringify(process.execPath)}
              args:
                - ${JSON.stringify(sleeperScript)}
                - ${JSON.stringify(pidFile)}
          - waiter:
              wait: never_comes
              assign: [ { _t: 1 } ]
`;
      const dropMain = `use drop_reap_rs::core::flow_engine::FlowContext;
use drop_reap_rs::core::flows;
use serde_json::json;
use std::time::Duration;

#[tokio::main]
async fn main() {
    let cancel = drop_reap_rs::core::flow_engine::CancelToken::new();
    let ctx = FlowContext::with_cancel(cancel.clone());
    let fut = flows::run_main(json!({}), &ctx);
    let timed_out = tokio::time::timeout(Duration::from_millis(400), fut).await;
    if let Ok(res) = timed_out {
        panic!("expected flow to still be waiting, got: {res:?}");
    }
    cancel.cancel();
    println!("DROPPED");
}
`;
      const built = buildTempRustProject('drop-reap-rs', flowsYaml, {
        extraFeatures: '  cli: false\n',
        extraBins: { drop_driver: dropMain },
      });
      expect(built.gen.status).toBe(0);
      const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'drop_driver'], {
        cwd: path.join(built.dir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 240_000,
      });
      expect(cargo.status, cargo.stderr).toBe(0);
      assertZeroWarnings(cargo.stdout, 'drop_driver');

      const driverBin = path.join(SHARED_CARGO_TARGET, 'debug', `drop_driver${EXE_EXT}`);
      const basePath = process.env.PATH || process.env.Path || '';
      const run = spawnSync(driverBin, [], {
        cwd: built.dir,
        encoding: 'utf8',
        env: makeChildEnv({ PATH: [markerDir, basePath].filter(Boolean).join(path.delimiter) }),
        timeout: 30_000,
      });
      expect({ status: run.status, stderr: run.stderr }).toMatchObject({ status: 0 });
      expect(run.stdout).toContain('DROPPED');
      expect(fs.existsSync(pidFile)).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(childPid).toBeGreaterThan(0);
      // Give the OS a moment to reap the terminated child.
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && isPidAlive(childPid)) {
        Bun.sleepSync(25);
      }
      expect(isPidAlive(childPid)).toBe(false);
    }, 240_000);

    test.if(HAS_CARGO)('200-level deep recursion inside parallel: preserves FIFO order and unwinds errors', () => {
      const flowsYaml = `recurse:
  params:
    - n
    - max
    - do_fail
  steps:
    - leaf_check:
        switch:
          - condition: "e::flow.get_var(\\"n\\").as_i64().unwrap_or(0) == 63"
            assign: [ { _t: 1 } ]
            print: D63
          - condition: "e::flow.get_var(\\"n\\").as_i64().unwrap_or(0) == 64"
            assign: [ { _t: 1 } ]
            print: D64
          - condition: "e::flow.get_var(\\"n\\").as_i64().unwrap_or(0) == 65"
            assign: [ { _t: 1 } ]
            print: D65
          - condition: "e::flow.get_var(\\"n\\").as_i64().unwrap_or(0) == 128"
            assign: [ { _t: 1 } ]
            print: D128
          - condition: "e::flow.get_var(\\"n\\").as_i64().unwrap_or(0) == 130 && flow.get_var(\\"do_fail\\").as_bool() == Some(true)"
            raise: deep_boom
    - done_check:
        switch:
          - condition: "e::flow.get_var(\\"n\\").as_i64().unwrap_or(0) >= flow.get_var(\\"max\\").as_i64().unwrap_or(0)"
            return: v::n
          - default:
              call: recurse
              args:
                n: "e::WrapValue(Some(flow.get_var(\\"n\\").as_i64().unwrap_or(0) + 1)).into_flow_opt()?"
                max: v::max
                do_fail: v::do_fail
              result: r
    - ret:
        return: v::r

main:
  steps:
    - p:
        parallel:
          - a:
              call: recurse
              args:
                n: 1
                max: 200
                do_fail: false
              result: deep_res
          - b:
              steps:
                - b1: { assign: [ { _t: 1 } ], print: B1 }
                - b2: { assign: [ { _t: 1 } ], print: B2 }
                - b3: { assign: [ { _t: 1 } ], print: B3 }
                - b4: { assign: [ { _t: 1 } ], print: B4 }
    - catch_deep:
        try:
          call: recurse
          args:
            n: 1
            max: 200
            do_fail: true
        except:
          assign:
            - caught_msg: "e::error[\\"message\\"].clone()"
          print: CAUGHT
    - out:
        return: v::caught_msg
`;
      const built = buildTempRustProject('deep-rec-rs', flowsYaml, {
        extraFeatures: '  cli: true\n',
      });
      expect(built.gen.status).toBe(0);
      const cargo = spawnSync('cargo', ['build', '--message-format=json', '--bin', 'deep-rec-rs'], {
        cwd: path.join(built.dir, '.workspace', 'rust'),
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 240_000,
      });
      expect(cargo.status, cargo.stderr).toBe(0);
      assertZeroWarnings(cargo.stdout, 'deep-rec-rs');

      const run = spawnSync(built.binPath, ['--cli-mode', 'call'], {
        cwd: built.dir,
        input: '{}',
        encoding: 'utf8',
        env: makeChildEnv(),
        timeout: 30_000,
      });
      expect({ status: run.status, stderr: run.stderr }).toMatchObject({ status: 0 });
      const caughtMsg = normalizeResult(JSON.parse(run.stdout.trim()));
      expect(caughtMsg).toContain('deep_boom');
      const lines = run.stderr.trim().split(/\r?\n/).filter(Boolean);
      expect(lines).toEqual(['D63', 'B1', 'D64', 'B2', 'D65', 'B3', 'D128', 'B4', 'D63', 'D64', 'D65', 'D128', 'CAUGHT']);
    }, 240_000);
  });
});
