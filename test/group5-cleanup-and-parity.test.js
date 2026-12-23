import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initDependenciesBun from '../src/builder/api/init-dependencies/bun.js';
import { parseFlowExpression, getProcessor } from '../src/builder/expression/index.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_ENTRY = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const RESOLVE_TPL = path.join(REPO_ROOT, 'src', 'utils', 'resolve-template-path.js');

function mkTemp(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
  return dir;
}

async function runCmd(cmd, args, { cwd, env } = {}) {
  const proc = Bun.spawn([cmd, ...args], {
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

describe('Group 5: cleanup & parity fixes (fnetai/cli#531)', () => {
  test('B15: resolveTemplatePath ignores decoy template/ folder in cwd', async () => {
    const decoyCwd = mkTemp('fnet-b15-cwd-', {
      'template/fnode/project/fnode.yml.njk': 'DECOY',
    });
    try {
      const r = await runCmd(
        process.execPath,
        ['-e', `import resolveTemplatePath from ${JSON.stringify(RESOLVE_TPL)}; console.log(resolveTemplatePath('./template/fnode/project'));`],
        { cwd: decoyCwd }
      );
      expect(r.status, r.stderr).toBe(0);
      const resolved = r.stdout.trim();
      expect(resolved).not.toContain(decoyCwd);
      expect(resolved).toBe(path.join(REPO_ROOT, 'template', 'fnode', 'project'));
    } finally {
      fs.rmSync(decoyCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test('B16: react_version pinning on app.react (none -> no pin, 17 -> ^17, 18 -> ^18, 19 -> ^19) and form default', async () => {
    for (const [explicit, expected] of [
      [null, undefined],
      [17, '^17'],
      [18, '^18'],
      [19, '^19'],
    ]) {
      const deps = [];
      const devDeps = [];
      await initDependenciesBun({
        atom: {
          type: 'workflow.lib',
          doc: {
            dependencies: [],
            features: {
              form_enabled: false,
              app: { enabled: true, react: true },
              dependency_auto_enabled: true,
              cli: { enabled: false },
              react_version: explicit ?? 18,
            },
          },
        },
        explicitReactVersion: explicit,
        packageDependencies: deps,
        packageDevDependencies: devDeps,
        setProgress: () => {},
      });
      const react = deps.find((d) => d.package === 'react');
      const reactDom = deps.find((d) => d.package === 'react-dom');
      expect(react?.version, `app.react explicit=${explicit}`).toBe(expected);
      expect(reactDom?.version, `app.react explicit=${explicit}`).toBe(expected);
    }

    const formDeps = [];
    await initDependenciesBun({
      atom: {
        type: 'workflow',
        doc: {
          dependencies: [],
          features: {
            form_enabled: true,
            dependency_auto_enabled: true,
            cli: { enabled: false },
            react_version: 18,
          },
        },
      },
      explicitReactVersion: null,
      packageDependencies: formDeps,
      packageDevDependencies: [],
      setProgress: () => {},
    });
    expect(formDeps.find((d) => d.package === 'react')?.version).toBe('^18');
  });

  test('B17: project.format refuses unsupported values and accepts esm/cjs', async () => {
    const tmp = mkTemp('fnet-b17-', {
      'src/index.js': 'export default async () => 1;\n',
    });
    try {
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), 'name: b17\nfeatures:\n  s::runtime.type: bun\n  project:\n    format: iife\n', 'utf8');
      const rBad = await runCmd(process.execPath, [FNODE_ENTRY, 'build', '--mode', 'file'], { cwd: tmp });
      expect(rBad.status).toBe(1);
      expect(rBad.stderr).toContain("Invalid features.project.format 'iife'");

      for (const fmt of ['esm', 'cjs']) {
        fs.writeFileSync(path.join(tmp, 'fnode.yml'), `name: b17\nfeatures:\n  s::runtime.type: bun\n  project:\n    format: ${fmt}\n`, 'utf8');
        const rOk = await runCmd(process.execPath, [FNODE_ENTRY, 'build', '--mode', 'file'], { cwd: tmp });
        expect(rOk.status, `format=${fmt}: ${rOk.stderr}`).toBe(0);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('B22: Rust node returning Box<dyn Error + Send + Sync> compiles under -D warnings and preserves FlowError downcast', async () => {
    const tmp = mkTemp('fnet-b22-', {
      'fnode.yml': 'name: b22-send-sync\nfeatures:\n  s::runtime.type: rust\n  s::runtime.profile: debug\n  s::runtime.validate_input: false\n  cli:\n    enabled: false\n',
      'src/index.rs': [
        'use serde_json::{json, Value};',
        'pub fn default(input: Value) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {',
        '    if input.get("fail").and_then(|v| v.as_bool()) == Some(true) {',
        '        return Err(Box::new(crate::FlowError::new("boom").with_code("E_B22")));',
        '    }',
        '    Ok(json!({ "ok": true }))',
        '}',
        '',
      ].join('\n'),
    });
    try {
      const b = await runCmd(process.execPath, [FNODE_ENTRY, 'build'], {
        cwd: tmp,
        env: { RUSTFLAGS: '-D warnings' },
      });
      expect(b.status, b.stderr).toBe(0);

      // Verify downcast inside generated crate via a quick cargo check test or unit assertion
      const wsDir = path.join(tmp, '.workspace', 'rust');
      fs.writeFileSync(
        path.join(wsDir, 'tests_b22.rs'),
        'use b22_send_sync::{call_checked, CallError, FlowError};\n#[test]\nfn check_downcast() {\n  let err = call_checked(serde_json::json!({ "fail": true })).unwrap_err();\n  match err { CallError::Core(e) => { let fe = e.downcast_ref::<FlowError>().expect("FlowError preserved"); assert_eq!(fe.code.as_deref(), Some("E_B22")); }, _ => panic!("expected Core") }\n}\n',
        'utf8'
      );
      const cargoToml = fs.readFileSync(path.join(wsDir, 'Cargo.toml'), 'utf8') + '\n[[test]]\nname = "tests_b22"\npath = "tests_b22.rs"\n';
      fs.writeFileSync(path.join(wsDir, 'Cargo.toml'), cargoToml, 'utf8');
      const t = await runCmd('cargo', ['test', '--test', 'tests_b22'], { cwd: wsDir, env: { RUSTFLAGS: '-D warnings' } });
      expect(t.status, t.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  test('B23: host-bundle.js.njk checks raw, JSON-escaped, and POSIX-slashed path forms', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'template', 'fnode', 'bun', 'build', 'host-bundle.js.njk'), 'utf8');
    expect(src).toContain('JSON.stringify(folder).slice(1, -1)');
    expect(src).toContain("folder.replace(/\\\\/g, '/')");
  });

  test('B25: dead peggy grammar files are gone and expression parser works without peggy', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'src', 'builder', 'expression', 'grammar.pegjs'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'src', 'builder', 'expression', 'grammar.js'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'src', 'builder', 'expression', 'build-grammar.js'))).toBe(false);
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.devDependencies?.peggy).toBeUndefined();
    expect(pkg.dependencies?.peggy).toBeUndefined();

    expect(getProcessor('v::userId', true)).toEqual({ processor: 'v', statement: 'userId' });
    const parsed = parseFlowExpression({
      expression: 'e::v::a + v::b',
      transform: { v: (s) => `c.v.${s}` },
    });
    expect(parsed.processor).toBe('e');
    expect(parsed.transformed).toBe('c.v.a + c.v.b');
  });
});
