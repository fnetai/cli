import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { resolveTestCargoTargetDir } from './helpers/cargo-target.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET = path.join(ROOT, 'bin', 'fnet');
const HAS_CARGO = spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0;
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createAjv() {
  const ajv = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true });
  addFormats(ajv);
  return ajv;
}

const PARITY_CASES = [
  ['date valid', { type: 'object', properties: { d: { type: 'string', format: 'date' } } }, { d: '2026-02-28' }],
  ['date leap valid', { type: 'object', properties: { d: { type: 'string', format: 'date' } } }, { d: '2024-02-29' }],
  ['date 2026-02-31 invalid', { type: 'object', properties: { d: { type: 'string', format: 'date' } } }, { d: '2026-02-31' }],
  ['date 2026-02-29 non-leap invalid', { type: 'object', properties: { d: { type: 'string', format: 'date' } } }, { d: '2026-02-29' }],
  ['date-time valid', { type: 'object', properties: { d: { type: 'string', format: 'date-time' } } }, { d: '2026-01-01T10:00:00Z' }],
  ['date-time Tab:cdefg invalid', { type: 'object', properties: { d: { type: 'string', format: 'date-time' } } }, { d: '2026-01-01Tab:cdefg' }],
  ['date-time no tz invalid', { type: 'object', properties: { d: { type: 'string', format: 'date-time' } } }, { d: '2026-01-01T10:00:00' }],
  ['email valid', { type: 'object', properties: { e: { type: 'string', format: 'email' } } }, { e: 'a@b.com' }],
  ['email double dot invalid', { type: 'object', properties: { e: { type: 'string', format: 'email' } } }, { e: 'a..b@x.y.' }],
  ['email angle brackets invalid', { type: 'object', properties: { e: { type: 'string', format: 'email' } } }, { e: '<b>@x.y' }],
  ['uri valid', { type: 'object', properties: { u: { type: 'string', format: 'uri' } } }, { u: 'https://example.com/a' }],
  ['uri bad chars invalid', { type: 'object', properties: { u: { type: 'string', format: 'uri' } } }, { u: 'a:|\\^' }],
  ['integer enum 1', { type: 'object', properties: { n: { type: 'integer', enum: [1, 2] } } }, { n: 1 }],
  ['integer enum 1.0', { type: 'object', properties: { n: { type: 'integer', enum: [1, 2] } } }, { n: 1.0 }],
  ['integer enum 1.5', { type: 'object', properties: { n: { type: 'integer', enum: [1, 2] } } }, { n: 1.5 }],
  ['integer enum "1"', { type: 'object', properties: { n: { type: 'integer', enum: [1, 2] } } }, { n: '1' }],
  ['oneOf valid', { type: 'object', properties: { x: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] } } }, { x: 'a' }],
  ['oneOf invalid', { type: 'object', properties: { x: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] } } }, { x: 'c' }],
  ['oneOf dup invalid', { type: 'object', properties: { x: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'a', title: 'A2' }] } } }, { x: 'a' }],
  ['wrong type + enum', { type: 'object', properties: { x: { type: 'string', enum: ['a', 'b'] } } }, { x: 1 }],
  ['wrong type + oneOf', { type: 'object', properties: { x: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] } } }, { x: 1 }],
  ['string min/max valid', { type: 'object', properties: { s: { type: 'string', minLength: 2, maxLength: 4 } } }, { s: 'ab' }],
  ['string too short', { type: 'object', properties: { s: { type: 'string', minLength: 2, maxLength: 4 } } }, { s: 'a' }],
  ['string too long', { type: 'object', properties: { s: { type: 'string', minLength: 2, maxLength: 4 } } }, { s: 'abcde' }],
  ['number min/max valid', { type: 'object', properties: { n: { type: 'number', minimum: 0, maximum: 10 } } }, { n: 5 }],
  ['number below min', { type: 'object', properties: { n: { type: 'number', minimum: 0, maximum: 10 } } }, { n: -1 }],
  ['number above max', { type: 'object', properties: { n: { type: 'number', minimum: 0, maximum: 10 } } }, { n: 11 }],
  ['boolean valid', { type: 'object', properties: { b: { type: 'boolean' } } }, { b: true }],
  ['boolean invalid', { type: 'object', properties: { b: { type: 'boolean' } } }, { b: 'true' }],
  ['array items valid', { type: 'object', properties: { xs: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } } } }, { xs: ['a', 'b'] }],
  ['array items invalid', { type: 'object', properties: { xs: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } } } }, { xs: ['a', 'c'] }],
  ['required + addProp + prop', { type: 'object', properties: { a: { type: 'string', minLength: 3 } }, required: ['b'], additionalProperties: false }, { a: 'x', z: 1 }],
];

