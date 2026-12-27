import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  DeploySecretMissingError,
  parseDeployTokenRef,
  placesOfSecretsFile,
  readSecretsYamlFile,
  redactSecretText,
  resolveAllTargetSecrets,
  resolveDeploySecret,
  validateTargetTokenConfig,
} from '../src/builder/common/deploy-secret.js';
import { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';
import deployToNpm from '../src/builder/deploy/npm/index.js';
import deployToCrates, { resolveCratesCredentials } from '../src/builder/deploy/crates/index.js';
import deployToAtom from '../src/builder/deploy/atom/index.js';
import which from '../src/builder/common/which.js';
import { createLineRedactor } from '../src/utils/run-process.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const HAS_BUN = Boolean(which('bun'));

const TMP_DIRS = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function runAsync(cmd, args, { cwd, env, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function makeFakeBin(root, toolName, scriptBody) {
  const binDir = path.join(root, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `${toolName}.mjs`);
  fs.writeFileSync(scriptPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${toolName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  } else {
    const shPath = path.join(binDir, toolName);
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
    fs.chmodSync(shPath, 0o755);
  }
  return binDir;
}

describe('deploy secret token support (fnetai/cli#298)', () => {
  test('parseDeployTokenRef accepts valid secret:<name> and refuses bad or literal values without echoing them', () => {
    expect(parseDeployTokenRef('secret:npm_token', 'pub', 'npm')).toBe('npm_token');
    expect(parseDeployTokenRef('secret:a', 'pub', 'npm')).toBe('a');
    expect(parseDeployTokenRef('secret:a_123', 'pub', 'crates')).toBe('a_123');

    const literalSecret = 'npm_FAKE_LITERAL_SECRET_987654';
    expect(() => parseDeployTokenRef(literalSecret, 'pub', 'npm')).toThrow(/secret:<name>.*never a literal/i);
    try {
      parseDeployTokenRef(literalSecret, 'pub', 'npm');
    } catch (err) {
      expect(err.message).not.toContain(literalSecret);
    }

    for (const bad of [
      null,
      42,
      '',
      'secret:',
      'secret:NPM_TOKEN',
      'secret:npm-token',
      'secret:1abc',
      `secret:${'a'.repeat(65)}`,
    ]) {
      expect(() => parseDeployTokenRef(bad, 'pub', 'npm')).toThrow();
    }
    try {
      parseDeployTokenRef('secret:BAD_SECRET_VALUE_ZZZ', 'pub', 'npm');
    } catch (err) {
      expect(err.message).not.toContain('BAD_SECRET_VALUE_ZZZ');
    }
  });

  test('resolveDeploySecret follows host -> env -> .fnet/secrets.fnet walk -> HOME, skips sticky dirs, and never leaks YAML lines', async () => {
    const root = makeTempDir('fnet-298-lookup-', {
      'home/.fnet/secrets.fnet': 'npm_token: "from-home"\nhome_only: "from-home-only"\n',
      'parent/.fnet/secrets.fnet': 'npm_token: "from-parent"\nparent_only: "from-parent-only"\n',
      'parent/proj/.fnet/secrets.fnet': 'npm_token: "from-proj"\nnum_tok: 123456\nbool_tok: true\nlist_tok:\n  - a\nmap_tok:\n  a: b\n',
    });
    const projDir = path.join(root, 'parent', 'proj');
    const homeDir = path.join(root, 'home');
    const cleanEnv = { HOME: homeDir };

    // 1. Host wins over env & file
    const hostHit = await resolveDeploySecret({
      name: 'npm_token',
      projectDir: projDir,
      env: { ...cleanEnv, NPM_TOKEN: 'from-env' },
      hostSecret: (n) => (n === 'npm_token' ? 'from-host' : undefined),
    });
    expect(hostHit).toEqual({ name: 'npm_token', value: 'from-host', source: 'host' });

    // 2. Host returning empty/undefined does NOT fall through to env or file
    await expect(
      resolveDeploySecret({
        name: 'npm_token',
        projectDir: projDir,
        env: { ...cleanEnv, NPM_TOKEN: 'from-env' },
        hostSecret: () => '',
      })
    ).rejects.toBeInstanceOf(DeploySecretMissingError);

    // 3. Env wins over file
    const envHit = await resolveDeploySecret({
      name: 'npm_token',
      projectDir: projDir,
      env: { ...cleanEnv, NPM_TOKEN: 'from-env' },
    });
    expect(envHit).toEqual({ name: 'npm_token', value: 'from-env', source: 'env', variable: 'NPM_TOKEN' });

    // 4. Empty env falls through to .fnet/secrets.fnet walk
    const projHit = await resolveDeploySecret({
      name: 'npm_token',
      projectDir: projDir,
      env: { ...cleanEnv, NPM_TOKEN: '' },
    });
    expect(projHit.source).toBe('file');
    expect(projHit.value).toBe('from-proj');

    expect((await resolveDeploySecret({ name: 'parent_only', projectDir: projDir, env: cleanEnv })).value).toBe('from-parent-only');
    expect((await resolveDeploySecret({ name: 'home_only', projectDir: projDir, env: cleanEnv })).value).toBe('from-home-only');

    // 5. Non-string scalars refused with quoting hint
    for (const badName of ['num_tok', 'bool_tok', 'list_tok', 'map_tok']) {
      await expect(
        resolveDeploySecret({ name: badName, projectDir: projDir, env: cleanEnv })
      ).rejects.toThrow(new RegExp(`Quote it: ${badName}:`));
    }

    // 6. Malformed YAML reports file + line, NEVER line content
    const badYamlSecret = 'SUPER_BAD_YAML_LINE_CONTENT_777';
    const badDir = makeTempDir('fnet-298-badyaml-', {
      '.fnet/secrets.fnet': `ok: "fine"\nbroken: "unclosed ${badYamlSecret}\n`,
      '.fnet/list.fnet': '- just-a-list\n',
    });
    let caught = null;
    try {
      readSecretsYamlFile(path.join(badDir, '.fnet', 'secrets.fnet'));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    expect(caught.message).toContain('secrets.fnet');
    expect(caught.message).toMatch(/line [23]/);
    expect(caught.message).not.toContain(badYamlSecret);
    expect(() => readSecretsYamlFile(path.join(badDir, '.fnet', 'list.fnet'))).toThrow(/not a map/i);

    // 7. Sticky-bit shared directory skipped on non-Windows
    if (process.platform !== 'win32') {
      const stickyDir = makeTempDir('fnet-298-sticky-', {
        '.fnet/secrets.fnet': 'sticky_tok: "should-not-read"\n',
      });
      fs.chmodSync(stickyDir, 0o1777);
      const { places, skipped } = placesOfSecretsFile(stickyDir, { env: { HOME: path.join(stickyDir, 'empty-home') }, platform: 'linux' });
      expect(places).not.toContain(path.join(stickyDir, '.fnet', 'secrets.fnet'));
      expect(skipped).toContain(path.join(stickyDir, '.fnet', 'secrets.fnet'));
      let missErr = null;
      try {
        await resolveDeploySecret({
          name: 'sticky_tok',
          projectDir: stickyDir,
          env: { HOME: path.join(stickyDir, 'empty-home') },
          platform: 'linux',
        });
      } catch (err) {
        missErr = err;
      }
      expect(missErr).toBeInstanceOf(DeploySecretMissingError);
      expect(missErr.message).toContain('STICKY_TOK');
      expect(missErr.message).toContain('not read');
      expect(missErr.message).toContain(path.join(stickyDir, '.fnet', 'secrets.fnet'));
    }

    // 8. redactSecretText handles raw + JSON-escaped and ignores short values (< 4)
    expect(redactSecretText('err abc', 'k', 'abc')).toBe('err abc');
    expect(redactSecretText('err tok"1\\2 and tok\\"1\\\\2', 'npm_token', 'tok"1\\2'))
      .toBe('err [secret npm_token] and [secret npm_token]');
  });

  test('parity with generated src/default/secrets.js from a real secrets: project', async () => {
    const genDir = makeTempDir('fnet-298-parity-proj-', {
      'fnode.yml': [
        'name: parity-secrets',
        'features:',
        '  app: false',
        'secrets:',
        '  demo_tok:',
        '    description: Demo token for parity check',
        '',
      ].join('\n'),
      'src/index.js': 'export default async (input, { secret }) => ({ ok: Boolean(await secret("demo_tok")) });\n',
    });

    const buildRes = await runAsync(process.execPath, [FNODE_CLI, 'build', '--mode', 'file'], {
      cwd: genDir,
      timeoutMs: 30_000,
    });
    expect(buildRes.code, buildRes.stderr + buildRes.stdout).toBe(0);

    const secretsModulePath = path.join(genDir, '.workspace', 'bun', 'src', 'default', 'secrets.js');
    expect(fs.existsSync(secretsModulePath)).toBe(true);
    const { Secrets } = await import(pathToFileURL(secretsModulePath).href);

    const work = makeTempDir('fnet-298-parity-work-', {
      'home/.fnet/secrets.fnet': 'demo_tok: "home-val"\n',
      'parent/.fnet/secrets.fnet': 'demo_tok: "parent-val"\n',
      'parent/child/README.md': 'ok\n',
      'badnum/.fnet/secrets.fnet': 'demo_tok: 424242\n',
    });

    const origCwd = process.cwd();
    const origHome = process.env.HOME;
    const origDemo = process.env.DEMO_TOK;

    const compare = async ({ cwd, home, envVal, hostSecret }) => {
      process.chdir(cwd);
      process.env.HOME = home;
      if (envVal === undefined) delete process.env.DEMO_TOK;
      else process.env.DEMO_TOK = envVal;

      let genResult;
      let genErr;
      try {
        genResult = await new Secrets(hostSecret).read('demo_tok');
      } catch (e) {
        genErr = e.message;
      }

      let depResult;
      let depErr;
      try {
        depResult = (await resolveDeploySecret({
          name: 'demo_tok',
          projectDir: cwd,
          hostSecret,
          env: process.env,
        })).value;
      } catch (e) {
        depErr = e.message;
      }

      if (genErr !== undefined || depErr !== undefined) {
        expect(Boolean(genErr)).toBe(true);
        expect(Boolean(depErr)).toBe(true);
        return { error: [genErr, depErr] };
      }
      expect(depResult).toBe(genResult);
      return { value: genResult };
    };

    try {
      const home = path.join(work, 'home');
      const child = path.join(work, 'parent', 'child');

      expect((await compare({ cwd: child, home, envVal: 'env-val', hostSecret: () => 'host-val' })).value).toBe('host-val');
      const hostMiss = await compare({ cwd: child, home, envVal: 'env-val', hostSecret: () => undefined });
      expect(hostMiss.error[0]).toContain('context.secret');
      expect(hostMiss.error[1]).toContain('context.secret');

      expect((await compare({ cwd: child, home, envVal: 'env-val' })).value).toBe('env-val');
      expect((await compare({ cwd: child, home, envVal: '' })).value).toBe('parent-val');
      expect((await compare({ cwd: path.join(work, 'home'), home, envVal: undefined })).value).toBe('home-val');

      const badNum = await compare({ cwd: path.join(work, 'badnum'), home, envVal: undefined });
      expect(badNum.error[0]).toContain('Quote it: demo_tok:');
      expect(badNum.error[1]).toContain('Quote it: demo_tok:');

      const emptyDir = makeTempDir('fnet-298-parity-empty-');
      const missing = await compare({ cwd: emptyDir, home: path.join(emptyDir, 'no-home'), envVal: undefined });
      expect(missing.error[0]).toContain('DEMO_TOK');
      expect(missing.error[1]).toContain('DEMO_TOK');
    } finally {
      process.chdir(origCwd);
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origDemo === undefined) delete process.env.DEMO_TOK;
      else process.env.DEMO_TOK = origDemo;
    }
  }, 60_000);

  test('assertTargetsCanRun validates token: support, mutual exclusions, and atom params.url', () => {
    expect(() => assertTargetsCanRun({ d: { enabled: true, type: 'docker', token: 'secret:tok' } }))
      .toThrow(/does not support token:/i);
    expect(() => assertTargetsCanRun({ n: { enabled: true, type: 'npm', token: 'secret:tok', config: 'custom' } }))
      .toThrow(/both token: and config:/i);
    expect(() => assertTargetsCanRun({ c: { enabled: true, type: 'crates', token: 'secret:tok', params: { credentials: 'cargo' } } }, { runtime: 'rust' }))
      .toThrow(/both token: and params\.credentials: cargo/i);
    expect(() => assertTargetsCanRun({ a: { enabled: true, type: 'atom', token: 'secret:tok', params: { name: '@s/n' } } }))
      .toThrow(/needs params\.url/i);
    expect(() => assertTargetsCanRun({ a: { enabled: true, type: 'atom', token: 'secret:tok', params: { name: '@s/n', url: '   ' } } }))
      .toThrow(/needs params\.url/i);
    expect(() => assertTargetsCanRun({ n: { enabled: true, type: 'npm', token: 'raw-secret-value' } }))
      .toThrow(/never a literal/i);

    // Disabled target is ignored
    expect(() => assertTargetsCanRun({ n: { enabled: false, type: 'npm', token: 'bad', config: 'x' } })).not.toThrow();

    // Valid configurations pass
    expect(() => assertTargetsCanRun({
      n: { enabled: true, type: 'npm', token: 'secret:npm_token' },
      a: { enabled: true, type: 'atom', token: 'secret:atom_token', params: { name: '@s/n', url: 'http://127.0.0.1:4280' } },
    })).not.toThrow();
    expect(() => assertTargetsCanRun({
      c: { enabled: true, type: 'crates', token: 'secret:crates_token' },
    }, { runtime: 'rust' })).not.toThrow();
    expect(validateTargetTokenConfig('n', { type: 'npm', enabled: true })).toBeNull();
  });

  test('pre-resolution resolves all enabled target tokens before target 1 runs (and stops target 1 on missing secret)', async () => {
    const dir = makeTempDir('fnet-298-preresolve-', {
      'fnode.yml': 'name: two-targets\nfeatures:\n  app: false\n',
      'src/index.js': 'export default async () => ({ ok: true });\n',
      'fnet/targets.yaml': [
        'first:',
        '  type: npm',
        '  enabled: true',
        '  version: "0.1.0"',
        '  params:',
        '    name: "@demo/first"',
        'second:',
        '  type: npm',
        '  enabled: true',
        '  token: secret:missing_second_tok',
        '  version: "0.1.0"',
        '  params:',
        '    name: "@demo/second"',
        '',
      ].join('\n'),
      '.fnet/npm.fnet': 'env:\n  NPM_TOKEN: config-first-token\n',
    });

    const logPath = path.join(dir, 'bun-calls.json');
    const fakeBin = makeFakeBin(
      dir,
      'bun',
      [
        `import fs from 'node:fs';`,
        `const args = process.argv.slice(2);`,
        `if (args[0] === 'publish') {`,
        `  const log = fs.existsSync(${JSON.stringify(logPath)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(logPath)}, 'utf8')) : [];`,
        `  log.push(args);`,
        `  fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(log), 'utf8');`,
        `}`,
        `process.exit(0);`,
        '',
      ].join('\n')
    );

    const sep = process.platform === 'win32' ? ';' : ':';
    const res = await runAsync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      env: {
        PATH: `${fakeBin}${sep}${process.env.PATH || ''}`,
        HOME: path.join(dir, 'no-home'),
      },
      timeoutMs: 60_000,
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr + res.stdout).toContain('MISSING_SECOND_TOK');
    expect(fs.existsSync(logPath)).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'fnet', 'targets.yaml'), 'utf8')).toContain('version: "0.1.0"');

    // Direct resolveAllTargetSecrets: config first + file-backed token second resolves cleanly without leakage
    const projWithSecrets = makeTempDir('fnet-298-two-ok-', {
      '.fnet/secrets.fnet': 'npm_second: "file-second-secret"\n',
    });
    const map = await resolveAllTargetSecrets(
      {
        first: { type: 'npm', enabled: true, config: 'npm' },
        second: { type: 'npm', enabled: true, token: 'secret:npm_second' },
      },
      { projectDir: projWithSecrets, env: { HOME: path.join(projWithSecrets, 'empty-home'), NPM_TOKEN: 'wrong-ambient' } }
    );
    expect(map.get('first')).toBeUndefined();
    expect(map.get('second')).toEqual({
      name: 'npm_second',
      value: 'file-second-secret',
      source: 'file',
      file: path.join(projWithSecrets, '.fnet', 'secrets.fnet'),
    });

    // dryRun warning for npm/crates, error for atom
    const warnings = [];
    const dryMap = await resolveAllTargetSecrets(
      {
        n: { type: 'npm', enabled: true, dryRun: true, token: 'secret:no_npm' },
        c: { type: 'crates', enabled: true, dryRun: true, token: 'secret:no_crates' },
      },
      {
        projectDir: projWithSecrets,
        env: { HOME: path.join(projWithSecrets, 'empty-home') },
        warn: (m) => warnings.push(m),
      }
    );
    expect(dryMap.size).toBe(2);
    expect(dryMap.get('n')).toEqual({ name: 'no_npm', missing: true });
    expect(dryMap.get('c')).toEqual({ name: 'no_crates', missing: true });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('NO_NPM');
    expect(warnings[1]).toContain('NO_CRATES');

    await expect(
      resolveAllTargetSecrets(
        {
          a: {
            type: 'atom',
            enabled: true,
            dryRun: true,
            token: 'secret:no_atom',
            params: { name: '@s/n', url: 'http://127.0.0.1:4280' },
          },
        },
        { projectDir: projWithSecrets, env: { HOME: path.join(projWithSecrets, 'empty-home') } }
      )
    ).rejects.toBeInstanceOf(DeploySecretMissingError);
  }, 60_000);

  test.skipIf(!HAS_BUN)('real bun publish expands .npmrc placeholder and keeps token isolated from foreign publishConfig.registry', async () => {
    const bunBin = which('bun');

    const h1Requests = [];
    const h2Requests = [];
    const h1 = await startHttpServer((req, res) => {
      h1Requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const h2 = await startHttpServer((req, res) => {
      h2Requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    try {
      const token = 'fake_npm_tok_isolated_12345';
      const pkgDir1 = makeTempDir('fnet-298-bunpub-h1-', {
        'index.js': 'export default 1;\n',
        'package.json': JSON.stringify({
          name: '@demo/probe-h1',
          version: '0.0.1',
        }),
        '.npmrc': `registry=${h1.url}/\n//127.0.0.1:${h1.port}/:_authToken=\${FNET_DEPLOY_NPM_TOKEN}\n`,
      });
      const r1 = await runAsync(bunBin, ['publish'], {
        cwd: pkgDir1,
        env: { FNET_DEPLOY_NPM_TOKEN: token },
        timeoutMs: 20_000,
      });
      expect(r1.code, r1.stderr + r1.stdout).toBe(0);
      expect(h1Requests.some((r) => r.auth === `Bearer ${token}`)).toBe(true);

      const pkgDir2 = makeTempDir('fnet-298-bunpub-h2-', {
        'index.js': 'export default 1;\n',
        'package.json': JSON.stringify({
          name: '@demo/probe-h2',
          version: '0.0.1',
          publishConfig: { registry: `${h2.url}/` },
        }),
        '.npmrc': `registry=${h1.url}/\n//127.0.0.1:${h1.port}/:_authToken=\${FNET_DEPLOY_NPM_TOKEN}\n`,
      });
      const r2 = await runAsync(bunBin, ['publish'], {
        cwd: pkgDir2,
        env: { FNET_DEPLOY_NPM_TOKEN: token },
        timeoutMs: 20_000,
      });
      expect(r2.code).not.toBe(0);
      expect(h2Requests).toHaveLength(0);
    } finally {
      await h1.close();
      await h2.close();
    }
  }, 60_000);

  test('deployToNpm dryRun with token: creates no .npmrc and no .fnet/npm.fnet, warns when missing', async () => {
    const dir = makeTempDir('fnet-298-npm-dry-', {
      'package.json': JSON.stringify({ name: 'demo', version: '0.1.0' }),
    });
    const origWarn = console.warn;
    const warned = [];
    console.warn = (...args) => warned.push(args.join(' '));
    try {
      await deployToNpm({
        atom: { doc: { features: { runtime: { type: 'bun' } } } },
        setProgress: async () => {},
        context: { projectDir: dir, project: { projectDir: dir }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: {
          name: 'pub',
          type: 'npm',
          enabled: true,
          dryRun: true,
          token: 'secret:missing_npm_dry',
          version: '0.1.0',
          params: { name: '@demo/dry' },
        },
        yamlTarget: { set: () => {} },
      });
    } finally {
      console.warn = origWarn;
    }
    expect(fs.existsSync(path.join(dir, '.npmrc'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.fnet', 'npm.fnet'))).toBe(false);
    expect(warned.some((w) => w.includes('MISSING_NPM_DRY'))).toBe(true);
  });

  test('crates resolveCratesCredentials supports token: secret:<name>, custom registry env var, and redacts token on failure', async () => {
    const proj = makeTempDir('fnet-298-crates-', {
      '.fnet/secrets.fnet': 'crates_tok: "fake_crates_secret_99999"\n',
      'fnode.yml': 'name: demo-crate\nversion: 0.1.0\ndescription: demo crate\nlicense: MIT\nfeatures:\n  runtime:\n    type: rust\n  cli: false\n',
      'src/index.rs': 'pub fn hello() {}\n',
      '.workspace/rust/src/lib.rs': '#[path = "../../../src/index.rs"]\npub mod core;\n',
      '.workspace/rust/Cargo.toml': '[package]\nname = "demo_crate"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n',
    });

    const creds = await resolveCratesCredentials({
      target: { name: 'crates', type: 'crates', token: 'secret:crates_tok', params: { registry: 'my-reg' } },
      projectDir: path.join(proj, '.workspace', 'rust'),
      secretProjectDir: proj,
      env: { HOME: path.join(proj, 'no-home') },
    });
    expect(creds).toEqual({
      source: 'secret',
      tokenEnvVar: 'CARGO_REGISTRIES_MY_REG_TOKEN',
      token: 'fake_crates_secret_99999',
      secretName: 'crates_tok',
      registry: 'my-reg',
    });

    // Live publish error redacts token from stderr detail
    const fakeCargoDir = makeFakeBin(
      proj,
      'cargo',
      [
        `const args = process.argv.slice(2);`,
        `if (args[0] === 'package' && args[1] === '--list') {`,
        `  console.log('Cargo.toml\\nsrc/lib.rs');`,
        `  process.exit(0);`,
        `}`,
        `if (args[0] === 'publish') {`,
        `  console.error('upload failed with token ' + process.env.CARGO_REGISTRY_TOKEN);`,
        `  process.exit(1);`,
        `}`,
        `process.exit(0);`,
        '',
      ].join('\n')
    );

    const origPath = process.env.PATH;
    const origHome = process.env.HOME;
    const sep = process.platform === 'win32' ? ';' : ':';
    process.env.PATH = `${fakeCargoDir}${sep}${origPath || ''}`;
    process.env.HOME = path.join(proj, 'no-home');
    try {
      let caught = null;
      try {
        await deployToCrates({
          atom: {
            coreFilePath: path.join(proj, 'src', 'index.rs'),
            doc: {
              name: 'demo-crate',
              version: '0.1.0',
              description: 'demo crate',
              license: 'MIT',
              features: { runtime: { type: 'rust' }, cli: { enabled: false } },
            },
          },
          target: {
            name: 'crates',
            type: 'crates',
            enabled: true,
            token: 'secret:crates_tok',
            params: { name: 'demo-crate' },
          },
          projectDir: path.join(proj, '.workspace', 'rust'),
          context: { project: { projectDir: proj }, tags: [] },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      expect(caught.message).toContain('[secret crates_tok]');
      expect(caught.message).not.toContain('fake_crates_secret_99999');
    } finally {
      process.env.PATH = origPath;
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
  });

  test('deployToAtom with token: uses params.url, ignores ambient ATOM_URL/ATOM_TOKEN and .fnet/atom.fnet, redacts error, and fails on missing dryRun secret', async () => {
    const seen = [];
    let failWithEcho = false;
    const token = 'fake_atom_secret_token_55555';

    const fakeAtom = await startHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString(); });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
        if (failWithEcho) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'auth.bad', field: `rejected token ${token}` }));
          return;
        }
        if (req.url.includes('/can')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ publish: true }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const dir = makeTempDir('fnet-298-atom-', {
      'package.json': JSON.stringify({ name: 'atom-demo', version: '0.1.0', files: ['index.js'] }),
      'index.js': 'export default 1;\n',
      '.fnet/atom.fnet': 'env:\n  ATOM_URL: http://127.0.0.1:1\n  ATOM_TOKEN: wrong_file_token\n',
      '.fnet/secrets.fnet': `atom_tok: "${token}"\n`,
    });

    const origUrl = process.env.ATOM_URL;
    const origTok = process.env.ATOM_TOKEN;
    const origHome = process.env.HOME;
    process.env.ATOM_URL = 'http://127.0.0.1:1';
    process.env.ATOM_TOKEN = 'wrong_ambient_token';
    process.env.HOME = path.join(dir, 'no-home');

    try {
      await deployToAtom({
        atom: { type: 'node', doc: { name: 'atom-demo', features: { runtime: { type: 'bun' } } } },
        setProgress: async () => {},
        context: { projectDir: dir, project: { projectDir: dir }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: {
          name: 'atom',
          type: 'atom',
          enabled: true,
          dryRun: true,
          token: 'secret:atom_tok',
          version: '0.1.0',
          params: { name: '@acme/atom-demo', url: fakeAtom.url },
        },
        yamlTarget: { set: () => {} },
      });

      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((r) => r.auth === `Bearer ${token}`)).toBe(true);

      failWithEcho = true;
      let err = null;
      try {
        await deployToAtom({
          atom: { type: 'node', doc: { name: 'atom-demo', features: { runtime: { type: 'bun' } } } },
          setProgress: async () => {},
          context: { projectDir: dir, project: { projectDir: dir }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: {
            name: 'atom',
            type: 'atom',
            enabled: true,
            dryRun: true,
            token: 'secret:atom_tok',
            version: '0.1.0',
            params: { name: '@acme/atom-demo', url: fakeAtom.url },
          },
          yamlTarget: { set: () => {} },
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeTruthy();
      expect(err.message).toContain('[secret atom_tok]');
      expect(err.message).not.toContain(token);

      // Missing secret on atom dryRun is an ERROR, not a warning
      await expect(
        deployToAtom({
          atom: { type: 'node', doc: { name: 'atom-demo', features: { runtime: { type: 'bun' } } } },
          setProgress: async () => {},
          context: { projectDir: dir, project: { projectDir: dir }, tags: [] },
          deploymentProject: { isDirty: false },
          deploymentProjectTarget: {
            name: 'atom',
            type: 'atom',
            enabled: true,
            dryRun: true,
            token: 'secret:missing_atom_tok',
            version: '0.1.0',
            params: { name: '@acme/atom-demo', url: fakeAtom.url },
          },
          yamlTarget: { set: () => {} },
        })
      ).rejects.toBeInstanceOf(DeploySecretMissingError);
    } finally {
      await fakeAtom.close();
      if (origUrl === undefined) delete process.env.ATOM_URL;
      else process.env.ATOM_URL = origUrl;
      if (origTok === undefined) delete process.env.ATOM_TOKEN;
      else process.env.ATOM_TOKEN = origTok;
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
  }, 60_000);

  test('old config: npm target transfers NPM_TOKEN, NPM_CONFIG_REGISTRY, and extra vars to bun publish', async () => {
    const root = makeTempDir('fnet-298-npm-config-env-', {
      'proj/package.json': JSON.stringify({ name: 'cfg-env-demo', version: '0.1.0' }),
      'proj/.fnet/npm.fnet': [
        'env:',
        '  NPM_TOKEN: cfg_tok_2170',
        '  NPM_CONFIG_REGISTRY: http://reg.example',
        '  MY_EXTRA: extra1',
        '',
      ].join('\n'),
    });
    const outFile = path.join(root, 'seen-env.json');
    const fakeBin = makeFakeBin(
      root,
      'bun',
      [
        `import fs from 'node:fs';`,
        `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({`,
        `  FNET_DEPLOY_NPM_TOKEN: process.env.FNET_DEPLOY_NPM_TOKEN ?? null,`,
        `  NPM_TOKEN: process.env.NPM_TOKEN ?? null,`,
        `  NPM_CONFIG_REGISTRY: process.env.NPM_CONFIG_REGISTRY ?? null,`,
        `  MY_EXTRA: process.env.MY_EXTRA ?? null,`,
        `}));`,
        `process.exit(0);`,
        '',
      ].join('\n')
    );

    const origPath = process.env.PATH;
    const origTok = process.env.NPM_TOKEN;
    const origReg = process.env.NPM_CONFIG_REGISTRY;
    const origExtra = process.env.MY_EXTRA;
    const sep = process.platform === 'win32' ? ';' : ':';
    const proj = path.join(root, 'proj');
    delete process.env.NPM_TOKEN;
    delete process.env.NPM_CONFIG_REGISTRY;
    delete process.env.MY_EXTRA;
    process.env.PATH = `${fakeBin}${sep}${origPath || ''}`;
    try {
      await deployToNpm({
        atom: { doc: { features: { runtime: { type: 'bun' } } } },
        setProgress: async () => {},
        context: { projectDir: proj, project: { projectDir: proj }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: {
          name: 'pub',
          type: 'npm',
          enabled: true,
          version: '0.1.0',
          params: { name: '@demo/cfg-env' },
        },
        yamlTarget: { set: () => {} },
      });
      const seen = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      expect(seen).toEqual({
        FNET_DEPLOY_NPM_TOKEN: 'cfg_tok_2170',
        NPM_TOKEN: 'cfg_tok_2170',
        NPM_CONFIG_REGISTRY: 'http://reg.example',
        MY_EXTRA: 'extra1',
      });
      expect(fs.readFileSync(path.join(proj, '.npmrc'), 'utf8'))
        .toBe('//registry.npmjs.org/:_authToken=${FNET_DEPLOY_NPM_TOKEN}\n');
    } finally {
      process.env.PATH = origPath;
      if (origTok === undefined) delete process.env.NPM_TOKEN;
      else process.env.NPM_TOKEN = origTok;
      if (origReg === undefined) delete process.env.NPM_CONFIG_REGISTRY;
      else process.env.NPM_CONFIG_REGISTRY = origReg;
      if (origExtra === undefined) delete process.env.MY_EXTRA;
      else process.env.MY_EXTRA = origExtra;
    }
  });

  test('live line-by-line redaction handles tokens split across chunks in createLineRedactor and cargo publish stderr', async () => {
    // 1. Unit test createLineRedactor with split token and trailing partial line without newline
    const emitted = [];
    const secret = 'split_secret_tok_987654';
    const lr = createLineRedactor(
      (chunk) => emitted.push(chunk),
      (text) => redactSecretText(text, 'crates_tok', secret)
    );
    lr.push('Compiling demo\nfirst half split_sec');
    expect(emitted).toEqual(['Compiling demo\n']);
    lr.push('ret_tok_987654 end\ntrail split_');
    expect(emitted).toEqual(['Compiling demo\n', 'first half [secret crates_tok] end\n']);
    lr.push('secret_tok_987654');
    expect(emitted).toEqual(['Compiling demo\n', 'first half [secret crates_tok] end\n']);
    lr.flush();
    expect(emitted).toEqual([
      'Compiling demo\n',
      'first half [secret crates_tok] end\n',
      'trail [secret crates_tok]',
    ]);

    // 2. End-to-end via deployToCrates with fake cargo splitting the token over two stderr writes
    const proj = makeTempDir('fnet-298-crates-split-', {
      '.fnet/secrets.fnet': `crates_tok: "${secret}"\n`,
      'src/index.rs': 'pub fn hello() {}\n',
      '.workspace/rust/src/lib.rs': '#[path = "../../../src/index.rs"]\npub mod core;\n',
      '.workspace/rust/Cargo.toml': '[package]\nname = "split_crate"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n',
    });
    const fakeCargoDir = makeFakeBin(
      proj,
      'cargo',
      [
        `const args = process.argv.slice(2);`,
        `if (args[0] === 'package' && args[1] === '--list') {`,
        `  console.log('Cargo.toml\\nsrc/lib.rs');`,
        `  process.exit(0);`,
        `}`,
        `if (args[0] === 'publish') {`,
        `  const tok = process.env.CARGO_REGISTRY_TOKEN || '';`,
        `  const half = Math.floor(tok.length / 2);`,
        `  process.stderr.write('Compiling demo\\nUploading failed with ' + tok.slice(0, half), () => {`,
        `    process.stderr.write(tok.slice(half), () => process.exit(1));`,
        `  });`,
        `}`,
        '',
      ].join('\n')
    );

    const origPath = process.env.PATH;
    const origHome = process.env.HOME;
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    const capturedStderr = [];
    const sep = process.platform === 'win32' ? ';' : ':';
    process.env.PATH = `${fakeCargoDir}${sep}${origPath || ''}`;
    process.env.HOME = path.join(proj, 'no-home');
    process.stderr.write = (chunk, ...rest) => {
      capturedStderr.push(String(chunk));
      const cb = rest.find((a) => typeof a === 'function');
      if (cb) cb();
      return true;
    };
    try {
      let caught = null;
      try {
        await deployToCrates({
          atom: {
            coreFilePath: path.join(proj, 'src', 'index.rs'),
            doc: {
              name: 'split-crate',
              version: '0.1.0',
              description: 'split redaction test',
              license: 'MIT',
              features: { runtime: { type: 'rust' }, cli: { enabled: false } },
            },
          },
          target: {
            name: 'crates',
            type: 'crates',
            enabled: true,
            token: 'secret:crates_tok',
            params: { name: 'split-crate' },
          },
          projectDir: path.join(proj, '.workspace', 'rust'),
          context: { project: { projectDir: proj }, tags: [] },
        });
      } catch (err) {
        caught = err;
      }
      const streamed = capturedStderr.join('');
      expect(streamed).toContain('Compiling demo');
      expect(streamed).toContain('[secret crates_tok]');
      expect(streamed).not.toContain(secret);
      expect(caught).toBeTruthy();
      expect(caught.message).toContain('[secret crates_tok]');
      expect(caught.message).not.toContain(secret);
    } finally {
      process.stderr.write = origStderrWrite;
      process.env.PATH = origPath;
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
  });

  test('dryRun missing-secret warning is emitted exactly once through fnode deploy and not repeated when marked missing', async () => {
    const dir = makeTempDir('fnet-298-dry-once-', {
      'fnode.yml': 'name: dry-once\nfeatures:\n  app: false\n',
      'src/index.js': 'export default async () => ({ ok: true });\n',
      'fnet/targets.yaml': [
        'pub:',
        '  type: npm',
        '  enabled: true',
        '  dryRun: true',
        '  token: secret:missing_dry_once',
        '  version: "0.1.0"',
        '  params:',
        '    name: "@demo/dry-once"',
        '',
      ].join('\n'),
    });

    const res = await runAsync(process.execPath, [FNODE_CLI, 'deploy'], {
      cwd: dir,
      env: { HOME: path.join(dir, 'no-home') },
      timeoutMs: 60_000,
    });
    expect(res.code, res.stderr + res.stdout).toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    const matches = combined.match(/MISSING_DRY_ONCE/g) || [];
    expect(matches).toHaveLength(1);

    // Direct call with { name, missing: true } marker does not warn a second time
    const origWarn = console.warn;
    const warned = [];
    console.warn = (...args) => warned.push(args.join(' '));
    try {
      await deployToNpm({
        atom: { doc: { features: { runtime: { type: 'bun' } } } },
        setProgress: async () => {},
        context: { projectDir: path.join(dir, '.workspace', 'bun'), project: { projectDir: dir }, tags: [] },
        deploymentProject: { isDirty: false },
        deploymentProjectTarget: {
          name: 'pub',
          type: 'npm',
          enabled: true,
          dryRun: true,
          token: 'secret:missing_dry_once',
          version: '0.1.0',
          params: { name: '@demo/dry-once' },
        },
        yamlTarget: { set: () => {} },
        resolvedSecret: { name: 'missing_dry_once', missing: true },
      });
    } finally {
      console.warn = origWarn;
    }
    expect(warned).toEqual([]);
  }, 60_000);
});
