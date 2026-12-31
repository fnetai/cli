import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateImageName,
  escapeDockerfileEnvValue,
  normalizeImagePlatforms,
  resolveImageBase,
  resolveImageServerCmd,
  renderImageDockerfile,
  default as deployToImage,
} from '../src/builder/deploy/image/index.js';
import { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';
import { supports } from '../src/builder/common/capabilities.js';

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeContainerBin(root, toolName, { behavior = 'ok' } = {}) {
  const binDir = path.join(root, `fake-${toolName}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(binDir, { recursive: true });
  const logPath = path.join(binDir, 'calls.jsonl');
  const scriptPath = path.join(binDir, 'record.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const logPath = process.env.FAKE_IMG_LOG;
const behavior = process.env.FAKE_IMG_BEHAVIOR || 'ok';
let dockerfile = null;
let stageFiles = [];
const lastArg = args[args.length - 1];
if (lastArg && fs.existsSync(lastArg) && fs.statSync(lastArg).isDirectory()) {
  const df = path.join(lastArg, 'Dockerfile');
  if (fs.existsSync(df)) dockerfile = fs.readFileSync(df, 'utf8');
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) stageFiles.push(path.relative(lastArg, full).split(path.sep).join('/'));
    }
  };
  walk(lastArg);
  stageFiles.sort();
}
fs.appendFileSync(logPath, JSON.stringify({ tool: ${JSON.stringify(toolName)}, args, dockerfile, stageFiles }) + '\\n');
if (args[0] === 'buildx' && args[1] === 'version') {
  if (behavior === 'no-buildx') { process.stderr.write('not a docker command\\n'); process.exit(1); }
  process.stdout.write('github.com/docker/buildx v0.20.0\\n');
  process.exit(0);
}
if (args[0] === 'buildx' && args[1] === 'inspect') {
  if (behavior === 'container-driver') {
    process.stdout.write('Name: mybuilder\\nDriver: docker-container\\n');
    process.exit(0);
  }
  process.stdout.write('Name: default\\nDriver: docker\\n');
  process.exit(0);
}
if (args[0] === 'manifest' && args[1] === '--help') {
  if (behavior === 'no-manifest') process.exit(1);
  process.exit(0);
}
process.exit(0);
`,
    'utf8'
  );
  const exe = path.join(binDir, process.platform === 'win32' ? `${toolName}.cmd` : toolName);
  if (process.platform === 'win32') {
    fs.writeFileSync(exe, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  }
  const readCalls = () => (fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  return { binDir, logPath, readCalls };
}

async function withPath(binDir, env, fn) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const origPath = process.env.PATH;
  const saved = {};
  try {
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    process.env.PATH = `${binDir}${sep}${origPath || ''}`;
    return await fn();
  } finally {
    process.env.PATH = origPath;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('#650 PR 2: type: image unit tests & fake docker/podman', () => {
  test('capabilities allow type: image on bun and rust nodes and flows', () => {
    for (const rt of ['bun', 'rust']) {
      for (const kind of ['node', 'flow']) {
        expect(supports('deploy-target-image', rt, kind)).toBe('yes');
        expect(() => assertTargetsCanRun({ img: { type: 'image', enabled: true } }, { runtime: rt, kind })).not.toThrow();
      }
    }
  });

  test('validateImageName accepts OCI repos and rejects tags, uppercase, whitespace', () => {
    expect(validateImageName('my-app')).toBe('my-app');
    expect(validateImageName('ghcr.io/org/my-app')).toBe('ghcr.io/org/my-app');
    expect(validateImageName('localhost:5000/org/my_app')).toBe('localhost:5000/org/my_app');
    expect(() => validateImageName('my-app:1.0.0')).toThrow(/tag/i);
    expect(() => validateImageName('MyApp')).toThrow(/lowercase/i);
    expect(() => validateImageName('bad name')).toThrow(/whitespace/i);
  });

  test('normalizeImagePlatforms and resolveImageBase handle debian, alpine, custom, and invalid inputs', () => {
    expect(normalizeImagePlatforms('linux/amd64,linux/arm64')).toEqual(['linux/amd64', 'linux/arm64']);
    expect(normalizeImagePlatforms(['linux/x86_64', 'linux/aarch64'])).toEqual(['linux/amd64', 'linux/arm64']);
    expect(() => normalizeImagePlatforms(['darwin/arm64'])).toThrow(/unsupported platform/i);

    const deb = resolveImageBase({});
    expect(deb).toEqual({
      family: 'debian',
      runtimeImage: 'debian:trixie-slim',
      builderImage: 'rust:1-slim-trixie',
      musl: false,
      tiniPath: '/usr/bin/tini',
    });
    const alp = resolveImageBase({ base: 'alpine' });
    expect(alp.family).toBe('alpine');
    expect(alp.musl).toBe(true);
    expect(alp.tiniPath).toBe('/sbin/tini');
    const custom = resolveImageBase({ base: 'ghcr.io/acme/custom-alpine:3' });
    expect(custom.family).toBe('custom');
    expect(custom.runtimeImage).toBe('ghcr.io/acme/custom-alpine:3');
    expect(custom.musl).toBe(true);
    expect(() => resolveImageBase({ base: 'debian\nRUN id' })).toThrow(/invalid/i);
  });

  test('renderImageDockerfile emits plain tini -- (no -g), DEBIAN_FRONTEND=noninteractive, COPY --chown, USER app, WORKDIR /app', () => {
    const bunDeb = renderImageDockerfile({
      runtimeType: 'bun',
      baseInfo: resolveImageBase({ base: 'debian' }),
      binName: 'demo',
      hasExtraFiles: true,
      envEntries: [['FOO', 'bar "baz"'], ['PRICE', '5$each'], ['DIR', 'a\\b']],
      port: 8080,
      cmd: ['--cli-mode', 'app', '--cli-host', '0.0.0.0', '--cli-port', '8080'],
    });
    expect(bunDeb).toContain('FROM debian:trixie-slim');
    expect(bunDeb).toContain('DEBIAN_FRONTEND=noninteractive');
    expect(bunDeb).toContain('mkdir -p /app && chown app:app /app');
    expect(bunDeb).toContain('WORKDIR /app');
    expect(bunDeb).toContain('COPY --chown=app:app demo /app/demo');
    expect(bunDeb).toContain('COPY --chown=app:app extra/ /app/');
    expect(bunDeb).toContain('USER app');
    expect(bunDeb).toContain('ENV FOO="bar \\"baz\\""');
    expect(bunDeb).toContain('ENV PRICE="5\\$each"');
    expect(bunDeb).toContain('ENV DIR="a\\\\b"');
    expect(escapeDockerfileEnvValue('5$each')).toBe('5\\$each');
    expect(bunDeb).toContain('EXPOSE 8080');
    expect(bunDeb).toContain('ENTRYPOINT ["/usr/bin/tini","--","/app/demo"]');
    expect(bunDeb).not.toContain('"-g"');

    const bunAlp = renderImageDockerfile({
      runtimeType: 'bun',
      baseInfo: resolveImageBase({ base: 'alpine' }),
      binName: 'demo',
    });
    expect(bunAlp).toContain('libstdc++ libgcc');
    expect(bunAlp).toContain('ENTRYPOINT ["/sbin/tini","--","/app/demo"]');

    const rustAlp = renderImageDockerfile({
      runtimeType: 'rust',
      baseInfo: resolveImageBase({ base: 'alpine' }),
      binName: 'demo',
      workspaceBinName: 'demo-ws',
      rustProfile: 'release',
    });
    expect(rustAlp).toContain('FROM rust:1-alpine AS builder');
    expect(rustAlp).toContain('apk add --no-cache musl-dev');
    expect(rustAlp).toContain('COPY --from=builder --chown=app:app /build/target/release/demo-ws /app/demo');
    expect(rustAlp).not.toContain('libstdc++');
    expect(rustAlp).toContain('ENTRYPOINT ["/sbin/tini","--","/app/demo"]');

    const customDf = renderImageDockerfile({
      runtimeType: 'bun',
      baseInfo: resolveImageBase({ base: 'myorg/base:1' }),
      binName: 'demo',
    });
    expect(customDf).toContain('FROM myorg/base:1');
    expect(customDf).toContain('command -v tini');
    expect(customDf).toContain('ENTRYPOINT ["tini","--","/app/demo"]');

    const srvCmd = resolveImageServerCmd({
      atom: { doc: { name: 'svc', features: { cli: { enabled: true, port: 9090, mcp: { enabled: true } } } } },
      kind: 'node',
      params: {},
    });
    expect(srvCmd.port).toBe(9090);
    expect(srvCmd.cmd).toEqual(['--cli-mode', 'mcp', '--mcp-transport', 'http', '--cli-host', '0.0.0.0', '--cli-port', '9090']);

    const argsCmd = resolveImageServerCmd({
      atom: { doc: { name: 'svc', features: { cli: { enabled: true } } } },
      kind: 'node',
      params: { args: ['--name', 'two words'] },
    });
    expect(argsCmd.cmd).toEqual(['--name', 'two words']);
    expect(() => resolveImageServerCmd({
      atom: { doc: { name: 'svc', features: { cli: { enabled: true } } } },
      kind: 'node',
      params: { args: '--name "two words"' },
    })).toThrow(/list \(array\)/i);
  });

  test('fake docker: Rust flow dryRun builds <name>:<ver> and :latest without pushing, warns on config:, cleans stage dir', async () => {
    const root = mkTemp('fnet-650-img-rust-');
    const fake = createFakeContainerBin(root, 'docker');
    try {
      const ws = path.join(root, '.workspace', 'rust');
      fs.mkdirSync(path.join(ws, 'src', 'bin'), { recursive: true });
      fs.mkdirSync(path.join(ws, '.page', 'dist', 'app', 'esm'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname = "img-rust"\nversion = "0.1.0"\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'lib.rs'), 'pub mod flow_core;\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'flow_core.rs'), '// flow\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'bin', 'cli.rs'), 'fn main() {}\n', 'utf8');
      fs.writeFileSync(path.join(ws, '.page', 'dist', 'app', 'esm', 'index.html'), '<h1>ok</h1>', 'utf8');
      fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(root, 'assets', 'cfg.txt'), 'hello', 'utf8');

      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...a) => warnings.push(a.join(' '));
      const atom = {
        doc: {
          name: 'img-rust',
          features: {
            runtime: { type: 'rust' },
            cli: { enabled: true, trim: false, app: { enabled: true } },
            copy_enabled: true,
            copy_targets: [{ src: path.join(root, 'assets', 'cfg.txt'), dest: 'data' }],
          },
        },
      };

      try {
        await withPath(fake.binDir, { FAKE_IMG_LOG: fake.logPath, FAKE_IMG_BEHAVIOR: 'ok' }, async () => {
          const hostPlatform = `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
          // dryRun: true with push: true must build and NEVER push or bump version.
          const targetDry = {
            name: 'rel',
            type: 'image',
            enabled: true,
            dry_run: true,
            version: '1.2.3',
            config: 'my-secret-cfg',
            params: { name: 'ghcr.io/acme/img-rust', platforms: hostPlatform, push: true, env: { LOG_LEVEL: 'info', PRICE: '5$each' } },
          };
          const dpDry = { isDirty: false };
          const ytCalls = [];
          const res = await deployToImage({
            atom,
            target: targetDry,
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
            deploymentProject: dpDry,
            yamlTarget: { set: (k, v) => ytCalls.push([k, v]) },
          });
          expect(res.dryRun).toBe(true);
          expect(res.pushed).toBe(false);
          expect(res.tags).toEqual(['ghcr.io/acme/img-rust:1.2.4', 'ghcr.io/acme/img-rust:latest']);
          expect(dpDry.isDirty).toBe(false);
          expect(targetDry.version).toBe('1.2.3');
          expect(ytCalls).toEqual([]);
          expect(warnings.some((w) => w.includes("ignores 'config:'"))).toBe(true);

          const callsDry = fake.readCalls();
          expect(callsDry).toHaveLength(1);
          expect(callsDry[0].args[0]).toBe('build');
          expect(callsDry[0].args.slice(1, 3)).toEqual(['--platform', hostPlatform]);
          expect(callsDry[0].args).toContain('ghcr.io/acme/img-rust:1.2.4');
          expect(callsDry[0].args).toContain('ghcr.io/acme/img-rust:latest');
          expect(callsDry[0].dockerfile).toContain('ENV PRICE="5\\$each"');
          expect(callsDry[0].dockerfile).toContain('ENTRYPOINT ["/usr/bin/tini","--","/app/img-rust"]');
          expect(callsDry[0].dockerfile).toContain('COPY --chown=app:app extra/ /app/');
          expect(callsDry[0].stageFiles).toContain('extra/data/cfg.txt');
          expect(callsDry[0].stageFiles).toContain('crate/Cargo.toml');
          expect(callsDry[0].stageFiles).toContain('crate/.page/dist/app/esm/index.html');
          expect(fs.existsSync(callsDry[0].args[callsDry[0].args.length - 1])).toBe(false);

          // Live push: true pushes both tags and bumps version.
          fs.rmSync(fake.logPath, { force: true });
          const targetLive = {
            name: 'rel',
            type: 'image',
            enabled: true,
            version: '1.2.3',
            params: { name: 'ghcr.io/acme/img-rust', push: true },
          };
          const dpLive = { isDirty: false };
          const ytLive = [];
          await deployToImage({
            atom,
            target: targetLive,
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
            deploymentProject: dpLive,
            yamlTarget: { set: (k, v) => ytLive.push([k, v]) },
          });
          const callsLive = fake.readCalls();
          expect(callsLive.map((c) => c.args.slice(0, 2))).toEqual([
            ['build', '--platform'],
            ['push', 'ghcr.io/acme/img-rust:1.2.4'],
            ['push', 'ghcr.io/acme/img-rust:latest'],
          ]);
          expect(dpLive.isDirty).toBe(true);
          expect(targetLive.version).toBe('1.2.4');
          expect(ytLive).toEqual([['version', '1.2.4']]);
        });
      } finally {
        console.warn = origWarn;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('fake docker: multi-platform refuses without running buildx create; secret in copy folder refused before docker', async () => {
    const root = mkTemp('fnet-650-img-refuse-');
    const fake = createFakeContainerBin(root, 'docker');
    try {
      const ws = path.join(root, '.workspace', 'rust');
      fs.mkdirSync(path.join(ws, 'src', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname = "img-ref"\nversion = "0.1.0"\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'lib.rs'), 'pub mod flow_core;\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'flow_core.rs'), '// flow\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'bin', 'cli.rs'), 'fn main() {}\n', 'utf8');
      fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(root, 'assets', '.env'), 'SECRET=1\n', 'utf8');

      await withPath(fake.binDir, { FAKE_IMG_LOG: fake.logPath, FAKE_IMG_BEHAVIOR: 'container-driver' }, async () => {
        // Multi-platform local load on docker-container driver refuses cleanly without `buildx create`.
        await expect(
          deployToImage({
            atom: { doc: { name: 'img-ref', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
            target: {
              name: 'mp',
              type: 'image',
              enabled: true,
              dryRun: true,
              params: { name: 'img-ref', platforms: ['linux/amd64', 'linux/arm64'], push: true },
            },
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
          })
        ).rejects.toThrow(/docker-container|multiple platforms/i);
        expect(fake.readCalls().some((c) => c.args.includes('create'))).toBe(false);

        // Secret .env in copied folder is refused before calling docker build.
        fs.rmSync(fake.logPath, { force: true });
        await expect(
          deployToImage({
            atom: {
              doc: {
                name: 'img-ref',
                features: {
                  runtime: { type: 'rust' },
                  cli: { enabled: true },
                  copy_enabled: true,
                  copy_targets: [{ src: path.join(root, 'assets', '*'), dest: 'data', dot: true }],
                },
              },
            },
            target: {
              name: 'sec',
              type: 'image',
              enabled: true,
              dryRun: true,
              params: { name: 'img-ref' },
            },
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
          })
        ).rejects.toThrow(/\.env/);
        expect(fake.readCalls()).toEqual([]);

        // Line break in params.env refused by key before calling docker.
        await expect(
          deployToImage({
            atom: { doc: { name: 'img-ref', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
            target: {
              name: 'nl',
              type: 'image',
              enabled: true,
              dryRun: true,
              params: { name: 'img-ref', env: { MULTI: 'a\nb' } },
            },
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
          })
        ).rejects.toThrow(/MULTI/);
        expect(fake.readCalls()).toEqual([]);

        // Version containing '+' (from project version) refused as invalid OCI tag before calling docker.
        await expect(
          deployToImage({
            atom: { doc: { name: 'img-ref', version: '1.0.0+meta', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
            target: {
              name: 'plus',
              type: 'image',
              enabled: true,
              dryRun: true,
              params: { name: 'img-ref' },
            },
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
          })
        ).rejects.toThrow(/1\.0\.0\+meta.*no '\+'/i);
        expect(fake.readCalls()).toEqual([]);
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('fake podman: supports params.tool: podman and multi-platform manifest build', async () => {
    const root = mkTemp('fnet-650-img-podman-');
    const fake = createFakeContainerBin(root, 'podman');
    try {
      const ws = path.join(root, '.workspace', 'rust');
      fs.mkdirSync(path.join(ws, 'src', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname = "img-pod"\nversion = "0.1.0"\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'lib.rs'), 'pub mod flow_core;\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'flow_core.rs'), '// flow\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'bin', 'cli.rs'), 'fn main() {}\n', 'utf8');

      await withPath(fake.binDir, { FAKE_IMG_LOG: fake.logPath, FAKE_IMG_BEHAVIOR: 'ok' }, async () => {
        await deployToImage({
          atom: { doc: { name: 'img-pod', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
          target: {
            name: 'pod',
            type: 'image',
            enabled: true,
            dryRun: true,
            params: { tool: 'podman', name: 'img-pod', platforms: ['linux/amd64', 'linux/arm64'] },
          },
          projectDir: ws,
          context: { kind: 'flow', project: { projectDir: root } },
        });
        const cmds = fake.readCalls().map((c) => `${c.tool} ${c.args.slice(0, 2).join(' ')}`);
        expect(cmds).toContain('podman manifest create');
        expect(cmds).toContain('podman build --platform');
        expect(cmds).toContain('podman tag img-pod:0.1.0');
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('cross-arch single-platform docker build requires buildx and uses buildx build --load/--push', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-img-xarch-'));
    const fake = createFakeContainerBin(root, 'docker');
    const foreignPlatform = process.arch === 'arm64' ? 'linux/amd64' : 'linux/arm64';
    try {
      const ws = path.join(root, '.workspace', 'rust');
      fs.mkdirSync(path.join(ws, 'src', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[package]\nname = "img-xa"\nversion = "0.1.0"\nedition = "2021"\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'lib.rs'), 'pub fn default() {}\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'flow_core.rs'), '// flow\n', 'utf8');
      fs.writeFileSync(path.join(ws, 'src', 'bin', 'cli.rs'), 'fn main() {}\n', 'utf8');

      // 1. Without docker buildx: refuses upfront naming buildx and the foreign platform.
      await withPath(fake.binDir, { FAKE_IMG_LOG: fake.logPath, FAKE_IMG_BEHAVIOR: 'no-buildx' }, async () => {
        await expect(
          deployToImage({
            atom: { doc: { name: 'img-xa', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
            target: {
              name: 'xa',
              type: 'image',
              enabled: true,
              dryRun: true,
              params: { name: 'img-xa', platforms: [foreignPlatform] },
            },
            projectDir: ws,
            context: { kind: 'flow', project: { projectDir: root } },
          })
        ).rejects.toThrow(new RegExp(`docker buildx.*${foreignPlatform}`, 'i'));
        const calls = fake.readCalls();
        expect(calls.some((c) => c.args[0] === 'build')).toBe(false);
      });

      // 2. With docker buildx: dryRun uses --load, live push: true uses --push.
      fs.rmSync(fake.logPath, { force: true });
      await withPath(fake.binDir, { FAKE_IMG_LOG: fake.logPath, FAKE_IMG_BEHAVIOR: 'ok' }, async () => {
        await deployToImage({
          atom: { doc: { name: 'img-xa', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
          target: {
            name: 'xa',
            type: 'image',
            enabled: true,
            dryRun: true,
            params: { name: 'img-xa', platforms: [foreignPlatform], push: true },
          },
          projectDir: ws,
          context: { kind: 'flow', project: { projectDir: root } },
        });
        const dryCall = fake.readCalls().find((c) => c.args[0] === 'buildx' && c.args[1] === 'build');
        expect(dryCall).toBeDefined();
        expect(dryCall.args).toContain('--load');
        expect(dryCall.args).not.toContain('--push');
        expect(dryCall.args.slice(2, 4)).toEqual(['--platform', foreignPlatform]);

        fs.rmSync(fake.logPath, { force: true });
        await deployToImage({
          atom: { doc: { name: 'img-xa', features: { runtime: { type: 'rust' }, cli: { enabled: true } } } },
          target: {
            name: 'xa',
            type: 'image',
            enabled: true,
            version: '0.1.0',
            params: { name: 'img-xa', platforms: [foreignPlatform], push: true },
          },
          projectDir: ws,
          context: { kind: 'flow', project: { projectDir: root } },
          deploymentProject: { isDirty: false },
          yamlTarget: { set: () => {} },
        });
        const liveCall = fake.readCalls().find((c) => c.args[0] === 'buildx' && c.args[1] === 'build');
        expect(liveCall).toBeDefined();
        expect(liveCall.args).toContain('--push');
        expect(liveCall.args).not.toContain('--load');
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
