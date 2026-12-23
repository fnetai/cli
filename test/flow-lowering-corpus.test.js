import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createContext } from '../src/fnet-cli/context.js';
import FlowFrontend from '../src/builder/flow-frontend/index.js';

const CLI_ENTRY = path.resolve(import.meta.dir, '../src/fnet-cli/index.js');
const CORPUS_DIR = path.resolve(import.meta.dir, 'fixtures/flow-lowering-corpus');
const EXPECTED_DIR = path.join(CORPUS_DIR, 'expected');
const FNET_REF_DIR = path.resolve(import.meta.dir, '../fnet-reference');

const TMP_DIRS = [];

function walkFiles(dir, root = dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, walkFiles(full, root));
    else out[path.relative(root, full)] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

function buildCase(srcDir, tag, extraArgs = [], extraEnv = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-corpus-')));
  TMP_DIRS.push(tmp);
  fs.cpSync(srcDir, tmp, {
    recursive: true,
    filter: (s) => !s.includes('.workspace') && !s.includes('node_modules'),
  });
  const args = [CLI_ENTRY, 'build', '--mode', 'file', ...(tag ? ['--ftag', tag] : []), ...extraArgs];
  const r = spawnSync('bun', args, { cwd: tmp, encoding: 'utf8', env: { ...process.env, ...extraEnv } });
  const blocks = walkFiles(path.join(tmp, '.workspace/bun/src/default/blocks'));
  const cliIndex = fs.existsSync(path.join(tmp, '.workspace/bun/src/cli/index.js'))
    ? fs.readFileSync(path.join(tmp, '.workspace/bun/src/cli/index.js'), 'utf8')
    : null;
  const irJson = fs.existsSync(path.join(tmp, '.workspace/bun/flow.ir.json'))
    ? fs.readFileSync(path.join(tmp, '.workspace/bun/flow.ir.json'), 'utf8')
    : null;
  return { status: r.status, blocks, cliIndex, irJson, dir: tmp, stderr: r.stderr, stdout: r.stdout };
}

async function compileStandaloneIR(dir, tag) {
  const origCwd = process.cwd();
  process.chdir(dir);
  try {
    const context = await createContext(
      { mode: 'file', emitIr: true, ...(tag ? { ftag: [tag] } : {}) },
      { build: true }
    );
    const frontend = new FlowFrontend(context);
    await frontend.compile({ buildMode: false });
    await frontend.resolve();
    return JSON.stringify(frontend.buildIR(), null, 2) + '\n';
  } finally {
    process.chdir(origCwd);
  }
}