const UNSUPPORTED_CASES = [
  ['pattern', { type: 'object', properties: { x: { type: 'string', pattern: '^[a-z]+$' } } }, 'pattern'],
  ['multipleOf', { type: 'object', properties: { x: { type: 'number', multipleOf: 2 } } }, 'multipleOf'],
  ['exclusiveMinimum', { type: 'object', properties: { x: { type: 'number', exclusiveMinimum: 0 } } }, 'exclusiveMinimum'],
  ['uniqueItems', { type: 'object', properties: { x: { type: 'array', uniqueItems: true } } }, 'uniqueItems'],
  ['format uuid', { type: 'object', properties: { x: { type: 'string', format: 'uuid' } } }, 'format'],
  ['type list', { type: 'object', properties: { x: { type: ['string', 'null'] } } }, 'type'],
  ['minItems', { type: 'object', properties: { x: { type: 'array', minItems: 1 } } }, 'minItems'],
  ['maxItems', { type: 'object', properties: { x: { type: 'array', maxItems: 2 } } }, 'maxItems'],
  ['anyOf', { type: 'object', properties: { x: { anyOf: [{ type: 'string' }] } } }, 'anyOf'],
  ['root additionalProperties true', { type: 'object', properties: {}, additionalProperties: true }, 'additionalProperties'],
];

