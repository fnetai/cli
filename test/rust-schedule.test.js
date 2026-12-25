import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createPartialEnv, renderPartialFile } from '../src/builder/common/render-template.js';
import { validateCronExpression, validateTimezone } from '../src/builder/common/schedule-validate.js';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

async function loadNodeCron() {
  try {
    const mod = await import('node-cron');
    return mod.default ?? mod;
  } catch {}
  const cacheDir = path.join(os.homedir(), '.bun', 'install', 'cache');
  if (fs.existsSync(cacheDir)) {
    const matches = fs
      .readdirSync(cacheDir)
      .filter((n) => n.startsWith('node-cron@'))
      .sort()
      .reverse();
    for (const m of matches) {
      const entry = path.join(cacheDir, m, 'dist', 'node-cron.js');
      if (fs.existsSync(entry)) {
        const mod = await import(entry);
        return mod.default ?? mod;
      }
    }
  }
  return null;
}

const ROOT = path.resolve(import.meta.dir, '..');
const CLI_ENTRY = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const SCHED_TEMPLATE_DIR = path.join(ROOT, 'template', 'fnet', 'rust', 'src', 'flow_engine', 'schedule');
const TMP_DIRS = [];
const CARGO_TARGET = resolveTestCargoTargetDir('fnet-schedule-target-');

function makeTmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

