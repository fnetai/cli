import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CLI_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function makeProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-page-640-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function runFnet(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

describe('#640 Commit 2: Rust page build via Bun inside .workspace/<ws>/.page/', () => {
  test('Rust flow with cli.app.enabled splits Rust flows and Bun .page/ (Points 3, 4, 5, 6, 7, 8)', () => {
    const proj = makeProject({
      'fnet.yml': `name: rust-page-demo
features:
  runtime:
    type: rust
  app:
    enabled: true
  cli:
    app:
      enabled: true
dependencies:
  - package: serde_json
    repo: crates
    version: "1"
  - package: tiny-dummy-dep
    type: npm
    version: "^1.0.0"
secrets:
  api_token:
    description: Token used only by the Rust program side
`,
      'src/index.yml': `main:
  steps:
    - callHelper:
        call: helper
    - done:
        return: e::"ok"
greet:
  params:
    - name
  steps:
    - done:
        return: e::format!("Hello, {}!", name)
app:
  steps:
    - ask:
        form: npm:@fnet/form-text
        props:
          title: Name
        result: name
    - hi:
        call: api:greet
        args:
          name: e::v::name
        result: msg
    - helperCall:
        call: helper
    - show:
        return: e::v::msg
`,
      'src/helper.rs': `pub fn default() -> serde_json::Value {\n    serde_json::json!({ "side": "rust" })\n}\n`,
      'src/helper.js': `export default async () => ({ side: 'js' });\n`,
      // Also verify src/ext_api.yml is NOT pulled into .page/ (Point 3)
      'src/ext_api.yml': `steps:\n  - done:\n      return: e::format!("ext")\n`,
    });

    try {
      const res = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res.status, res.stdout + '\n' + res.stderr).toBe(0);

      const wsDir = path.join(proj.dir, '.workspace', 'rust');
      const pageWs = path.join(wsDir, '.page');

      // Rust program side has main & greet, NO app
      const rustFlowsMod = fs.readFileSync(path.join(wsDir, 'src', 'flows', 'mod.rs'), 'utf8');
      expect(rustFlowsMod).toContain('main');
      expect(rustFlowsMod).toContain('greet');
      expect(rustFlowsMod).not.toContain('app');

      // Point 6: npm dep stays out of Cargo.toml; crate stays out of .page/package.json
      const cargoToml = fs.readFileSync(path.join(wsDir, 'Cargo.toml'), 'utf8');
      expect(cargoToml).not.toContain('tiny-dummy-dep');
      expect(cargoToml).toContain('serde_json');

      const pagePkg = JSON.parse(fs.readFileSync(path.join(pageWs, 'package.json'), 'utf8'));
      const allPageDeps = { ...(pagePkg.dependencies || {}), ...(pagePkg.devDependencies || {}) };
      expect(allPageDeps['tiny-dummy-dep']).toBe('^1.0.0');
      expect(allPageDeps['serde_json']).toBeUndefined();

      // Point 3: .page has app flow only, NOT greet or ext_api
      const pageFnetYml = fs.readFileSync(path.join(pageWs, 'fnet.yml'), 'utf8');
      // Point 8: secrets: must NOT be written into .page/fnet.yml and no secrets.js created
      expect(pageFnetYml).not.toContain('secrets:');
      expect(pageFnetYml).not.toContain('api_token');
      expect(fs.existsSync(path.join(pageWs, 'src', 'default', 'secrets.js'))).toBe(false);

      // Point 2/4: .page/build.js is page-only (builds dist/app/esm, NOT dist/default/*)
      const pageBuildJs = fs.readFileSync(path.join(pageWs, 'build.js'), 'utf8');
      expect(pageBuildJs).toContain('./dist/app/esm');
      expect(pageBuildJs).not.toContain('./dist/default/esm');

      // Point 6: .page/.cache survives a second Rust build
      const sentinel = path.join(pageWs, '.cache', 'keep-me.txt');
      fs.mkdirSync(path.dirname(sentinel), { recursive: true });
      fs.writeFileSync(sentinel, 'cached', 'utf8');
      const res2 = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res2.status, res2.stdout + '\n' + res2.stderr).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(true);

      // Point 6: removing features.cli.app removes stale .page/
      const noAppYml = fs.readFileSync(path.join(proj.dir, 'fnet.yml'), 'utf8')
        .replace(/  app:\n    enabled: true\n  cli:\n    app:\n      enabled: true\n/, '  app: false\n  cli: true\n');
      fs.writeFileSync(path.join(proj.dir, 'fnet.yml'), noAppYml, 'utf8');
      fs.writeFileSync(
        path.join(proj.dir, 'src', 'index.yml'),
        `main:\n  steps:\n    - done:\n        return: e::"ok"\n`,
        'utf8'
      );
      const res3 = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res3.status, res3.stdout + '\n' + res3.stderr).toBe(0);
      expect(fs.existsSync(pageWs)).toBe(false);
    } finally {
      proj.cleanup();
    }
  }, 60_000);

  test('Point 3: api: target in src/<name>.yml is NOT pulled into .page/ workspace', () => {
    const proj = makeProject({
      'fnet.yml': `name: rust-page-src-api
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
`,
      'src/index.yml': `main:
  steps:
    - done:
        return: e::"ok"
app:
  steps:
    - hi:
        call: api:greet
        result: msg
    - done:
        return: e::v::msg
`,
      'src/greet.yml': `steps:\n  - done:\n      return: e::format!("Hello from src yaml")\n`,
    });

    try {
      const res = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res.status, res.stdout + '\n' + res.stderr).toBe(0);

      const wsDir = path.join(proj.dir, '.workspace', 'rust');
      const rustFlowsMod = fs.readFileSync(path.join(wsDir, 'src', 'flows', 'mod.rs'), 'utf8');
      expect(rustFlowsMod).toContain('greet');

      // .page/src/default/ should NOT contain a flow file for greet
      const pageDefaultFiles = fs.readdirSync(path.join(wsDir, '.page', 'src', 'default'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => fs.readFileSync(path.join(wsDir, '.page', 'src', 'default', f), 'utf8'))
        .join('\n');
      expect(pageDefaultFiles).not.toContain('Hello from src yaml');
      expect(pageDefaultFiles).not.toContain('format!');
    } finally {
      proj.cleanup();
    }
  }, 60_000);

  test('Point 7: custom features.app.folder and hand-written app/index.js (extend) work on Rust', () => {
    const proj = makeProject({
      'fnet.yml': `name: rust-page-extend
features:
  runtime:
    type: rust
  app:
    enabled: true
    folder: custom
  cli:
    app:
      enabled: true
      flows:
        - greet
`,
      'src/index.yml': `main:
  steps:
    - done:
        return: e::"ok"
greet:
  steps:
    - done:
        return: e::format!("hi")
`,
      'app/index.js': `export default () => console.log('hand-written');\n`,
    });

    try {
      const res = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res.status, res.stdout + '\n' + res.stderr).toBe(0);

      const pageBuildJs = fs.readFileSync(path.join(proj.dir, '.workspace', 'rust', '.page', 'build.js'), 'utf8');
      expect(pageBuildJs).toContain('./dist/app/custom');
      expect(pageBuildJs).not.toContain('./dist/default/esm');
    } finally {
      proj.cleanup();
    }
  }, 60_000);

  test('Point 8: refuses page flow reading engine.secret or context.secret on Rust', () => {
    // 1. Project declares no secrets:, page reads engine.secret -> Bun exact words
    const p1 = makeProject({
      'fnet.yml': `name: rust-page-sec1
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
`,
      'src/index.yml': `main:
  steps:
    - done:
        return: e::"ok"
app:
  steps:
    - bad:
        assign:
          k: e::await engine.secret('api_key')
`,
    });
    try {
      const r = runFnet(['build', '--mode', 'file'], p1.dir);
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).toContain('A step reads engine.secret(...), and the project file declares no secrets:');
    } finally {
      p1.cleanup();
    }

    // 2. Project declares secrets:, page reads engine.secret -> refused
    const p2 = makeProject({
      'fnet.yml': `name: rust-page-sec2
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
secrets:
  api_key:
    description: Key for program side
`,
      'src/index.yml': `main:
  steps:
    - done:
        return: e::"ok"
app:
  steps:
    - bad:
        assign:
          k: e::await engine.secret('api_key')
`,
    });
    try {
      const r = runFnet(['build', '--mode', 'file'], p2.dir);
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).toContain("Page flow 'app' reads a secret");
    } finally {
      p2.cleanup();
    }

    // 3. Page reads context.secret -> refused
    const p3 = makeProject({
      'fnet.yml': `name: rust-page-sec3
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
secrets:
  api_key:
    description: Key for program side
`,
      'src/index.yml': `main:
  steps:
    - done:
        return: e::"ok"
app:
  steps:
    - bad:
        assign:
          k: e::await context.secret('api_key')
`,
    });
    try {
      const r = runFnet(['build', '--mode', 'file'], p3.dir);
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).toContain('context.secret');
    } finally {
      p3.cleanup();
    }
  }, 60_000);

  test('Rust flow WITHOUT features.cli.app.enabled still refuses features.app: true', () => {
    const proj = makeProject({
      'fnet.yml': `name: rust-no-cli-app
features:
  runtime:
    type: rust
  app: true
`,
      'src/index.yml': `main:\n  steps:\n    - done:\n        return: e::"ok"\n`,
    });
    try {
      const res = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toContain("Feature 'features.app' is not supported on the Rust runtime yet.");
    } finally {
      proj.cleanup();
    }
  }, 60_000);

  test('Rust flow WITH cli.app.enabled still refuses form: on the program side', () => {
    const proj = makeProject({
      'fnet.yml': `name: rust-prog-form
features:
  runtime:
    type: rust
  cli:
    app:
      enabled: true
`,
      'src/index.yml': `main:\n  steps:\n    - bad:\n        form: npm:@fnet/form-text\napp:\n  steps:\n    - ok:\n        return: e::1\n`,
    });
    try {
      const res = runFnet(['build', '--mode', 'file'], proj.dir);
      expect(res.status).not.toBe(0);
      expect(res.stdout + res.stderr).toContain('/main/bad');
    } finally {
      proj.cleanup();
    }
  }, 60_000);
});
