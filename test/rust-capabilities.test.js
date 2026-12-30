import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CAPABILITIES,
  supports,
  isFeatureActive,
  evaluateCapability,
  evaluateFeatureCapabilities,
} from '../src/builder/common/capabilities.js';
import initFeatures from '../src/builder/api/init-features/index.js';
import { buildProjectView } from '../src/builder/common/views/project.js';
import { buildCliView } from '../src/builder/common/views/cli.js';
import { buildFlowView } from '../src/builder/common/views/flow.js';
import { buildHostView } from '../src/builder/common/views/host.js';
import { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';
import { checkRustSecretReads } from '../src/builder/common/secrets.js';
import { removeLegacyFlowBpmn } from '../src/builder/bpmn/index.js';
import { getWindowConfig } from '../src/builder/common/window/index.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_ENTRY = path.join(REPO_ROOT, 'src', 'fnet-cli', 'index.js');

function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

async function runCli(entry, cwd, args, env = {}) {
  const proc = Bun.spawn([process.execPath, entry, ...args], {
    cwd,
    env: { ...process.env, ...env },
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

function setNested(obj, dotPath, value) {
  const parts = dotPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = cur[parts[i]] || {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

describe('Group 2: single capability table parity & Rust checks (fnetai/cli#531)', () => {
  test('every configPath capability declares explicit `on` matching Bun activation across all 6 forms', () => {
    const forms = [
      ['true', true],
      ['false', false],
      ['{}', {}],
      ['{ enabled: true }', { enabled: true }],
      ['{ enabled: false }', { enabled: false }],
      ['{ other: 123 }', { other: 123 }],
    ];
    const expectedByMode = {
      enabled: { true: true, false: false, '{}': false, '{ enabled: true }': true, '{ enabled: false }': false, '{ other: 123 }': false },
      written: { true: true, false: false, '{}': true, '{ enabled: true }': true, '{ enabled: false }': false, '{ other: 123 }': true },
      true:    { true: true, false: false, '{}': false, '{ enabled: true }': false, '{ enabled: false }': false, '{ other: 123 }': false },
      truthy:  { true: true, false: false, '{}': false, '{ enabled: true }': true, '{ enabled: false }': false, '{ other: 123 }': true },
    };

    const configCaps = CAPABILITIES.filter((c) => c.configPath && !c.option);
    expect(configCaps.length).toBeGreaterThanOrEqual(9);

    for (const cap of configCaps) {
      expect(['enabled', 'written', 'true', 'truthy']).toContain(cap.on);
      for (const [label, value] of forms) {
        const expected = expectedByMode[cap.on][label];
        expect(isFeatureActive(cap, value), `${cap.id} (on=${cap.on}) form ${label}`).toBe(expected);

        const rule = cap.whenUnsupported?.rust?.node || cap.whenUnsupported?.rust?.flow;
        const kind = cap.whenUnsupported?.rust?.node ? 'node' : 'flow';
        if (!rule) continue;
        const features = setNested({}, cap.configPath, value);
        const warnings = [];
        let threw = false;
        try {
          evaluateFeatureCapabilities({ runtime: 'rust', kind, features, warn: (m) => warnings.push(m) });
        } catch {
          threw = true;
        }
        if (expected && rule === 'refuse') expect(threw, `${cap.id} should refuse ${label}`).toBe(true);
        if (expected && rule === 'warn') expect(warnings.length, `${cap.id} should warn ${label}`).toBeGreaterThan(0);
        if (!expected) {
          expect(threw, `${cap.id} must NOT refuse ${label}`).toBe(false);
          expect(warnings.length, `${cap.id} must NOT warn ${label}`).toBe(0);
        }
      }
    }
  });

  test('A7 & B10: Rust refuses host/app/form/cli.extend/back, warns on removed/symlinks/mcp.sdk/print_runners, and honors t::rust::s::features.<k>: false', async () => {
    const tmp = mkTemp('fnet-g2-features-', {
      'src/index.rs': 'pub fn default(v: serde_json::Value) -> Result<serde_json::Value, Box<dyn std::error::Error>> { Ok(v) }\n',
    });
    try {
      for (const [yamlKey, expectedRef] of [
        ['host: true', 't::rust::s::features.host: false'],
        ['app: true', 't::rust::s::features.app: false'],
        ['form: true', 't::rust::s::features.form: false'],
        ['cli:\n    extend: true', 'call: src:<mod>'],
        ['cli:\n    fargs: true', '--json'],
        ['cli:\n    a2a: true', 't::rust::s::features.cli.a2a: false'],
        ['back: true', 't::rust::s::features.back: false'],
      ]) {
        fs.writeFileSync(path.join(tmp, 'fnode.yml'), `name: ftest\nfeatures:\n  s::runtime.type: rust\n  ${yamlKey}\n`, 'utf8');
        const r = await runCli(FNODE_ENTRY, tmp, ['build', '--mode', 'file']);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(expectedRef);
      }

      // Dual-runtime opt-out really disables copy, app, host, cli.extend
      fs.writeFileSync(
        path.join(tmp, 'fnode.yml'),
        [
          'name: dual-optout',
          'features:',
          '  copy:',
          '    options:',
          '      targets: [{ src: a, dest: b }]',
          '  app: true',
          '  form: true',
          '  host: true',
          '  cli:',
          '    extend: true',
          't::rust::s::features.runtime.type: rust',
          't::rust::s::features.copy: false',
          't::rust::s::features.app: false',
          't::rust::s::features.form: false',
          't::rust::s::features.host: false',
          't::rust::s::features.cli.extend: false',
        ].join('\n') + '\n',
        'utf8'
      );
      const rOpt = await runCli(FNODE_ENTRY, tmp, ['build', '--mode', 'file', '--ftag', 'rust']);
      expect(rOpt.status).toBe(0);

      // Warn-only keys build with warnings
      fs.writeFileSync(
        path.join(tmp, 'fnode.yml'),
        'name: wtest\nfeatures:\n  s::runtime.type: rust\n  iife: true\n  symlinks: true\n  print_runners: true\n  app:\n    extend: true\n  cli:\n    node_options: --smol\n    node:\n      options: --smol\n    mcp:\n      sdk: 1\n',
        'utf8'
      );
      const rWarn = await runCli(FNODE_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rWarn.status).toBe(0);
      expect(rWarn.stderr).toContain('Ignored Node/Rollup-only feature(s): iife');
      expect(rWarn.stderr).toContain('features.symlinks');
      expect(rWarn.stderr).toContain('features.print_runners');
      expect(rWarn.stderr).toContain('features.cli.mcp.sdk');
      expect(rWarn.stderr).toContain('features.app.extend has no effect');
      expect(rWarn.stderr).toContain('features.cli.node_options has no effect');
      expect(rWarn.stderr).toContain('features.cli.node.options has no effect');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('B1: fnet deploy refuses Rust flow with exact message, and fnet cli:install installs it locally', async () => {
    const tmp = mkTemp('fnet-g2-b1-', {
      'fnet.yml': 'name: b1-flow\nfeatures:\n  s::runtime.type: rust\n  s::runtime.profile: debug\nflows: g::file://./src/index.yml\n',
      'src/index.yml': 'main:\n  steps:\n    - r:\n        return: 1\n',
      'fnet/targets.yaml': 'c:\n  type: crates\n  enabled: true\n  dryRun: true\n  version: "0.1.0"\n  params:\n    name: b1-flow\n',
    });
    const fakeHome = mkTemp('fnet-g2-b1-home-');
    try {
      const rDep = await runCli(FNET_ENTRY, tmp, ['deploy']);
      expect(rDep.status).toBe(1);
      expect(rDep.stderr).toContain("The target 'c' (crates) publishes Rust nodes to crates.io; a Rust flow cannot use it. Use type: binary (native release archives).");

      const rBuild = await runCli(FNET_ENTRY, tmp, ['build']);
      expect(rBuild.status).toBe(0);

      const rInst = await runCli(FNET_ENTRY, tmp, ['cli:install', '--yes'], { HOME: fakeHome, USERPROFILE: fakeHome });
      expect(rInst.status).toBe(0);
      expect(rInst.stdout).toContain('Binary installed successfully');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 120_000);

  test('B3: checkRustSecretReads accepts only Flownet crate::Context, handles char literals/Fn params, and runs in O(n)', () => {
    // Undeclared secret on crate::Context param -> throws
    expect(() =>
      checkRustSecretReads({
        source: 'pub fn default(v: Value, ctx: &crate::Context) -> Result<Value, E> { let _ = ctx.secret("undeclared"); Ok(v) }',
        filePath: 'src/index.rs',
        names: ['api_key'],
      })
    ).toThrow(/undeclared/);

    // Missing secrets: block with `use crate::Context;` -> throws
    expect(() =>
      checkRustSecretReads({
        source: 'use crate::Context;\npub fn default(v: Value, ctx: &Context) -> Result<Value, E> { let _ = ctx.secret("api_key"); Ok(v) }',
        filePath: 'src/index.rs',
        names: undefined,
      })
    ).toThrow(/declares no secrets:/);

    // Grouped import `use crate::{FlowError, Context};` -> throws
    expect(() =>
      checkRustSecretReads({
        source: 'use crate::{FlowError, Context};\npub fn default(v: Value, cx: &Context) -> Result<Value, FlowError> { let _ = cx.secret("x"); Ok(v) }',
        filePath: 'src/index.rs',
        names: ['api_key'],
      })
    ).toThrow(/\bx\b/);

    // User-defined `struct Context` without `use crate::Context` -> MUST stay silent
    expect(() =>
      checkRustSecretReads({
        source: 'pub struct Context { m: std::collections::HashMap<String, String> }\nimpl Context { pub fn secret(&self, k: &str) -> String { self.m[k].clone() } }\nfn go(cx: &Context) -> String { cx.secret("x") }',
        filePath: 'src/index.rs',
        names: undefined,
      })
    ).not.toThrow();

    // Foreign `vault::Context` -> MUST stay silent
    expect(() =>
      checkRustSecretReads({
        source: 'fn go(cx: &vault::Context) -> String { cx.secret("x") }',
        filePath: 'src/index.rs',
        names: undefined,
      })
    ).not.toThrow();

    // Non-Context receiver `vault.secret("x")` -> MUST stay silent
    expect(() =>
      checkRustSecretReads({
        source: 'pub fn default(v: Value) -> Result<Value, E> { let _ = vault.secret("x"); Ok(v) }',
        filePath: 'src/index.rs',
        names: ['api_key'],
      })
    ).not.toThrow();

    // Char literal `'"'` before ctx.secret(...) -> MUST still refuse
    expect(() =>
      checkRustSecretReads({
        source: 'fn go(ctx: &crate::Context) { let q = \'"\'; let _ = (q, ctx.secret("undeclared")); }',
        filePath: 'src/index.rs',
        names: ['api_key'],
      })
    ).toThrow(/undeclared/);

    // Parameter with nested parens `impl Fn(u8) -> u8` before ctx -> MUST still refuse
    expect(() =>
      checkRustSecretReads({
        source: 'fn go(f: impl Fn(u8) -> u8, ctx: &crate::Context) { let _ = (f(1), ctx.secret("undeclared")); }',
        filePath: 'src/index.rs',
        names: ['api_key'],
      })
    ).toThrow(/undeclared/);

    // Commented or string-literal ctx.secret -> MUST NOT throw
    expect(() =>
      checkRustSecretReads({
        source: 'pub fn default(v: Value, ctx: &crate::Context) -> Result<Value, E> { /* ctx.secret("fake") */ // ctx.secret("fake2")\n let s = "ctx.secret(\\"fake3\\")"; let _ = ctx.secret("api_key"); Ok(serde_json::json!(s)) }',
        filePath: 'src/index.rs',
        names: ['api_key'],
      })
    ).not.toThrow();

    // 4,000-line Rust file must scan linearly (< 50ms)
    const bigSource = [
      'use crate::Context;',
      ...Array.from({ length: 4000 }, (_, i) => `fn helper_${i}(x: i64) -> i64 { x + ${i} }`),
      'pub fn run(ctx: &Context) { let _ = ctx.secret("api_key"); }',
    ].join('\n');
    const t0 = performance.now();
    expect(() => checkRustSecretReads({ source: bigSource, filePath: 'src/big.rs', names: ['api_key'] })).not.toThrow();
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(50);
  });

  test('Bun initFeatures + views agree with capability `on` rule across all 6 forms', async () => {
    const forms = [
      ['true', true],
      ['false', false],
      ['{}', {}],
      ['{ enabled: true }', { enabled: true }],
      ['{ enabled: false }', { enabled: false }],
      ['{ other: 123 }', { other: 123 }],
    ];
    const tmp = mkTemp('fnet-g2-parity-');
    try {
      const runBun = async (rawFeatures, { copyTargets = false, kind = 'flow' } = {}) => {
        const atom = { type: 'workflow.app', doc: { name: 'p', features: structuredClone(rawFeatures) } };
        if (copyTargets) {
          atom.doc.features.copy_options = { targets: [{ src: 'a', dest: 'b' }] };
        }
        await initFeatures({
          atom,
          context: { kind, project: { projectDir: tmp } },
          setProgress: () => {},
        });
        const project = buildProjectView(atom, { kind, runtime: 'bun' });
        const cli = buildCliView(atom, { kind, runtime: 'bun', projectView: project });
        const host = buildHostView(atom, { kind, runtime: 'bun', projectView: project });
        const flow = buildFlowView(atom, { flow: { name: 'main', definition: { features: { back: rawFeatures.back } } } });
        return { atom, project, cli, host, flow };
      };

      // As with print_runners: an empty or switched-off map is no option, so the table does not warn for it.
      const nodeOptionsRead = (val, { atom }) =>
        Boolean(atom.doc.features.cli.node_options) && !(typeof val === 'object' && Object.values(val).every((v) => v === false));

      const probes = {
        // Note: on Bun, `cli.a2a: true` is normalized only by `initA2aRuntime` when a skill:/agent: trigger exists;
        // without triggers, `buildCliView` checks `cli.a2a?.enabled === true`.
        'cli-mode-a2a': async (val) => {
          const { cli } = await runBun({ cli: { a2a: val } });
          if (val === true) {
            expect(cli.a2aEnabled).toBe(false);
            return true;
          }
          return cli.a2aEnabled;
        },
        'cli-mode-app': async (val) => (await runBun({ cli: { app: val } })).cli.appEnabled,
        'cli-app-window': async (val) => {
          try {
            getWindowConfig({ projectFileParsed: { features: { cli: { app: { enabled: true, window: val } } } } });
            return true;
          } catch {
            return false;
          }
        },
        'host-bundle': async (val) => (await runBun({ host: val })).project.hostEnabled,
        'app-ux-layer': async (val) => (await runBun({ app: val })).atom.doc.features.app?.asked === true,
        'feature-form': async (val) => (await runBun({ form: val })).atom.doc.features.form_enabled === true,
        'cli-fargs': async (val) => (await runBun({ cli: { fargs: val } })).project.fargs.enabled,
        'feature-copy': async (val) => (await runBun({ copy: val }, { copyTargets: true })).project.copyEnabled,
        'feature-cli-extend': async (val) => (await runBun({ cli: { extend: val } })).cli.cliExtend,
        'feature-back': async (val) => (await runBun({ back: val })).flow.backEnabled,
        'flow-play': async (val) => {
          const { atom } = await runBun({ play: val });
          return atom.doc.features.play === true || atom.doc.features.play?.enabled === true;
        },
        'feature-symlinks': async (val) => (await runBun({ symlinks: val })).atom.doc.features.symlinks === true,
        'feature-app-extend': async (val) => (await runBun({ app: { extend: val } })).atom.doc.features.app.extend === true,
        'feature-cli-node-options': async (val) => nodeOptionsRead(val, await runBun({ cli: { node_options: val } })),
        'feature-cli-node-map-options': async (val) => nodeOptionsRead(val, await runBun({ cli: { node: { options: val } } })),
        'feature-cli-mcp-sdk': async (val) => {
          const f = val;
          return Boolean(f) && !(f === false || f === null || f === undefined || (typeof f === 'object' && Object.values(f).every((x) => x === false || x === null || x === undefined)));
        },
        // Bun's buildFlowView uses Boolean(features.print_runners); `on: "truthy"` additionally skips
        // disabling-only objects ({}, { enabled: false }) so empty/off maps do not false-warn.
        'feature-print-runners': async (val) => {
          const bunVal = (await runBun({ print_runners: val })).flow.printRunners;
          if (val && typeof val === 'object' && Object.values(val).every((v) => v === false)) {
            expect(bunVal).toBe(true);
            return false;
          }
          return bunVal;
        },
      };

      const configCaps = CAPABILITIES.filter((c) => c.configPath && !c.option);
      for (const cap of configCaps) {
        const probe = probes[cap.id];
        expect(typeof probe, `missing Bun probe for ${cap.id}`).toBe('function');
        for (const [label, value] of forms) {
          const expectedByCap = isFeatureActive(cap, value);
          const actualByBun = await probe(value);
          expect(actualByBun, `${cap.id} (on=${cap.on}) form ${label}`).toBe(expectedByCap);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('B5, B6, B8, B9: Rust flow refuses call+new/context/libExp, explicit play: true, flow back: true, bad tool $schema; supports cli: flow; warns on $play', async () => {
    const tmp = mkTemp('fnet-g2-flow-');
    try {
      // B5
      fs.writeFileSync(path.join(tmp, 'fnet.yml'), 'name: b5\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n', 'utf8');
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), 'main:\n  steps:\n    - s1:\n        call: sub\n        new: true\n        context: v::x\nsub:\n  steps:\n    - r:\n        return: 1\n', 'utf8');
      const rB5 = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rB5.status).toBe(1);
      expect(rB5.stderr).toContain("new:");

      // B5b: context: alone gives sharper Rust receiver hint
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), 'main:\n  steps:\n    - s1:\n        call: sub\n        context: v::x\nsub:\n  steps:\n    - r:\n        return: 1\n', 'utf8');
      const rB5Ctx = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rB5Ctx.status).toBe(1);
      expect(rB5Ctx.stderr).toContain("no 'this' receiver");

      // B6: cli: flow is now supported on Rust
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), 'main:\n  steps:\n    - r:\n        return: 1\ncli:\n  steps:\n    - r:\n        return: 2\n', 'utf8');
      const rB6 = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rB6.status).toBe(0);

      // B8: $play on plain fnet build warns and continues
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), '$play:\n  steps:\n    - screen: hi\nmain:\n  steps:\n    - r:\n        return: 1\n', 'utf8');
      const rB8Build = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rB8Build.status).toBe(0);
      expect(rB8Build.stderr).toContain('$play lists are ignored on the Rust runtime');

      // B8: fnet play refuses BEFORE Cargo
      const rB8Play = await runCli(FNET_ENTRY, tmp, ['play']);
      expect(rB8Play.status).toBe(1);
      expect(rB8Play.stderr).toContain('fnet play on the Rust runtime requires features.cli.app.enabled: true.');
      expect(rB8Play.stderr).not.toContain('Updating crates.io');

      // B8: explicit features.play: true refuses build
      fs.writeFileSync(path.join(tmp, 'fnet.yml'), 'name: b8e\nfeatures:\n  s::runtime.type: rust\n  play: true\nflows: g::file://./src/index.yml\n', 'utf8');
      const rB8Exp = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rB8Exp.status).toBe(1);
      expect(rB8Exp.stderr).toContain('t::rust::s::features.play: false');

      // flow-level features.back: true refuses build on Rust when Rust runs the flow
      fs.writeFileSync(path.join(tmp, 'fnet.yml'), 'name: b-back\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), 'main:\n  features:\n    back: true\n  steps:\n    - r:\n        return: 1\n', 'utf8');
      const rBack = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rBack.status).toBe(1);
      expect(rBack.stderr).toContain('features.back');

      // W16: app.features.back: true is built by Bun for the embedded page and must NOT be refused on Rust
      fs.writeFileSync(path.join(tmp, 'fnet.yml'), 'name: b-back-app\nfeatures:\n  s::runtime.type: rust\n  cli:\n    app:\n      enabled: true\nflows: g::file://./src/index.yml\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), 'main:\n  steps:\n    - r:\n        return: 1\napp:\n  features:\n    back: true\n  steps:\n    - r:\n        return: 1\n', 'utf8');
      const rBackApp = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rBackApp.status, rBackApp.stdout + rBackApp.stderr).toBe(0);

      // B9: invalid $schema on MCP tool refused on Rust
      fs.writeFileSync(path.join(tmp, 'fnet.yml'), 'name: b9\nfeatures:\n  s::runtime.type: rust\nflows: g::file://./src/index.yml\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'src/index.yml'), 'main:\n  tool:\n    description: t\n    input:\n      $schema: "https://example.com/unknown-dialect"\n      type: object\n      properties: {}\n  steps:\n    - r:\n        return: 1\n', 'utf8');
      const rB9 = await runCli(FNET_ENTRY, tmp, ['build', '--mode', 'file']);
      expect(rB9.status).toBe(1);
      expect(rB9.stderr).toContain('dialect the MCP SDK does not take');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('B11: assertTargetsCanRun reads deploy target support from single capability table', () => {
    for (const type of ['npm', 'atom']) {
      expect(() => assertTargetsCanRun({ t: { type, enabled: true, params: { name: '@s/n' } } }, { runtime: 'rust' })).toThrow();
      expect(() => assertTargetsCanRun({ t: { type, enabled: true, params: { name: '@s/n' } } }, { runtime: 'bun' })).not.toThrow();
    }
    for (const type of ['docker', 'rust-warp', 'rust']) {
      expect(() => assertTargetsCanRun({ t: { type, enabled: true } }, { runtime: 'rust' })).toThrow(/no longer in the Flownet CLI/);
      expect(() => assertTargetsCanRun({ t: { type, enabled: true } }, { runtime: 'bun' })).toThrow(/no longer in the Flownet CLI/);
    }
    expect(() => assertTargetsCanRun({ t: { type: 'gcs', enabled: true, params: { name: '@s/n' } } }, { runtime: 'rust', kind: 'node' })).toThrow(
      "The target 't' (gcs) uploads a project's browser page; a Rust node has no page. Use type: binary or type: crates."
    );
    expect(() => assertTargetsCanRun({ t: { type: 'gcs', enabled: true, params: { name: '@s/n' } } }, { runtime: 'rust', kind: 'flow' })).not.toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'gcs', enabled: true, params: { name: '@s/n' } } }, { runtime: 'bun', kind: 'node' })).not.toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'gcs', enabled: true, params: { name: '@s/n' } } }, { runtime: 'bun', kind: 'flow' })).not.toThrow();
    expect(supports('deploy-target-gcs', 'rust', 'node')).toBe('no');
    expect(supports('deploy-target-gcs', 'rust', 'flow')).toBe('yes');
    expect(() => assertTargetsCanRun({ t: { type: 'crates', enabled: true } }, { runtime: 'bun' })).toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'crates', enabled: true } }, { runtime: 'rust' })).not.toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'crates', enabled: true } }, { runtime: 'rust', kind: 'flow' })).toThrow(
      'The target \'t\' (crates) publishes Rust nodes to crates.io; a Rust flow cannot use it. Use type: binary (native release archives).'
    );
    expect(() => assertTargetsCanRun({ t: { type: 'binary', enabled: true } }, { runtime: 'bun', kind: 'node' })).not.toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'binary', enabled: true } }, { runtime: 'bun', kind: 'flow' })).not.toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'binary', enabled: true } }, { runtime: 'rust', kind: 'node' })).not.toThrow();
    expect(() => assertTargetsCanRun({ t: { type: 'binary', enabled: true } }, { runtime: 'rust', kind: 'flow' })).not.toThrow();
    expect(supports('deploy-target-crates', 'rust', 'node')).toBe('yes');
    expect(supports('deploy-target-crates', 'rust', 'flow')).toBe('no');
    expect(supports('deploy-target-binary', 'bun', 'node')).toBe('yes');
    expect(supports('deploy-target-binary', 'bun', 'flow')).toBe('yes');
    expect(supports('deploy-target-binary', 'rust', 'node')).toBe('yes');
    expect(supports('deploy-target-binary', 'rust', 'flow')).toBe('yes');
    expect(supports('ir-receive', 'rust', 'flow')).toBe('yes');
    expect(supports('ir-receive-no-ask', 'bun', 'flow')).toBe('yes');
    expect(supports('ir-receive-no-ask', 'rust', 'flow')).toBe('no');
    expect(supports('shell-filemap', 'bun', 'flow')).toBe('yes');
    expect(supports('shell-filemap', 'rust', 'flow')).toBe('no');
    expect(() =>
      evaluateCapability('ir-receive-no-ask', { runtime: 'rust', kind: 'flow', vars: { key: '/main/r', flowName: 'main' } })
    ).toThrow(
      "Step /main/r of flow main uses 'receive:' without 'ask:'. Waiting for a keyed message or a time alone needs a host that keeps runs (such as an Atom), which the Rust flow runtime does not have yet; use a Bun project to run it there."
    );
    expect(() =>
      evaluateCapability('shell-filemap', { runtime: 'rust', kind: 'flow', vars: { key: '/main/s' } })
    ).toThrow(
      "Step /main/s: shell: 'filemap:' is not supported in Rust flows yet; use a Bun flow, or call a shell-flow binary via call: bin:."
    );
  });

  test('B12: removeLegacyFlowBpmn deletes only CLI-written flow.bpmn inside fnet/', () => {
    const tmp = mkTemp('fnet-g2-b12-');
    try {
      const fnetDir = path.join(tmp, 'fnet');
      fs.mkdirSync(fnetDir, { recursive: true });
      const legacyFile = path.join(fnetDir, 'flow.bpmn');

      // Hand-authored BPMN stays
      fs.writeFileSync(legacyFile, '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"></bpmn:definitions>', 'utf8');
      expect(removeLegacyFlowBpmn(fnetDir, fnetDir)).toBe(false);
      expect(fs.existsSync(legacyFile)).toBe(true);

      // CLI-written BPMN is deleted
      fs.writeFileSync(legacyFile, '<?xml version="1.0"?><bpmn:definitions xmlns:flownet="http://flownet.ai/bpmn"></bpmn:definitions>', 'utf8');
      expect(removeLegacyFlowBpmn(fnetDir, fnetDir)).toBe(true);
      expect(fs.existsSync(legacyFile)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
