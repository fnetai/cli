import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import deployToPypi, { resolvePypiCredentials } from '../src/builder/deploy/pypi/index.js';
import { uploadWithTwine } from '../src/builder/deploy/pypi/deployer.js';

const tempDirs = [];
function makeTempDir(prefix, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('type: pypi credentials resolution and --non-interactive twine upload (#333)', () => {
  test('resolvePypiCredentials checks .fnet/pypi.fnet, pyip fallback, explicit config, shell env, and ~/.pypirc; fails fast when none exist', async () => {
    const emptyHome = makeTempDir('fnet-pypi-home-empty-');
    const emptyProj = makeTempDir('fnet-pypi-proj-empty-');

    // 1. No credentials anywhere -> throws actionable error before building
    await expect(
      resolvePypiCredentials({
        target: { name: 'pypi-default' },
        projectDir: emptyProj,
        env: {},
        homeDir: emptyHome,
      })
    ).rejects.toThrow(/has no credentials for PyPI.*TWINE_API_TOKEN.*dryRun: true/);

    // 2. Default config `.fnet/pypi.fnet` with TWINE_USERNAME + TWINE_PASSWORD
    const projPypi = makeTempDir('fnet-pypi-cfg-', {
      '.fnet/pypi.fnet': 'env:\n  TWINE_USERNAME: alice\n  TWINE_PASSWORD: secret-user-pass\n  TWINE_REPOSITORY_URL: https://test.pypi.org/legacy/\n',
    });
    const rPypi = await resolvePypiCredentials({
      target: { name: 'pypi-default' },
      projectDir: projPypi,
      env: {},
      homeDir: emptyHome,
    });
    expect(rPypi.source).toBe('config');
    expect(rPypi.configName).toBe('pypi');
    expect(rPypi.childEnv).toEqual({
      TWINE_USERNAME: 'alice',
      TWINE_PASSWORD: 'secret-user-pass',
      TWINE_REPOSITORY_URL: 'https://test.pypi.org/legacy/',
    });

    // 3. Fallback to `.fnet/pyip.fnet` in temp HOME when target.config is unset (TWINE_API_TOKEN -> __token__)
    const homePyip = makeTempDir('fnet-pypi-home-pyip-', {
      '.fnet/pyip.fnet': 'env:\n  TWINE_API_TOKEN: pypi-token-from-pyip\n',
    });
    const rFallback = await resolvePypiCredentials({
      target: { name: 'pypi-default' },
      projectDir: emptyProj,
      env: {},
      homeDir: homePyip,
    });
    expect(rFallback.source).toBe('config');
    expect(rFallback.configName).toBe('pyip');
    expect(rFallback.childEnv).toEqual({
      TWINE_USERNAME: '__token__',
      TWINE_PASSWORD: 'pypi-token-from-pyip',
    });

    // 4. Explicit `config: pyip` reads `.fnet/pyip.fnet`, while explicit `config: custom` does NOT silently fall back to `pyip`
    const rExplicitPyip = await resolvePypiCredentials({
      target: { name: 'pypi-default', config: 'pyip' },
      projectDir: emptyProj,
      env: {},
      homeDir: homePyip,
    });
    expect(rExplicitPyip.source).toBe('config');
    expect(rExplicitPyip.configName).toBe('pyip');

    await expect(
      resolvePypiCredentials({
        target: { name: 'pypi-default', config: 'custom' },
        projectDir: emptyProj,
        env: {},
        homeDir: homePyip,
      })
    ).rejects.toThrow(/\.fnet\/custom\.fnet/);

    // 5. Shell env TWINE_API_TOKEN -> __token__
    const rEnvToken = await resolvePypiCredentials({
      target: { name: 'pypi-default' },
      projectDir: emptyProj,
      env: { TWINE_API_TOKEN: 'pypi-env-token' },
      homeDir: emptyHome,
    });
    expect(rEnvToken.source).toBe('env');
    expect(rEnvToken.childEnv).toEqual({
      TWINE_USERNAME: '__token__',
      TWINE_PASSWORD: 'pypi-env-token',
    });

    // 6. ~/.pypirc existence check (never reads contents)
    const homePypirc = makeTempDir('fnet-pypi-home-rc-', {
      '.pypirc': '[pypi]\nusername = __token__\npassword = never-read-by-flownet\n',
    });
    const rRc = await resolvePypiCredentials({
      target: { name: 'pypi-default' },
      projectDir: emptyProj,
      env: {},
      homeDir: homePypirc,
    });
    expect(rRc.source).toBe('pypirc');
    expect(rRc.childEnv).toEqual({});

    // 7. params.credentials: twine delegates to twine's keyring / provider; invalid values rejected
    const rTwineProvider = await resolvePypiCredentials({
      target: { name: 'pypi-default', params: { credentials: 'twine' } },
      projectDir: emptyProj,
      env: {},
      homeDir: emptyHome,
    });
    expect(rTwineProvider).toEqual({ source: 'twine-provider', configName: null, childEnv: {} });

    await expect(
      resolvePypiCredentials({
        target: { name: 'pypi-default', params: { credentials: 'bogus' } },
        projectDir: emptyProj,
        env: {},
        homeDir: emptyHome,
      })
    ).rejects.toThrow(/invalid params\.credentials/);

    // 8. Never exposes raw config object on return value and never mutates process.env.HOME
    const originalHome = process.env.HOME;
    const rClean = await resolvePypiCredentials({
      target: { name: 'pypi-default' },
      projectDir: projPypi,
      env: {},
      homeDir: emptyHome,
    });
    expect(rClean).not.toHaveProperty('config');
    expect(process.env.HOME).toBe(originalHome);
  });

  test('deployToPypi fails fast BEFORE staging/building on live publish without credentials, while dryRun stays credential-free', async () => {
    const tempHome = makeTempDir('fnet-pypi-dry-home-');
    const dir = makeTempDir('fnet-pypi-dry-proj-', {
      'src/default/index.py': 'def default(name="Ada"):\n    return {"name": name}\n',
    });

    const prevHome = process.env.HOME;
    const prevUser = process.env.TWINE_USERNAME;
    const prevPass = process.env.TWINE_PASSWORD;
    const prevTok = process.env.TWINE_API_TOKEN;
    process.env.HOME = tempHome;
    delete process.env.TWINE_USERNAME;
    delete process.env.TWINE_PASSWORD;
    delete process.env.TWINE_API_TOKEN;

    let versionBumped = false;
    try {
      // Live publish without credentials fails BEFORE creating .out/sample_pkg
      await expect(
        deployToPypi({
          atom: { doc: { name: 'sample_pkg', features: { runtime: { type: 'python' }, cli: { enabled: true } } } },
          target: { name: 'pypi-live', version: '0.1.0', dryRun: false, params: { name: 'sample_pkg', package_name: 'sample_pkg' } },
          projectDir: dir,
          dependencies: [],
          context: { tags: [], project: { projectDir: dir } },
          yamlTarget: { set: () => { versionBumped = true; } },
        })
      ).rejects.toThrow(/has no credentials for PyPI/);
      expect(fs.existsSync(path.join(dir, '.out', 'sample_pkg'))).toBe(false);
      expect(versionBumped).toBe(false);

      // dryRun: true succeeds with zero credentials and leaves version untouched
      const dryRes = await deployToPypi({
        atom: { doc: { name: 'sample_pkg', features: { runtime: { type: 'python' }, cli: { enabled: true } } } },
        target: { name: 'pypi-dry', version: '0.1.0', dryRun: true, params: { name: 'sample_pkg', package_name: 'sample_pkg' } },
        projectDir: dir,
        dependencies: [],
        context: { tags: [], project: { projectDir: dir } },
        yamlTarget: { set: () => { versionBumped = true; } },
      });
      expect(dryRes.deployer.dryRun).toBe(true);
      expect(fs.existsSync(path.join(dryRes.deployer.outDir, 'setup.py'))).toBe(true);
      expect(versionBumped).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUser !== undefined) process.env.TWINE_USERNAME = prevUser;
      if (prevPass !== undefined) process.env.TWINE_PASSWORD = prevPass;
      if (prevTok !== undefined) process.env.TWINE_API_TOKEN = prevTok;
    }
  });

  test('uploadWithTwine invokes stub twine on PATH with --non-interactive, passes credentials only in child env, and redacts secrets on error', async () => {
    if (process.platform === 'win32') return;

    const tempHome = makeTempDir('fnet-twine-home-', {
      '.fnet/pyip.fnet': 'env:\n  TWINE_API_TOKEN: super-secret-pypi-token-999\n',
    });
    const outDir = makeTempDir('fnet-twine-out-', {
      'dist/demo-0.1.1-py3-none-any.whl': 'fake-wheel',
      'dist/demo-0.1.1.tar.gz': 'fake-sdist',
    });
    const recordFile = path.join(outDir, 'recorded.json');
    const stubDir = makeTempDir('fnet-twine-bin-');
    const stubTwine = path.join(stubDir, 'twine');

    // Stub twine (runs on bun so no node dependency) records argv and TWINE_* env names
    fs.writeFileSync(
      stubTwine,
      `#!${process.execPath}
import fs from 'node:fs';
const record = {
  argv: process.argv.slice(2),
  envNames: Object.keys(process.env).filter(k => k.startsWith('TWINE_')).sort(),
  twineUser: process.env.TWINE_USERNAME || null,
  hasToken: process.env.TWINE_PASSWORD === 'super-secret-pypi-token-999',
};
fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(record));
if (process.env.STUB_TWINE_FAIL === '1') {
  process.stderr.write('403 Unauthorized for token ' + process.env.TWINE_PASSWORD + '\\n');
  process.exit(1);
}
console.log('Uploaded ok');
`,
      { mode: 0o755 }
    );

    const creds = await resolvePypiCredentials({
      target: { name: 'pypi-default', config: 'pyip' },
      projectDir: outDir,
      env: {},
      homeDir: tempHome,
    });
    expect(creds.source).toBe('config');

    const baseEnv = {
      HOME: tempHome,
      PATH: `${stubDir}${path.delimiter}${process.env.PATH || ''}`,
    };
    const res = uploadWithTwine({ outDir, credentialsEnv: creds.childEnv, baseEnv });
    expect(res.status).toBe(0);

    const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    expect(recorded.argv).toEqual([
      'upload',
      '--non-interactive',
      'dist/demo-0.1.1-py3-none-any.whl',
      'dist/demo-0.1.1.tar.gz',
    ]);
    // Secret never appears anywhere in argv
    expect(recorded.argv.join(' ')).not.toContain('super-secret-pypi-token-999');
    expect(recorded.argv).not.toContain('--password');
    expect(recorded.argv).not.toContain('-p');
    // Credentials passed in child env
    expect(recorded.envNames).toEqual(['TWINE_PASSWORD', 'TWINE_USERNAME']);
    expect(recorded.twineUser).toBe('__token__');
    expect(recorded.hasToken).toBe(true);

    // On failure, secret value is redacted from thrown error
    let thrown = null;
    try {
      uploadWithTwine({
        outDir,
        credentialsEnv: creds.childEnv,
        baseEnv: { ...baseEnv, STUB_TWINE_FAIL: '1' },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeTruthy();
    expect(thrown.message).toContain('403 Unauthorized');
    expect(thrown.message).toContain('[REDACTED]');
    expect(thrown.message).not.toContain('super-secret-pypi-token-999');
  });
});
