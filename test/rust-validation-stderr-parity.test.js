import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const TEST_TIMEOUT = 180_000;
const ANSI_RE = /\x1b\[/;

describe('Bun–Rust twin parity: validation errors on stderr (#265)', () => {
  const tmpDirs = [];

  function makeTempDir(prefix, files = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return dir;
  }

  afterAll(() => {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    'Bun and Rust nodes both exit 1 with empty stdout and plain Validation Errors details on stderr',
    () => {
      const sharedSchema = `input:
  type: object
  required: [name]
  properties:
    name:
      type: string
    count:
      type: integer
      minimum: 1
      default: 1
`;

      const bunDir = makeTempDir('fnet-265-twin-bun-', {
        'fnode.yml': `name: twin-val-stderr
features:
  s::runtime.type: bun
  app: false
${sharedSchema}`,
        'src/index.js': 'export default async (args) => ({ name: args.name, count: args.count });\n',
      });

      const rustDir = makeTempDir('fnet-265-twin-rust-', {
        'fnode.yml': `name: twin-val-stderr
features:
  s::runtime.type: rust
  runtime:
    validate_input: true
    profile: dev
  app: false
${sharedSchema}`,
        'src/index.rs': `use serde_json::{json, Value};

pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error>> {
    Ok(json!({
        "name": input.get("name").cloned().unwrap_or(Value::Null),
        "count": input.get("count").cloned().unwrap_or(Value::Null),
    }))
}
`,
      });

      const bunBuild = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: bunDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(bunBuild.status).toBe(0);
      const bunCli = path.join(bunDir, '.workspace', 'dist', 'cli', 'esm', 'index.js');

      const rustBuild = spawnSync(process.execPath, [FNODE_CLI, 'build', '--dev'], {
        cwd: rustDir,
        encoding: 'utf8',
        timeout: 180_000,
      });
      expect(rustBuild.status).toBe(0);
      const rustBin = path.join(
        rustDir,
        '.workspace',
        '.bin',
        process.platform === 'win32' ? 'twin-val-stderr.exe' : 'twin-val-stderr'
      );

      const runBun = (argv) =>
        spawnSync(process.execPath, [bunCli, ...argv], {
          encoding: 'utf8',
          timeout: 15_000,
        });
      const runRust = (argv) =>
        spawnSync(rustBin, argv, {
          encoding: 'utf8',
          timeout: 15_000,
        });

      const invalidCases = [
        { label: 'missing required', argv: ['--count', '2'], keyword: 'required' },
        { label: 'minimum violation', argv: ['--name', 'Ada', '--count', '0'], keyword: 'minimum' },
        { label: 'type violation', argv: ['--name', 'Ada', '--count', 'abc'], keyword: 'type' },
      ];

      for (const tc of invalidCases) {
        const b = runBun(tc.argv);
        const r = runRust(tc.argv);
        for (const [rt, res] of [
          ['bun', b],
          ['rust', r],
        ]) {
          expect(res.status, `${rt} ${tc.label} exit`).toBe(1);
          expect(res.stdout, `${rt} ${tc.label} stdout empty`).toBe('');
          expect(res.stderr, `${rt} ${tc.label} header`).toContain('Validation Errors:');
          expect(res.stderr, `${rt} ${tc.label} instancePath`).toContain('- instancePath:');
          expect(res.stderr, `${rt} ${tc.label} keyword`).toContain(`  keyword: ${tc.keyword}`);
          expect(res.stderr, `${rt} ${tc.label} message`).toContain('  message:');
          expect(ANSI_RE.test(res.stderr), `${rt} ${tc.label} no ANSI`).toBe(false);
        }
      }

      const bOk = runBun(['--name', 'Ada', '--count', '3', '--stdout-format', 'json']);
      const rOk = runRust(['--name', 'Ada', '--count', '3', '--stdout-format', 'json']);
      expect(bOk.status).toBe(0);
      expect(rOk.status).toBe(0);
      expect(bOk.stderr).toBe('');
      expect(rOk.stderr).toBe('');
      expect(JSON.parse(bOk.stdout)).toEqual(JSON.parse(rOk.stdout));
    },
    TEST_TIMEOUT
  );
});