describe('Phase 8a.2: 43-case lowering regression corpus (byte-parity with main + documented fixes)', () => {
  afterAll(() => {
    for (const d of TMP_DIRS) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });
  test('all 30 lowering flows, 11 edge probes, keyorder, and completer match committed expected JS outputs byte-for-byte', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXPECTED_DIR, 'manifest.json'), 'utf8'));

    for (let i = 1; i <= 30; i++) {
      const tag = `l${String(i).padStart(2, '0')}`;
      const expected = manifest[tag];
      const actual = buildCase(path.join(CORPUS_DIR, 'lower'), tag);
      expect(actual.status).toBe(expected.status);
      expect(Object.keys(actual.blocks).sort()).toEqual(expected.files);
      for (const rel of expected.files) {
        const expectedContent = fs.readFileSync(path.join(EXPECTED_DIR, tag, rel), 'utf8');
        expect(actual.blocks[rel]).toBe(expectedContent);
      }
    }

    for (let i = 1; i <= 11; i++) {
      const tag = `e${String(i).padStart(2, '0')}`;
      const expected = manifest[tag];
      const actual = buildCase(path.join(CORPUS_DIR, 'edge'), tag);
      expect(actual.status).toBe(expected.status);
      expect(Object.keys(actual.blocks).sort()).toEqual(expected.files);
      for (const rel of expected.files) {
        const expectedContent = fs.readFileSync(path.join(EXPECTED_DIR, tag, rel), 'utf8');
        expect(actual.blocks[rel]).toBe(expectedContent);
      }
    }

    // Explicit e04 guard: e::__proto__ is dropped identically to base (never sets runtime prototype)
    const e04 = fs.readFileSync(path.join(EXPECTED_DIR, 'e04', 'B_0_0_assign.js'), 'utf8');
    expect(e04).toContain('flow.set("o", { a: 1, b: 2 })');
    expect(e04).not.toContain('__proto__');

    for (const name of ['keyorder', 'completer']) {
      const expected = manifest[name];
      const actual = buildCase(path.join(CORPUS_DIR, name), null);
      expect(actual.status).toBe(expected.status);
      expect(Object.keys(actual.blocks).sort()).toEqual(expected.files);
      for (const rel of expected.files) {
        const expectedContent = fs.readFileSync(path.join(EXPECTED_DIR, name, 'blocks', rel), 'utf8');
        expect(actual.blocks[rel]).toBe(expectedContent);
      }
      if (expected.hasCliIndex) {
        const expectedCli = fs.readFileSync(path.join(EXPECTED_DIR, name, 'cli-index.js'), 'utf8');
        expect(actual.cliIndex).toBe(expectedCli);
      }
    }
  }, 60_000);

  test('documented intentional fixes: $ replacement patterns (l16), $::...:: code-injection security fix (l17), U+2028 in e:: (l18), and timezone-independent !!timestamp under e:: (e07, #348)', () => {
    // l16: String.replace $ patterns preserved verbatim (base corrupted $$ -> $ and $& -> {stmt})
    const l16 = buildCase(path.join(CORPUS_DIR, 'lower'), 'l16');
    expect(l16.status).toBe(0);
    expect(l16.blocks['B_0_0_assign.js']).toContain('fmt("$$")');
    expect(l16.blocks['B_0_0_assign.js']).toContain('v.items["$&"]');

    // l17 (security fix): "$::process.exit(3)::" inside plain string stays a JSON string literal, never injected as code
    const l17 = buildCase(path.join(CORPUS_DIR, 'lower'), 'l17');
    expect(l17.status).toBe(0);
    expect(l17.blocks['B_0_0_assign.js']).toContain('flow.set("inj", "$::process.exit(3)::")');
    expect(l17.blocks['B_0_0_assign.js']).toContain('flow.set("pair", ["$::", v.x])');

    // l18: e:: containing U+2028 line separator is lowered as code, not left as a "$::...::" string
    const l18 = buildCase(path.join(CORPUS_DIR, 'lower'), 'l18');
    expect(l18.status).toBe(0);
    expect(l18.blocks['B_0_0_assign.js']).toContain('flow.set("ls", "a\u2028b" + v.x)');

    // e07 (#348): !!timestamp under e:: lowers to UTC ISO string identically across time zones
    const zones = ['UTC', 'Europe/Berlin', 'America/New_York', 'Asia/Tokyo'];
    const baseline = buildCase(path.join(CORPUS_DIR, 'edge'), 'e07', ['--emit-ir'], { TZ: zones[0] });
    expect(baseline.status).toBe(0);
    expect(baseline.blocks['B_0_0_assign.js']).toContain('when: "2020-01-02T00:00:00.000Z"');
    expect(baseline.blocks['B_0_0_assign.js']).not.toContain('GMT');
    for (const tz of zones.slice(1)) {
      const other = buildCase(path.join(CORPUS_DIR, 'edge'), 'e07', ['--emit-ir'], { TZ: tz });
      expect(other.status).toBe(0);
      expect(other.blocks['B_0_0_assign.js']).toBe(baseline.blocks['B_0_0_assign.js']);
      expect(other.irJson).toBe(baseline.irJson);
    }
  }, 60_000);

  test('builder --emit-ir and standalone FlowFrontend.buildIR() produce byte-identical IR (incl. mcp-10, mcp-14, completer)', async () => {
    // completer fixture (resource list + complete)
    const comp = buildCase(path.join(CORPUS_DIR, 'completer'), null, ['--emit-ir']);
    expect(comp.status).toBe(0);
    const compStandalone = await compileStandaloneIR(comp.dir, null);
    expect(comp.irJson).toBe(compStandalone);

    // fnet-reference mcp-10 & mcp-14 (MCP resources with list + templates + completions)
    for (const tag of ['mcp-10', 'mcp-14']) {
      const built = buildCase(FNET_REF_DIR, tag, ['--emit-ir']);
      expect(built.status).toBe(0);
      const standalone = await compileStandaloneIR(built.dir, tag);
      expect(built.irJson).toBe(standalone);
    }
  }, 60_000);

  test('I1: call use:e::member keeps libExp free of LIBRARY. JS-ism in IR while lowering to LIBRARY.member for Bun', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-i1-')));
    TMP_DIRS.push(dir);
    fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'fmt.js'), 'export const format = (x) => String(x);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'fnet.yml'), 'name: i1-test\nfeatures:\n  s::runtime.type: bun\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'fnet', 'flows.yaml'),
      `main:
  steps:
    - c:
        from: fmt
        call: use:e::format
        args:
          - hello
        result: out
`,
      'utf8'
    );

    const r = spawnSync('bun', [CLI_ENTRY, 'build', '--mode', 'file', '--emit-ir'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);

    const irText = fs.readFileSync(path.join(dir, '.workspace', 'bun', 'flow.ir.json'), 'utf8');
    const ir = JSON.parse(irText);
    const callNode = ir.nodes['/main/c'];
    expect(callNode.payload.libMember).toBe('format');
    expect(callNode.payload.libExp).toEqual({ $expr: 'e', source: 'format' });
    expect(irText).not.toContain('LIBRARY.');

    // Bun lowered block still emits LIBRARY.format identically to base
    const blockJs = fs.readFileSync(path.join(dir, '.workspace/bun/src/default/blocks/B_0_0_call.js'), 'utf8');
    expect(blockJs).toContain('LIBRARY.format');

    // Standalone IR === builder IR
    const standalone = await compileStandaloneIR(dir, null);
    expect(irText).toBe(standalone);
  }, 60_000);
});