async function loadBunFlatValidator() {
  const basic = fs.readFileSync(path.join(ROOT, 'template/fnode/bun/src/default/validate/own/helpers/formats-basic.js.njk'), 'utf8').replace(/^\{#[\s\S]*?#\}\n/, '');
  const flat = fs.readFileSync(path.join(ROOT, 'template/fnode/bun/src/default/validate/own/helpers/flat-mcp.js.njk'), 'utf8').replace(/^\{#[\s\S]*?#\}\n/, '');
  const src = `${basic}\n${flat}`;
  return await import(`data:text/javascript;base64,${Buffer.from(src, 'utf8').toString('base64')}`);
}

function buildRustFlatHarness() {
  const stripHeader = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^\{#[\s\S]*?#\}\n/, '');
  const eqRs = stripHeader('template/fnode/rust/src/bin/cli/core/validate/own/helpers/equal.rs.njk');
  const fmtBasicRs = stripHeader('template/fnode/rust/src/bin/cli/core/validate/own/helpers/formats-basic.rs.njk');
  const schemaFull = stripHeader('template/fnode/rust/src/bin/cli/modes/mcp/elicitation/schema.rs.njk');
  const cut = schemaFull.indexOf('fn mcp_is_2026_request(');
  const schemaPure = schemaFull.slice(0, cut).replace(/fn mcp_json_to_elicitation_schema[\s\S]*?fn mcp_elicit_esc/, 'fn mcp_elicit_esc');

  const dir = makeTempDir('fnet-rust-elicit-parity-');
  const target = resolveTestCargoTargetDir('fnet-rust-mcp-target-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'Cargo.toml'),
    `[package]\nname = "elicit_parity"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde_json = "1"\nregex = "1"\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src/main.rs'),
    `use serde_json::{Map, Value};\n${eqRs}\n${fmtBasicRs}\n${schemaPure}\n` +
      `fn main() {\n` +
      `  let raw = std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap();\n` +
      `  let cases: Vec<Value> = serde_json::from_str(&raw).unwrap();\n` +
      `  let mut out = Vec::new();\n` +
      `  for c in cases {\n` +
      `    let schema = &c["schema"];\n` +
      `    let data: Map<String, Value> = c["data"].as_object().cloned().unwrap_or_default();\n` +
      `    match mcp_validate_elicit_answer(schema, &data) {\n` +
      `      None => out.push(Value::Null),\n` +
      `      Some(msg) => out.push(Value::String(msg)),\n` +
      `    }\n` +
      `  }\n` +
      `  println!("{}", serde_json::to_string(&out).unwrap());\n` +
      `}\n`,
    'utf8'
  );
  const res = spawnSync('cargo', ['build', '--offline', '--quiet'], {
    cwd: dir,
    env: { ...process.env, CARGO_TARGET_DIR: target.dir },
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(res.status, res.stderr).toBe(0);
  return { dir, bin: path.join(target.dir, 'debug', `elicit_parity${EXE_EXT}`), target };
}

function createMcpStdio(cmd, args, cwd) {
  const proc = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let seq = 1;
  const pending = new Map();
  let onServerReq = () => {};
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method && msg.id !== undefined) {
        onServerReq(msg);
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const send = (obj) => proc.stdin.write(`${JSON.stringify(obj)}\n`);
  const req = (method, params) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for ${method}; stderr=${stderr}`));
    }, 15_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    send({ jsonrpc: '2.0', id, method, params });
  });
  return {
    send,
    req,
    setOnServerReq: (fn) => { onServerReq = fn; },
    close: () => { try { proc.kill(); } catch {} },
  };
}

describe('MCP flat elicitation validator Ajv parity (#612)', () => {
  test('Bun flat-mcp matches Ajv byte-for-byte on closed list and rejects unsupported keywords', async () => {
    const ajv = createAjv();
    const { mcpValidateFlatSchema } = await loadBunFlatValidator();

    for (const [name, schema, data] of PARITY_CASES) {
      const fn = ajv.compile(schema);
      const ok = fn(structuredClone(data));
      const expected = ok ? null : ajv.errorsText(fn.errors);
      expect(mcpValidateFlatSchema(schema, data), name).toBe(expected);
    }

    for (const [name, schema, badKey] of UNSUPPORTED_CASES) {
      const err = mcpValidateFlatSchema(schema, {});
      expect(err, name).toContain(`Unsupported elicitation schema keyword "${badKey}"`);
    }
  });

  test.if(HAS_CARGO)('Rust elicitation/schema.rs matches Ajv byte-for-byte on closed list and rejects unsupported keywords', () => {
    const ajv = createAjv();
    const h = buildRustFlatHarness();
    const inputPath = path.join(h.dir, 'cases.json');
    const allCases = [
      ...PARITY_CASES.map(([, schema, data]) => ({ schema, data })),
      ...UNSUPPORTED_CASES.map(([, schema]) => ({ schema, data: {} })),
    ];
    fs.writeFileSync(inputPath, JSON.stringify(allCases), 'utf8');
    const run = spawnSync(h.bin, [inputPath], { encoding: 'utf8', timeout: 30_000 });
    expect(run.status, run.stderr).toBe(0);
    const results = JSON.parse(run.stdout);

    for (let i = 0; i < PARITY_CASES.length; i++) {
      const [name, schema, data] = PARITY_CASES[i];
      const fn = ajv.compile(schema);
      const ok = fn(structuredClone(data));
      const expected = ok ? null : ajv.errorsText(fn.errors);
      expect(results[i], name).toBe(expected);
    }
    for (let j = 0; j < UNSUPPORTED_CASES.length; j++) {
      const [name, , badKey] = UNSUPPORTED_CASES[j];
      expect(results[PARITY_CASES.length + j], name).toContain(`Unsupported elicitation schema keyword "${badKey}"`);
    }
  }, 180_000);

  test.if(HAS_CARGO)('front-door MCP stdio: Bun and Rust report identical errors and PROMPT_INVALID for 2026-02-31, too-long text, and bad choice', async () => {
    const flowsYaml = `main:
  steps:
    - ask_form:
        receive:
          ask:
            of: ops
            say: "Provide details"
            answers:
              - name: submit
                label: Submit
            form:
              type: object
              properties:
                when: { type: string, title: Date, format: date }
                note: { type: string, title: Note, maxLength: 4 }
                pick:
                  type: string
                  title: Pick
                  oneOf:
                    - { const: a, title: A }
                    - { const: b, title: B }
              required: [when, note, pick]
    - done:
        return: v::ask_form
`;
    const bunDir = makeTempDir('fnet-elicit-front-bun-');
    fs.mkdirSync(path.join(bunDir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(bunDir, 'fnet.yml'), `name: elicit-front\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`, 'utf8');
    fs.writeFileSync(path.join(bunDir, 'fnet/flows.yaml'), flowsYaml, 'utf8');
    const bb = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: bunDir, encoding: 'utf8', timeout: 60_000 });
    expect(bb.status, `${bb.stdout}\n${bb.stderr}`).toBe(0);
    const bunWs = path.join(bunDir, '.workspace/bun');
    expect(spawnSync('bun', ['install', '--ignore-scripts'], { cwd: bunWs, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);

    const rustDir = makeTempDir('fnet-elicit-front-rust-');
    const cargoTarget = resolveTestCargoTargetDir('fnet-rust-mcp-target-');
    fs.mkdirSync(path.join(rustDir, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(rustDir, 'fnet.yml'), `name: elicit-front\nfeatures:\n  s::runtime.type: rust\n  cli:\n    enabled: true\n    mcp:\n      enabled: true\n      transport: stdio\n`, 'utf8');
    fs.writeFileSync(path.join(rustDir, 'fnet/flows.yaml'), flowsYaml, 'utf8');
    const rb = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: rustDir, encoding: 'utf8', timeout: 60_000 });
    expect(rb.status, `${rb.stdout}\n${rb.stderr}`).toBe(0);
    const rustWs = path.join(rustDir, '.workspace/rust');
    const rcb = spawnSync('cargo', ['build', '--offline', '--quiet', '--bin', 'elicit-front'], {
      cwd: rustWs,
      env: { ...process.env, CARGO_TARGET_DIR: cargoTarget.dir },
      encoding: 'utf8',
      timeout: 180_000,
    });
    expect(rcb.status, rcb.stderr).toBe(0);
    const rustBin = path.join(cargoTarget.dir, 'debug', `elicit-front${EXE_EXT}`);

    const badPayloads = [
      [{ when: '2026-02-31', note: 'ok', pick: 'a' }, 'data/when must match format "date"'],
      [{ when: '2026-02-28', note: 'toolong', pick: 'a' }, 'data/note must NOT have more than 4 characters'],
      [{ when: '2026-02-28', note: 'ok', pick: 'z' }, 'data/pick must be equal to constant, data/pick must be equal to constant, data/pick must match exactly one schema in oneOf'],
    ];

    for (const [label, cmd, args, cwd] of [
      ['bun', 'bun', [path.join(bunWs, 'src/cli/index.js'), '--cli-mode', 'mcp', '--mcp-transport', 'stdio'], bunWs],
      ['rust', rustBin, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], rustWs],
    ]) {
      const client = createMcpStdio(cmd, args, cwd);
      try {
        await client.req('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: 'test', version: '1.0' },
        });
        client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        for (const [content, expectedErr] of badPayloads) {
          client.setOnServerReq((msg) => {
            client.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content } });
          });
          const res = await client.req('tools/call', { name: 'elicit-front', arguments: {} });
          expect(res.result?.isError, `${label} isError; res=${JSON.stringify(res)}`).toBe(true);
          expect(res.result?._meta?.['ai.flownet/error']?.code, `${label} code; res=${JSON.stringify(res)}`).toBe('PROMPT_INVALID');
          expect(res.result?.content?.[0]?.text, `${label} text; res=${JSON.stringify(res)}`).toContain(expectedErr);
        }
      } finally {
        client.close();
      }
    }
  }, 240_000);
});