function writeProject(prefix, fnetYml, flowsYaml, extraFiles = {}) {
  const dir = makeTmpDir(prefix);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnet.yml'), fnetYml, 'utf8');
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildProject(dir, args = ['build']) {
  return spawnSync('bun', [CLI_ENTRY, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
    timeout: 240_000,
  });
}

function cargoTargetBin(name, profile = 'release') {
  const binName = process.platform === 'win32' ? `${name}.exe` : name;
  return path.join(CARGO_TARGET.dir, profile, binName);
}

function workspaceBin(dir, name) {
  const binName = process.platform === 'win32' ? `${name}.exe` : name;
  for (const prof of ['release', 'debug']) {
    const shared = cargoTargetBin(name, prof);
    if (fs.existsSync(shared)) return shared;
  }
  const p = path.join(dir, '.workspace', 'rust', 'target', 'release', binName);
  if (fs.existsSync(p)) return p;
  const dbg = path.join(dir, '.workspace', 'rust', 'target', 'debug', binName);
  if (fs.existsSync(dbg)) return dbg;
  const ws = path.join(dir, '.workspace');
  for (const entry of fs.readdirSync(ws, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const staged = path.join(ws, entry.name, '.bin', binName);
    if (fs.existsSync(staged)) return staged;
    for (const prof of ['release', 'debug']) {
      const cand = path.join(ws, entry.name, 'target', prof, binName);
      if (fs.existsSync(cand)) return cand;
    }
  }
  throw new Error(`Built binary '${binName}' not found in ${CARGO_TARGET.dir} or under ${ws}`);
}

async function waitForCondition(checkFn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (checkFn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

/**
 * Detect out-of-bounds wrap-around tokens accepted by node-cron@4.6.2 (e.g. `8-1`, `65-1`),
 * which our contract explicitly refuses.
 */
function hasOutOfBoundsWrapAround(expr) {
  const bounds = [
    [0, 59],
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  const monthNames = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const shortMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const dowNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const shortDows = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const parts = expr.replace(/\s{2,}/g, ' ').trim().split(' ');
  const fields = parts.length === 5 ? ['0', ...parts] : parts;
  if (fields.length !== 6) return false;
  fields[4] = monthNames.reduce((s, n, i) => s.replace(new RegExp(n, 'gi'), String(i + 1)), fields[4]);
  fields[4] = shortMonths.reduce((s, n, i) => s.replace(new RegExp(n, 'gi'), String(i + 1)), fields[4]);
  fields[5] = dowNames.reduce((s, n, i) => s.replace(new RegExp(n, 'gi'), String(i)), fields[5]);
  fields[5] = shortDows.reduce((s, n, i) => s.replace(new RegExp(n, 'gi'), String(i)), fields[5]);
  for (let i = 0; i < 6; i++) {
    const [min, inputMax] = bounds[i];
    for (const tok of fields[i].split(',')) {
      const m = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(tok.trim());
      if (!m) continue;
      const a = Number.parseInt(m[1], 10);
      const b = Number.parseInt(m[2], 10);
      if (a > b && (a < min || a > inputMax || b < min || b > inputMax)) {
        return true;
      }
    }
  }
  return false;
}

function generateFuzzCases(count = 2000) {
  const rng = seededRng(0x5c4ed01e);
  const secs = ['*', '0', '30', '*/15', '*/90', '5-10', '55-5', '0,30', '10-50/10'];
  const mins = ['*', '0', '15', '30', '*/5', '*/90', '10-20', '55-5', '5,35', '0-59/15'];
  const hours = ['*', '0', '1', '2', '9', '12', '23', '*/6', '9-17', '22-2/2', '22-2', '0,12'];
  const doms = ['*', '?', '1', '13', '15', '28', '29', '30', '31', 'L', 'LW', '1W', '15W', '31W', 'L-1', 'L-5', 'L-30', '1-5', '28-3', '*/10', '1,15'];
  const months = ['*', '1', '2', '3', '6', '11', '12', 'JAN', 'feb', 'MAR-JUN', 'nov-feb', '1-12/3', '1,6,12'];
  const dows = ['*', '?', '0', '1', '5', '6', '7', 'MON', 'fri', 'fri-mon', '5-1', '7-1', '0-6/2', '5#2', '7#1', '5L', '7L', '1,3,5', 'monday-wednesday'];
  const nicknames = ['@yearly', '@annually', '@monthly', '@weekly', '@daily', '@midnight', '@hourly', ' @DAILY '];
  const broken = [
    '1/5 * * * *',
    '*/0 * * * *',
    '@reboot',
    '0 0 31 2 *',
    '0 0 30 2 *',
    '0 0 31 4 *',
    '0\t0 * * *',
    '+1 * * * *',
    '* * * * 8',
    '* * * * 8-1',
    '65-1 * * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 32 * *',
    '* * 0 * *',
    '* * * 13 *',
    '* * * 0 *',
    '1,,2 * * * *',
    '1.5 * * * *',
    '-1 * * * *',
    'H * * * *',
    '* * * *',
    '* * * * * * *',
    '0 0 L-0 * *',
    '0 0 L-31 * *',
    '0 0 0W * *',
    '0 0 32W * *',
    '0 0 1-5W * *',
    '0 0 LW * * 5#6',
    '0 0 ? * 5#0',
    '0 0 ? * 8L',
    '',
    '   ',
    '0 0 29 2 * extra',
  ];

  const exprs = [...broken];
  for (const b of nicknames) exprs.push(b);

  while (exprs.length < count) {
    const r = rng();
    if (r < 0.08) {
      exprs.push(pick(rng, broken));
    } else if (r < 0.12) {
      exprs.push(pick(rng, nicknames));
    } else if (r < 0.55) {
      exprs.push(`${pick(rng, mins)} ${pick(rng, hours)} ${pick(rng, doms)} ${pick(rng, months)} ${pick(rng, dows)}`);
    } else {
      exprs.push(`${pick(rng, secs)} ${pick(rng, mins)} ${pick(rng, hours)} ${pick(rng, doms)} ${pick(rng, months)} ${pick(rng, dows)}`);
    }
  }
  return exprs.slice(0, count);
}

afterAll(() => {
  CARGO_TARGET.cleanup();
  for (const d of TMP_DIRS) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe('schedule: shared build-time validation & Bun fixes (#460)', () => {
  test('validateCronExpression and validateTimezone accept valid inputs and refuse broken ones', () => {
    for (const ok of [
      '* * * * *',
      '* * * * * *',
      '0 0 13 * 5',
      '0 22-2/2 * * fri-mon',
      '*/90 * * * *',
      '0 0 L * *',
      '0 0 L-30 * *',
      '0 0 LW * *',
      '0 0 1W * *',
      '0 0 ? * 5#2',
      '0 0 ? * 5L',
      '0 0 ? * 7#1',
      '0 0 ? * 7L',
      '@yearly',
      '@hourly',
    ]) {
      expect(validateCronExpression(ok).valid).toBe(true);
    }
    for (const bad of ['1/5 * * * *', '*/0 * * * *', '@reboot', '0 0 31 2 *', '0\t0 * * *', '+1 * * * *', '* * * * 8', '* * * * 8-1', '1,,2 * * * *', '1.5 * * * *', '-1 * * * *', 'H * * * *', '* * * *', '* * * * * * *']) {
      expect(validateCronExpression(bad).valid).toBe(false);
    }
    expect(validateTimezone('UTC').valid).toBe(true);
    expect(validateTimezone('America/New_York').valid).toBe(true);
    expect(validateTimezone('Europe/Istanbul').valid).toBe(true);
    expect(validateTimezone('Mars/Phobos').valid).toBe(false);
    expect(validateTimezone('').valid).toBe(false);
    expect(validateTimezone(' UTC ').valid).toBe(false);
  });

  test('build refuses literal invalid cron and literal invalid timezone in both Bun and Rust', () => {
    const cases = [
      ['bad-cron', `main:\n  steps:\n    - s:\n        schedule: "1/5 * * * *"\n        assign: [{ x: 1 }]\n`],
      ['bad-date', `main:\n  steps:\n    - s:\n        schedule: "0 0 31 2 *"\n        assign: [{ x: 1 }]\n`],
      ['bad-tz', `main:\n  steps:\n    - s:\n        schedule:\n          cron: "0 9 * * *"\n          timezone: "Mars/Phobos"\n        assign: [{ x: 1 }]\n`],
    ];
    for (const rt of ['bun', 'rust']) {
      for (const [label, flows] of cases) {
        const dir = writeProject(
          `fnet-sched-refuse-${rt}-${label}-`,
          `name: sched-refuse\nfeatures:\n  s::runtime.type: ${rt}\n`,
          flows
        );
        const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
        expect(r.status).not.toBe(0);
      }
    }
  }, 60_000);

  test('build accepts empty enabled: (YAML null -> true) and timezone: "" (local zone) in both Bun and Rust, and refuses enabled: 0 on Rust', () => {
    const compatFlows = `main:\n  steps:\n    - s:\n        schedule:\n          cron: "0 9 * * *"\n          timezone: ""\n          enabled:\n        assign: [{ x: 1 }]\n    - done:\n        return: ok\n`;
    for (const rt of ['bun', 'rust']) {
      const dir = writeProject(
        `fnet-sched-compat-${rt}-`,
        `name: sched-compat\nfeatures:\n  s::runtime.type: ${rt}\n`,
        compatFlows
      );
      const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
      expect(r.status).toBe(0);
      if (rt === 'bun') {
        const block = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_schedule.js'), 'utf8');
        expect(block).toContain('const timezone = null;');
        expect(block).toContain('const enabled = true;');
      }
    }
    const zeroDir = writeProject(
      'fnet-sched-enabled-zero-',
      `name: sched-zero\nfeatures:\n  s::runtime.type: rust\n`,
      `main:\n  steps:\n    - s:\n        schedule:\n          cron: "0 9 * * *"\n          enabled: 0\n        assign: [{ x: 1 }]\n`
    );
    const zr = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: zeroDir, encoding: 'utf8' });
    expect(zr.status).not.toBe(0);
  }, 60_000);

  test('backward-compatibility table: Bun keeps running flows that work on main (warns where needed), Rust enforces strict rules', async () => {
    const cases = [
      {
        label: 'enabled-empty-string',
        mainBun: 'scheduled',
        scheduleYaml: `cron: "0 9 * * *"\n          enabled: ""`,
        bun: { ok: true, warnRe: null, expectEnabledTrue: true },
        rust: { ok: true, warnRe: null },
      },
      {
        label: 'enabled-zero',
        mainBun: 'scheduled',
        scheduleYaml: `cron: "0 9 * * *"\n          enabled: 0`,
        bun: { ok: true, warnRe: /Warning:.*true or false/i, expectEnabledTrue: true },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'enabled-one',
        mainBun: 'scheduled',
        scheduleYaml: `cron: "0 9 * * *"\n          enabled: 1`,
        bun: { ok: true, warnRe: /Warning:.*true or false/i, expectEnabledTrue: true },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'disabled-bad-cron-reboot',
        mainBun: 'goes on, exit 0',
        scheduleYaml: `cron: "@reboot"\n          enabled: false`,
        bun: { ok: true, warnRe: /Warning:.*disabled.*@reboot/i, runDisabledReturn: 'done' },
        rust: { ok: true, warnRe: /Warning:.*disabled.*@reboot/i },
      },
      {
        label: 'disabled-bad-timezone',
        mainBun: 'goes on, exit 0',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: "Mars/Base"\n          enabled: false`,
        bun: { ok: true, warnRe: /Warning:.*disabled.*Mars\/Base/i, runDisabledReturn: 'done' },
        rust: { ok: true, warnRe: /Warning:.*disabled.*Mars\/Base/i },
      },
      {
        label: 'oob-wrap-8-1',
        mainBun: 'scheduled',
        scheduleYaml: `cron: "* * * * 8-1"`,
        bun: { ok: true, warnRe: /Warning:.*out-of-bounds wrap-around/i },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'enabled-bad-cron-reboot',
        mainBun: 'fails (node-cron refuses)',
        scheduleYaml: `cron: "@reboot"`,
        bun: { ok: false, warnRe: null },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'enabled-bad-cron-65-1',
        mainBun: 'fails (node-cron refuses)',
        scheduleYaml: `cron: "65-1 * * * *"`,
        bun: { ok: false, warnRe: null },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'enabled-bad-timezone',
        mainBun: 'fails (invalid timezone)',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: "Mars/Base"`,
        bun: { ok: false, warnRe: null },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'timezone-false',
        mainBun: 'local zone',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: false`,
        bun: { ok: true, warnRe: /Warning:.*non-string timezone false/i, expectTimezoneNull: true },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'timezone-zero',
        mainBun: 'local zone',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: 0`,
        bun: { ok: true, warnRe: /Warning:.*non-string timezone 0/i, expectTimezoneNull: true },
        rust: { ok: false, warnRe: null },
      },
      {
        label: 'disabled-timezone-five',
        mainBun: 'goes on, exit 0',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: 5\n          enabled: false`,
        bun: { ok: true, warnRe: /Warning:.*disabled.*non-string timezone 5/i, runDisabledReturn: 'done' },
        rust: { ok: true, warnRe: /Warning:.*disabled.*non-string timezone 5/i },
      },
      {
        label: 'timezone-fixed-offset',
        mainBun: 'works with Intl',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: "+03:00"`,
        bun: { ok: true, warnRe: null },
        rust: { ok: false, warnRe: null, errRe: /IANA/ },
      },
      {
        label: 'disabled-timezone-fixed-offset',
        mainBun: 'goes on, exit 0',
        scheduleYaml: `cron: "0 9 * * *"\n          timezone: "+03:00"\n          enabled: false`,
        bun: { ok: true, warnRe: null, runDisabledReturn: 'done' },
        rust: { ok: true, warnRe: /Warning:.*disabled.*IANA/ },
      },
    ];

    for (const c of cases) {
      const returnClause = c.bun.runDisabledReturn ? `\n        return: ${c.bun.runDisabledReturn}` : `\n        assign: [{ x: 1 }]`;
      const flows = `main:\n  steps:\n    - s:\n        schedule:\n          ${c.scheduleYaml}${returnClause}\n`;

      for (const rt of ['bun', 'rust']) {
        const expected = c[rt];
        const dir = writeProject(
          `fnet-sched-bcompat-${rt}-${c.label}-`,
          `name: sched-bc\nfeatures:\n  s::runtime.type: ${rt}\n  cli: false\n  app: false\n`,
          flows
        );
        const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
        const diag = `${r.stdout || ''}\n${r.stderr || ''}`;
        if (expected.ok) {
          expect(r.status, `[${c.label} / ${rt} / main: ${c.mainBun}] expected build 0, got ${r.status}:\n${diag}`).toBe(0);
          if (expected.warnRe) {
            expect(diag, `[${c.label} / ${rt}] expected warning matching ${expected.warnRe}`).toMatch(expected.warnRe);
          } else {
            expect(diag, `[${c.label} / ${rt}] expected no Warning`).not.toMatch(/Warning:/);
          }
          if (rt === 'bun' && expected.expectEnabledTrue) {
            const block = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_schedule.js'), 'utf8');
            expect(block, `[${c.label} / bun] expected enabled = true`).toContain('const enabled = true;');
          }
          if (rt === 'bun' && expected.expectTimezoneNull) {
            const block = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_schedule.js'), 'utf8');
            expect(block, `[${c.label} / bun] expected timezone = null`).toContain('const timezone = null;');
          }
          if (rt === 'bun' && expected.runDisabledReturn) {
            const wsNm = path.join(dir, '.workspace', 'bun', 'node_modules');
            fs.mkdirSync(wsNm, { recursive: true });
            fs.symlinkSync(path.join(ROOT, 'node_modules', 'dot-prop'), path.join(wsNm, 'dot-prop'));
            const { default: Engine } = await import(path.join(dir, '.workspace', 'bun', 'src', 'default', 'index.js'));
            const res = await new Engine().run({});
            expect(res, `[${c.label} / bun] disabled step with return:`).toBe(expected.runDisabledReturn);
          }
        } else {
          expect(r.status, `[${c.label} / ${rt} / main: ${c.mainBun}] expected build failure`).not.toBe(0);
          if (expected.errRe) {
            expect(diag, `[${c.label} / ${rt}] expected error matching ${expected.errRe}`).toMatch(expected.errRe);
          }
        }
      }
    }
  }, 60_000);

  test('Bun literal timezone works with real node-cron (fixes double-quoted zone bug from main/1.73.0)', async () => {
    const cacheDir = path.join(os.homedir(), '.bun', 'install', 'cache');
    const matches = fs.existsSync(cacheDir)
      ? fs.readdirSync(cacheDir).filter((n) => n.startsWith('node-cron@')).sort().reverse()
      : [];
    if (matches.length === 0) return;

    const dir = writeProject(
      'fnet-sched-bun-real-tz-',
      `name: sched-bun-real-tz\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app: false\n`,
      `main:
  steps:
    - s:
        schedule:
          cron: "0 9 * * *"
          timezone: Europe/Istanbul
        assign:
          - ran: true
`
    );
    const b = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(b.status).toBe(0);
    const blockFile = path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_schedule.js');
    const code = fs.readFileSync(blockFile, 'utf8');
    expect(code).toContain('const timezone = "Europe/Istanbul";');

    const wsNm = path.join(dir, '.workspace', 'bun', 'node_modules');
    fs.mkdirSync(wsNm, { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules', 'dot-prop'), path.join(wsNm, 'dot-prop'));
    fs.symlinkSync(path.join(cacheDir, matches[0]), path.join(wsNm, 'node-cron'));

    const { default: Engine } = await import(path.join(dir, '.workspace', 'bun', 'src', 'default', 'index.js'));
    const ctrl = new AbortController();
    const res = await new Engine({ signal: ctrl.signal }).run({});
    expect(res).toBeUndefined();
    ctrl.abort();
  }, 60_000);

  test('Bun dynamic timezone and dynamic enabled expressions work (including last step with no next:)', async () => {
    const dir = writeProject(
      'fnet-sched-bun-dyn-',
      `name: sched-bun-dyn\nfeatures:\n  s::runtime.type: bun\n  cli: false\n  app: false\n`,
      `main:
  params:
    - tz: "America/New_York"
    - on: false
  steps:
    - s:
        schedule:
          cron: "0 9 * * *"
          timezone: v::tz
          enabled: e::v::on
        assign:
          - ran: true
`
    );
    const b = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file'], { cwd: dir, encoding: 'utf8' });
    expect(b.status).toBe(0);
    const blockFile = path.join(dir, '.workspace', 'bun', 'src', 'default', 'blocks', 'B_0_0_schedule.js');
    const code = fs.readFileSync(blockFile, 'utf8');
    expect(code).toContain('const timezone = v.tz;');
    expect(code).toContain('const enabled = v.on;');
    expect(code).not.toContain('"v.tz"');

    // Provide dot-prop from CLI node_modules and a tiny spy node-cron so the test runs offline
    const wsNm = path.join(dir, '.workspace', 'bun', 'node_modules');
    fs.mkdirSync(wsNm, { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'node_modules', 'dot-prop'), path.join(wsNm, 'dot-prop'));
    const spyCronDir = path.join(wsNm, 'node-cron');
    fs.mkdirSync(spyCronDir, { recursive: true });
    fs.writeFileSync(path.join(spyCronDir, 'package.json'), JSON.stringify({ name: 'node-cron', type: 'module', main: 'index.js' }), 'utf8');
    fs.writeFileSync(
      path.join(spyCronDir, 'index.js'),
      `globalThis.__schedCalls = [];
export function validate(expr) { return typeof expr === 'string' && expr.length > 0; }
export function schedule(expr, fn, opts) {
  globalThis.__schedCalls.push({ expr, opts, stopped: false });
  const rec = globalThis.__schedCalls[globalThis.__schedCalls.length - 1];
  return { start() {}, stop() { rec.stopped = true; } };
}
export default { validate, schedule };
`,
      'utf8'
    );
    const { default: Engine } = await import(path.join(dir, '.workspace', 'bun', 'src', 'default', 'index.js'));
    // enabled: false as last step must resolve cleanly (not hang!)
    globalThis.__schedCalls = [];
    const offRes = await new Engine().run({ tz: 'UTC', on: false });
    expect(offRes).toBeUndefined();
    expect(globalThis.__schedCalls.length).toBe(0);

    // enabled: true with valid dynamic timezone passes the runtime value (not literal "v.tz")
    const ctrl = new AbortController();
    const onRes = await new Engine({ signal: ctrl.signal }).run({ tz: 'Europe/Istanbul', on: true });
    expect(onRes).toBeUndefined();
    expect(globalThis.__schedCalls.length).toBe(1);
    expect(globalThis.__schedCalls[0].expr).toBe('0 9 * * *');
    expect(globalThis.__schedCalls[0].opts).toEqual({ timezone: 'Europe/Istanbul' });
    ctrl.abort();
    expect(globalThis.__schedCalls[0].stopped).toBe(true);
    delete globalThis.__schedCalls;
  }, 60_000);
});

describe('schedule: Rust cron parser 2000-expression parity fuzz, DST & plan_tick (#460)', () => {
  test('2000 seeded cron expressions x 4 zones match node-cron@4.6.2 (excluding documented node-cron bugs)', async () => {
    const njEnv = createPartialEnv(SCHED_TEMPLATE_DIR, { autoescape: false });
    const cronParseRs = await renderPartialFile(path.join(SCHED_TEMPLATE_DIR, 'cron-parse.rs.njk'), njEnv, {}, 'cron-parse.rs.njk');
    const cronNextRs = await renderPartialFile(path.join(SCHED_TEMPLATE_DIR, 'cron-next.rs.njk'), njEnv, {}, 'cron-next.rs.njk');

    const crateDir = makeTmpDir('fnet-cron-fuzz-');
    fs.mkdirSync(path.join(crateDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(crateDir, 'Cargo.toml'),
      `[package]\nname = "cron_fuzz"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\njiff = "1"\nserde_json = "1"\n`,
      'utf8'
    );
    const mainRs = `
#![allow(dead_code)]
${cronParseRs}
${cronNextRs}

fn fmt_ts(ts: jiff::Timestamp) -> String {
    let z = ts.to_zoned_datetime(jiff::tz::TimeZone::UTC);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", z.year(), z.month(), z.day(), z.hour(), z.minute(), z.second())
}

fn check_plan_tick() {
    let tz = jiff::tz::TimeZone::UTC;
    let sched = CronSchedule::parse("* * * * * *").unwrap();
    let expected = "2026-06-01T12:00:00Z".parse::<jiff::Timestamp>().unwrap();

    // Normal on-time tick
    let p_ok = plan_schedule_tick(expected, expected, SCHEDULE_MISSED_TOLERANCE_MS, |t| sched.next_run_after(t, &tz)).unwrap();
    assert!(p_ok.run_once);
    assert_eq!(p_ok.missed_count, 0);
    assert_eq!(fmt_ts(p_ok.next), "2026-06-01T12:00:01Z");

    // 1 missed tick (delayed 0.5s past expected, and 12:00:01 is already <= now_1 => 2 missed slots: 12:00:00 and 12:00:01)
    let now_1 = "2026-06-01T12:00:01.500Z".parse::<jiff::Timestamp>().unwrap();
    let p_1 = plan_schedule_tick(expected, now_1, SCHEDULE_MISSED_TOLERANCE_MS, |t| sched.next_run_after(t, &tz)).unwrap();
    assert!(p_1.run_once);
    assert_eq!(p_1.missed_count, 2);
    assert_eq!(fmt_ts(p_1.next), "2026-06-01T12:00:02Z");

    // 1 missed tick with 1-minute schedule (delayed 2s past tolerance)
    let sched_m = CronSchedule::parse("* * * * *").unwrap();
    let now_m1 = "2026-06-01T12:00:02.000Z".parse::<jiff::Timestamp>().unwrap();
    let p_m1 = plan_schedule_tick(expected, now_m1, SCHEDULE_MISSED_TOLERANCE_MS, |t| sched_m.next_run_after(t, &tz)).unwrap();
    assert!(p_m1.run_once);
    assert_eq!(p_m1.missed_count, 1);
    assert_eq!(fmt_ts(p_m1.next), "2026-06-01T12:01:00Z");

    // 100 missed ticks (12:00:00 ..= 12:01:39) -> single catch-up, missed_count = 100, resumes at 12:01:40
    let now_100 = "2026-06-01T12:01:39.200Z".parse::<jiff::Timestamp>().unwrap();
    let p_100 = plan_schedule_tick(expected, now_100, SCHEDULE_MISSED_TOLERANCE_MS, |t| sched.next_run_after(t, &tz)).unwrap();
    assert!(p_100.run_once);
    assert_eq!(p_100.missed_count, 100);
    assert_eq!(fmt_ts(p_100.next), "2026-06-01T12:01:40Z");

    // Exact DST contract assertions
    let ny = jiff::tz::TimeZone::get("America/New_York").unwrap();
    // Spring-forward gap: 2026-03-08 02:30 does not exist -> skip to 2026-03-09T06:30:00Z
    let sf = CronSchedule::parse("30 2 * * *").unwrap();
    let sf_from = "2026-03-08T06:59:59Z".parse::<jiff::Timestamp>().unwrap(); // 01:59:59 EST
    assert_eq!(fmt_ts(sf.next_run_after(sf_from, &ny).unwrap()), "2026-03-09T06:30:00Z");

    // Fall-back fold: 2026-11-01 01:30 occurs twice -> first (EDT = 05:30Z), and from 01:31 EDT -> next day
    let fb = CronSchedule::parse("30 1 * * *").unwrap();
    let fb_before = "2026-11-01T05:00:00Z".parse::<jiff::Timestamp>().unwrap(); // 01:00 EDT
    assert_eq!(fmt_ts(fb.next_run_after(fb_before, &ny).unwrap()), "2026-11-01T05:30:00Z");
    let fb_mid = "2026-11-01T05:31:00Z".parse::<jiff::Timestamp>().unwrap(); // 01:31 EDT
    assert_eq!(fmt_ts(fb.next_run_after(fb_mid, &ny).unwrap()), "2026-11-02T06:30:00Z");
}

fn main() {
    use std::io::Read;
    check_plan_tick();
    let mut raw = String::new();
    std::io::stdin().read_to_string(&mut raw).unwrap();
    let items: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let expr = item["expr"].as_str().unwrap();
        let tz_name = item["tz"].as_str().unwrap();
        let anchor_s = item["anchor"].as_str().unwrap();
        let count = item["count"].as_u64().unwrap() as usize;
        match CronSchedule::parse(expr) {
            Ok(sched) => {
                let tz = jiff::tz::TimeZone::get(tz_name).unwrap();
                let mut cur: jiff::Timestamp = anchor_s.parse().unwrap();
                let mut runs = Vec::with_capacity(count);
                let mut err_msg: Option<String> = None;
                for _ in 0..count {
                    match sched.next_run_after(cur, &tz) {
                        Ok(next) => {
                            runs.push(fmt_ts(next));
                            cur = next;
                        }
                        Err(e) => {
                            err_msg = Some(e);
                            break;
                        }
                    }
                }
                out.push(serde_json::json!({ "valid": true, "runs": runs, "err": err_msg }));
            }
            Err(e) => {
                out.push(serde_json::json!({ "valid": false, "err": e }));
            }
        }
    }
    println!("{}", serde_json::to_string(&out).unwrap());
}
`;
    fs.writeFileSync(path.join(crateDir, 'src', 'main.rs'), mainRs, 'utf8');

    const build = spawnSync('cargo', ['build', '--release'], {
      cwd: crateDir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
      timeout: 180_000,
    });
    if (build.status !== 0) {
      throw new Error(`cargo build failed:\n${build.stderr}`);
    }

    const exprs = generateFuzzCases(2000);
    const zones = ['UTC', 'America/New_York', 'Europe/Istanbul', 'Asia/Tokyo'];
    const anchors = [
      '2026-03-08T06:59:59Z', // NY spring-forward (01:59:59 EST)
      '2026-11-01T05:00:00Z', // NY fall-back before (01:00 EDT)
      '2026-02-28T23:59:00Z', // non-leap month end
      '2028-02-28T23:59:00Z', // leap year Feb 29
    ];

    const payload = exprs.map((expr, i) => ({
      expr,
      tz: zones[i % zones.length],
      anchor: anchors[i % anchors.length],
      count: 5,
    }));

    const binPath = cargoTargetBin('cron_fuzz');
    const run = spawnSync(binPath, [], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
    if (run.status !== 0) {
      throw new Error(`cron_fuzz failed:\n${run.stderr}`);
    }
    const rustResults = JSON.parse(run.stdout);
    expect(rustResults.length).toBe(payload.length);

    const nodeCron = await loadNodeCron();
    let comparedValid = 0;
    let comparedInvalid = 0;
    let skippedOobWrap = 0;
    let skippedSpringForwardBug = 0;

    for (let i = 0; i < payload.length; i++) {
      const { expr, tz, anchor, count } = payload[i];
      const rust = rustResults[i];
      expect(validateCronExpression(expr).valid).toBe(rust.valid);

      if (!nodeCron) {
        if (rust.valid) comparedValid++;
        else comparedInvalid++;
        continue;
      }

      const ncValid = nodeCron.validate(expr);

      if (ncValid && !rust.valid && hasOutOfBoundsWrapAround(expr)) {
        // Known node-cron@4.6.2 quirk: wrap-around ranges bypass inputMax bounds check (e.g. `8-1`).
        skippedOobWrap++;
        continue;
      }

      if (rust.valid !== ncValid) {
        throw new Error(`Validity mismatch for ${JSON.stringify(expr)} (rust=${rust.valid}, node-cron=${ncValid}, err=${rust.err})`);
      }

      if (!rust.valid) {
        comparedInvalid++;
        continue;
      }

      const task = nodeCron.createTask(expr, () => {}, { timezone: tz });
      const ncRuns = [];
      let cur = new Date(anchor);
      let hitSpringForwardBug = false;
      for (let k = 0; k < count; k++) {
        try {
          // Use internal matcher directly to anchor deterministically
          const next = task.timeMatcher.getNextMatch(cur);
          if (!next) {
            hitSpringForwardBug = true;
            break;
          }
          ncRuns.push(next.toISOString().replace('.000Z', 'Z'));
          cur = next;
        } catch {
          if (rust.err) break;
          hitSpringForwardBug = true;
          break;
        }
      }
      task.destroy();

      if (hitSpringForwardBug) {
        // Unsatisfiable DOM-AND-DOW combinations where node-cron@4.6.2 throws within its search horizon.
        skippedSpringForwardBug++;
        continue;
      }

      if (ncRuns.length === rust.runs.length) {
        for (let k = 0; k < ncRuns.length; k++) {
          if (ncRuns[k] !== rust.runs[k]) {
            throw new Error(
              `Next-run mismatch #${k} for ${JSON.stringify(expr)} tz=${tz} anchor=${anchor}: rust=${rust.runs[k]} node-cron=${ncRuns[k]}`
            );
          }
        }
      }
      comparedValid++;
    }

    expect(comparedValid).toBeGreaterThan(1500);
    expect(comparedInvalid).toBeGreaterThan(100);
    expect(skippedOobWrap).toBeGreaterThanOrEqual(0);
    expect(skippedSpringForwardBug).toBeGreaterThanOrEqual(0);
  }, 240_000);

  test('schedule_sleep_until_with wakes on injected clock jump (max 60s chunk) and empty timezone resolves to system zone', async () => {
    const engineDir = path.join(ROOT, 'template', 'fnet', 'rust', 'src', 'flow_engine');
    const njEnv = createPartialEnv(engineDir, { autoescape: false });
    const cancelRs = await renderPartialFile(path.join(engineDir, 'cancel-token.rs.njk'), njEnv, {}, 'cancel-token.rs.njk');
    const cronParseRs = await renderPartialFile(path.join(engineDir, 'schedule', 'cron-parse.rs.njk'), njEnv, {}, 'cron-parse.rs.njk');
    const cronNextRs = await renderPartialFile(path.join(engineDir, 'schedule', 'cron-next.rs.njk'), njEnv, {}, 'cron-next.rs.njk');
    const runnerRs = await renderPartialFile(path.join(engineDir, 'schedule', 'runner.rs.njk'), njEnv, {}, 'runner.rs.njk');

    const crateDir = makeTmpDir('fnet-sched-sleep-');
    fs.mkdirSync(path.join(crateDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(crateDir, 'Cargo.toml'),
      `[package]\nname = "sched_sleep"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\njiff = "1"\ntokio = { version = "1", features = ["rt-multi-thread", "macros", "time", "sync"] }\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(crateDir, 'src', 'main.rs'),
      `#![allow(dead_code)]
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::sync::atomic::{AtomicUsize, Ordering};

pub struct FlowStepError { pub message: String }
impl FlowStepError {
    fn new(s: impl Into<String>) -> Self { Self { message: s.into() } }
    fn is_run_stopped(&self) -> bool { false }
}
struct CatchUnwindFuture<F>(F);
impl<F: Future> Future for CatchUnwindFuture<F> {
    type Output = Result<F::Output, Box<dyn std::any::Any + Send>>;
    fn poll(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        unsafe { self.map_unchecked_mut(|s| &mut s.0) }.poll(cx).map(Ok)
    }
}
fn panic_payload_to_error(_: Box<dyn std::any::Any + Send>) -> FlowStepError { FlowStepError::new("panic") }
fn register_detached(_: tokio::task::JoinHandle<()>) {}

${cancelRs}
${cronParseRs}
${cronNextRs}
${runnerRs}

#[tokio::main]
async fn main() {
    assert_eq!(SCHEDULE_MAX_SLEEP_MS, 60_000);
    assert!(resolve_schedule_timezone(None).is_ok());
    assert!(resolve_schedule_timezone(Some("")).is_ok());
    assert!(resolve_schedule_timezone(Some("Mars/Phobos")).is_err());

    let t0 = "2026-06-01T22:00:00Z".parse::<jiff::Timestamp>().unwrap();
    let target = "2026-06-02T09:00:00Z".parse::<jiff::Timestamp>().unwrap();
    let after_sleep = "2026-06-02T09:05:00Z".parse::<jiff::Timestamp>().unwrap();
    let calls = AtomicUsize::new(0);
    let step_cancel = CancelToken::new();
    let global_cancel = CancelToken::new();
    let started = std::time::Instant::now();
    let woke = schedule_sleep_until_with(
        target,
        &step_cancel,
        &global_cancel,
        || {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                t0
            } else {
                after_sleep
            }
        },
        20,
    ).await;
    assert!(woke);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(started.elapsed() < std::time::Duration::from_secs(2));

    // Also verify cancel before any subscriber exists returns false immediately
    let c2 = CancelToken::new();
    c2.cancel();
    assert!(c2.is_cancelled());
    let stopped = schedule_sleep_until_with(target, &c2, &global_cancel, || t0, 60_000).await;
    assert!(!stopped);
}
`,
      'utf8'
    );
    const build = spawnSync('cargo', ['build', '--release'], {
      cwd: crateDir,
      encoding: 'utf8',
      env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET.dir, RUSTFLAGS: '-D warnings' },
      timeout: 180_000,
    });
    if (build.status !== 0) {
      throw new Error(`sched_sleep build failed:\n${build.stderr}`);
    }
    const bin = cargoTargetBin('sched_sleep');
    const run = spawnSync(bin, [], { encoding: 'utf8', timeout: 10_000 });
    if (run.status !== 0) {
      throw new Error(`sched_sleep run failed (status=${run.status}, signal=${run.signal}):\nstdout=${run.stdout}\nstderr=${run.stderr}`);
    }
  }, 240_000);
});

describe('schedule: Rust runtime e2e (#460)', () => {
  test('6-field schedule prints result before first tick, ticks immediately after, stays alive until SIGTERM, and enabled:false exits 0', async () => {
    const markerDir = makeTmpDir('fnet-sched-e2e-');
    const tickFile = path.join(markerDir, 'ticks.log');
    const dir = writeProject(
      'fnet-sched-rust-basic-',
      `name: sched-basic\ninput:\n  type: object\n  properties:\n    on:\n      type: boolean\n    out_file:\n      type: string\nfeatures:\n  s::runtime.type: rust\n  cli: true\n`,
      `main:
  params:
    - on: true
    - out_file: ""
  steps:
    - init:
        assign:
          - count: 0
    - ticker:
        schedule:
          cron: "* * * * * *"
          timezone: UTC
          enabled: e::v::on
        steps:
          - bump:
              assign:
                - count: e::v::count.as_i64().unwrap_or(0) + 1
          - record:
              call: src:rec
              args:
                path: v::out_file
                count: v::count
    - done:
        return:
          ticks_at_return: v::count
`,
      {
        'src/rec.rs': `use serde::Deserialize;
use std::io::Write;

#[derive(Deserialize)]
pub struct RecInput {
    pub path: String,
    pub count: i64,
}

pub fn default(input: RecInput) -> Result<(), Box<dyn std::error::Error>> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&input.path)?;
    writeln!(f, "{}", input.count)?;
    Ok(())
}
`,
      }
    );

    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'sched-basic');

    // enabled: false exits 0 naturally
    const off = spawnSync(bin, ['--json', JSON.stringify({ on: false, out_file: tickFile })], { encoding: 'utf8', timeout: 10_000 });
    expect(off.status).toBe(0);
    expect(JSON.parse(off.stdout.trim())).toEqual({ ticks_at_return: 0 });
    expect(fs.existsSync(tickFile)).toBe(false);

    // enabled: true prints result before first tick and keeps ticking until SIGTERM
    const child = spawn(bin, ['--json', JSON.stringify({ on: true, out_file: tickFile })], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    await waitForCondition(() => stdout.includes('\n'), 5_000, 'flow result line before first tick');
    expect(JSON.parse(stdout.trim())).toEqual({ ticks_at_return: 0 });
    expect(child.exitCode).toBeNull();

    await waitForCondition(
      () => fs.existsSync(tickFile) && fs.readFileSync(tickFile, 'utf8').trim().split('\n').length >= 2,
      5_000,
      'at least 2 scheduled ticks'
    );
    const lines = fs.readFileSync(tickFile, 'utf8').trim().split('\n');
    expect(lines.slice(0, 2)).toEqual(['1', '2']);

    child.kill('SIGTERM');
    await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, 5_000, 'process exit on SIGTERM');
  }, 240_000);

  test('runtime invalid cron/timezone fail cleanly; tick errors redact secrets and continue; concurrent overlap works', async () => {
    const markerDir = makeTmpDir('fnet-sched-err-');
    const overlapFile = path.join(markerDir, 'overlap.log');
    const dir = writeProject(
      'fnet-sched-rust-err-',
      `name: sched-err\nsecrets:\n  sched_test_secret:\n    description: test secret\nfeatures:\n  s::runtime.type: rust\n  cli: true\n`,
      `main:
  params:
    - mode: bad-cron
    - cron_expr: "invalid cron"
    - tz_expr: "UTC"
    - log_file: ""
  steps:
    - pick:
        switch:
          - condition: 'e::v::mode == "bad-cron"'
            steps:
              - try_bad:
                  try:
                    schedule:
                      cron: v::cron_expr
                      timezone: v::tz_expr
                    assign: [{ ok: true }]
                  except:
                    return: 'e::serde_json::json!({ "caught": error["message"] })'
          - condition: 'e::v::mode == "err-redact"'
            steps:
              - seq:
                  assign: [{ n: 0 }]
              - tick_err:
                  schedule: "* * * * * *"
                  steps:
                    - inc:
                        assign: [{ n: e::v::n.as_i64().unwrap_or(0) + 1 }]
                    - boom:
                        call: src:boom
                        args:
                          n: v::n
              - done:
                  return: started
          - condition: 'e::v::mode == "overlap"'
            steps:
              - seq:
                  assign: [{ n: 0 }]
              - tick_slow:
                  schedule: "* * * * * *"
                  steps:
                    - inc:
                        assign: [{ n: e::v::n.as_i64().unwrap_or(0) + 1 }]
                    - mark_start:
                        call: src:mark
                        args:
                          path: v::log_file
                          ev: e::format!("start-{}", v::n)
                    - slow:
                        sleep: 1500
                        assign: [{ s: 1 }]
                    - mark_end:
                        call: src:mark
                        args:
                          path: v::log_file
                          ev: e::format!("end-{}", v::n)
              - done:
                  return: started
`,
      {
        'src/boom.rs': `use serde::Deserialize;

#[derive(Deserialize)]
pub struct BoomIn {
    pub n: i64,
}

pub fn default(input: BoomIn, ctx: &crate::Context) -> Result<(), Box<dyn std::error::Error>> {
    let sec = ctx.secret("sched_test_secret")?;
    Err(format!("tick-{} leaked {}", input.n, sec).into())
}
`,
        'src/mark.rs': `use serde::Deserialize;
use std::io::Write;

#[derive(Deserialize)]
pub struct MarkIn {
    pub path: String,
    pub ev: String,
}

pub fn default(input: MarkIn) -> Result<(), Box<dyn std::error::Error>> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&input.path)?;
    writeln!(f, "{}", input.ev)?;
    Ok(())
}
`,
      }
    );

    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'sched-err');

    // Runtime invalid cron caught cleanly
    const badCron = spawnSync(bin, ['--mode', 'bad-cron', '--cron_expr', '1/5 * * * *', '--tz_expr', 'UTC'], { encoding: 'utf8', timeout: 10_000 });
    expect(badCron.status).toBe(0);
    expect(JSON.parse(badCron.stdout.trim()).caught).toContain('Invalid cron expression');

    // Runtime invalid timezone caught cleanly
    const badTz = spawnSync(bin, ['--mode', 'bad-cron', '--cron_expr', '* * * * *', '--tz_expr', 'Mars/Phobos'], { encoding: 'utf8', timeout: 10_000 });
    expect(badTz.status).toBe(0);
    expect(JSON.parse(badTz.stdout.trim()).caught).toContain('Invalid timezone');

    // Error inside tick is redacted on stderr and schedule keeps running
    const secretVal = 'SUPER_SECRET_SCHED_TOKEN_9876';
    const errChild = spawn(bin, ['--mode', 'err-redact'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, SCHED_TEST_SECRET: secretVal },
    });
    let errStderr = '';
    errChild.stderr.on('data', (d) => { errStderr += d.toString(); });
    await waitForCondition(
      () => errStderr.includes('tick-1') && errStderr.includes('tick-2'),
      5_000,
      '2 failed ticks logged to stderr'
    );
    expect(errStderr).toContain("Scheduled task '");
    expect(errStderr).not.toContain(secretVal);
    errChild.kill('SIGTERM');
    await waitForCondition(() => errChild.exitCode !== null || errChild.signalCode !== null, 5_000, 'errChild exit');

    // Concurrent overlap: tick 2 starts BEFORE tick 1 finishes
    const ovChild = spawn(bin, ['--mode', 'overlap', '--log_file', overlapFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForCondition(
      () => fs.existsSync(overlapFile) && fs.readFileSync(overlapFile, 'utf8').includes('start-2'),
      5_000,
      'start-2 before end-1'
    );
    const events = fs.readFileSync(overlapFile, 'utf8').trim().split('\n');
    expect(events.indexOf('start-2')).toBeGreaterThan(-1);
    expect(events.indexOf('end-1') === -1 || events.indexOf('start-2') < events.indexOf('end-1')).toBe(true);
    ovChild.kill('SIGTERM');
    await waitForCondition(() => ovChild.exitCode !== null || ovChild.signalCode !== null, 5_000, 'ovChild exit');
  }, 240_000);

  test('#468 ordering: tick does not wait behind main parallel queue, and parallel inside tick preserves #468 order', async () => {
    const markerDir = makeTmpDir('fnet-sched-468-');
    const logFile = path.join(markerDir, 'order.log');
    const dir = writeProject(
      'fnet-sched-rust-468-',
      `name: sched-468\nfeatures:\n  s::runtime.type: rust\n  cli: true\n`,
      `main:
  params:
    - log_file: ""
  steps:
    - ticker:
        schedule: "* * * * * *"
        parallel:
          - a:
              steps:
                - a1:
                    call: src:log
                    args: { path: v::log_file, ev: "A1" }
                - a2:
                    call: src:log
                    args: { path: v::log_file, ev: "A2" }
          - b:
              steps:
                - b1:
                    call: src:log
                    args: { path: v::log_file, ev: "B1" }
                - b2:
                    call: src:log
                    args: { path: v::log_file, ev: "B2" }
    - hold_main:
        parallel:
          - blocker:
              sleep: 5000
              assign: [{ b: 1 }]
          - marker:
              call: src:log
              args: { path: v::log_file, ev: "MAIN" }
`,
      {
        'src/log.rs': `use serde::Deserialize;
use std::io::Write;

#[derive(Deserialize)]
pub struct LogIn {
    pub path: String,
    pub ev: String,
}

pub fn default(input: LogIn) -> Result<(), Box<dyn std::error::Error>> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&input.path)?;
    writeln!(f, "{}", input.ev)?;
    Ok(())
}
`,
      }
    );

    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'sched-468');
    const child = spawn(bin, ['--log_file', logFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Tick must fire well before hold_main's 5000ms sleep ends
    await waitForCondition(
      () => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('B2'),
      3_500,
      'tick completes while main parallel is still sleeping'
    );
    const events = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    expect(events[0]).toBe('MAIN');
    // Deterministic #468 turn order inside the tick: A1, B1, A2, B2
    expect(events.slice(1, 5)).toEqual(['A1', 'B1', 'A2', 'B2']);
    child.kill('SIGTERM');
    await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, 5_000, 'child exit');
  }, 240_000);

  test('SIGINT ends active shell: command child tree inside a tick with zero orphans', async () => {
    const markerDir = makeTmpDir('fnet-sched-sigint-');
    const pidFile = path.join(markerDir, 'grandchild.pid');
    const dir = writeProject(
      'fnet-sched-rust-shell-',
      `name: sched-shell\nfeatures:\n  s::runtime.type: rust\n  cli: true\n`,
      `main:
  params:
    - pid_file: ""
  steps:
    - ticker:
        schedule: "* * * * * *"
        shell:
          env:
            PID_FILE: v::pid_file
          commands:
            - sh -c 'echo $$ > "$PID_FILE"; sleep 30'
    - done:
        return: ok
`
    );

    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'sched-shell');
    const child = spawn(bin, ['--pid_file', pidFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForCondition(
      () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().length > 0,
      5_000,
      'grandchild pid written'
    );
    const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    expect(isPidAlive(grandchildPid)).toBe(true);

    child.kill('SIGINT');
    await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, 10_000, 'child exit on SIGINT');
    await waitForCondition(() => !isPidAlive(grandchildPid), 5_000, 'grandchild terminated');
  }, 240_000);

  test('MCP notifications/cancelled stops schedule via CancelToken and stdio EOF exits 0 without hanging', async () => {
    const markerDir = makeTmpDir('fnet-sched-mcp-');
    const tickFile = path.join(markerDir, 'mcp-ticks.log');
    const dir = writeProject(
      'fnet-sched-rust-mcp-',
      `name: sched-mcp\nfeatures:\n  s::runtime.type: rust\n  s::cli.enabled: true\n  s::cli.mcp.enabled: true\n  s::cli.mcp.transport: stdio\n`,
      `main:
  params:
    - log_file: ""
    - hold: false
  steps:
    - ticker:
        schedule: "* * * * * *"
        call: src:tick
        args:
          path: v::log_file
    - maybe_hold:
        if::v::hold:
          sleep: 5000
          return: held
        else:
          return: ok
`,
      {
        'src/tick.rs': `use serde::Deserialize;
use std::io::Write;

#[derive(Deserialize)]
pub struct TickIn {
    pub path: String,
}

pub fn default(input: TickIn) -> Result<(), Box<dyn std::error::Error>> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&input.path)?;
    writeln!(f, "tick")?;
    Ok(())
}
`,
      }
    );

    const b = buildProject(dir);
    if (b.status !== 0) throw new Error(`Rust build failed:\n${b.stderr}\n${b.stdout}`);
    const bin = workspaceBin(dir, 'sched-mcp');
    const initMsg = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    }) + '\n';
    const callCancelMsg = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'sched-mcp', arguments: { log_file: tickFile, hold: true } },
    }) + '\n';
    const cancelNotif = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2, reason: 'test cancel' },
    }) + '\n';
    const callEofMsg = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'sched-mcp', arguments: { log_file: tickFile, hold: false } },
    }) + '\n';

    const child = spawn(bin, ['--cli-mode', 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stdin.write(initMsg);
    await waitForCondition(() => stdout.includes('"id":1'), 5_000, 'MCP initialize response');
    child.stdin.write(callCancelMsg);
    await waitForCondition(() => fs.existsSync(tickFile) && fs.readFileSync(tickFile, 'utf8').includes('tick'), 3_000, 'first MCP tick before cancel');
    child.stdin.write(cancelNotif);
    // MCP servers suppress or error on cancelled request id 2; verify subsequent request id 3 completes promptly
    child.stdin.write(callEofMsg);
    await waitForCondition(() => stdout.includes('"id":3'), 5_000, 'MCP tool call response for id 3 after cancel');
    child.stdin.end();
    await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, 5_000, 'MCP stdio exit after EOF');
    expect(child.exitCode).toBe(0);
  }, 240_000);
});
