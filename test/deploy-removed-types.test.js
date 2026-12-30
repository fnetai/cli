// A deploy target whose type is no longer in the CLI stops the deploy before any target runs,
// with a message that says so; turned off, it is passed over.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, describe } from 'bun:test';
import { assertTargetsCanRun, runDeployTargets } from '../src/builder/deploy/deploy-to/index.js';

describe('deploy types that are gone', () => {
  const said = (type, opts = {}) => {
    try { assertTargetsCanRun({ app: { enabled: true, type } }, opts); return 'runs'; }
    catch (error) { return error.message; }
  };

  test('the platform apps (since 1.54.0)', () => {
    expect(said('ios')).toBe("The target 'app' has type: ios, which built an iOS app and is no longer in the Flownet CLI (since 1.54.0). Remove the target or turn it off (enabled: false).");
    expect(said('macos')).toContain('which built a macOS app and is no longer in the Flownet CLI (since 1.54.0)');
    expect(said('electron')).toContain('which built an Electron app');
    expect(said('webos')).toContain('which built a webOS app');
    expect(said('nextjs')).toContain('which built a Next.js app');
  });

  test('the gitlab target (removed)', () => {
    expect(said('gitlab')).toBe("The target 'app' has type: gitlab, which pushed a project to GitLab and is no longer in the Flownet CLI. Remove the target or turn it off (enabled: false).");
    expect(() => assertTargetsCanRun({ app: { enabled: false, type: 'gitlab' } })).not.toThrow();
  });

  test('docker, rust-warp, and rust targets (removed in #650)', async () => {
    const dockerMsg = said('docker');
    expect(dockerMsg).toContain('no longer in the Flownet CLI');
    expect(dockerMsg).toContain('type: image');
    expect(dockerMsg).toContain('params.name');
    expect(dockerMsg).toContain('base');
    expect(dockerMsg).toContain('push: true');
    expect(dockerMsg).toContain('Google Cloud');
    expect(dockerMsg).toContain('AWS');
    expect(dockerMsg).toContain('scripts');
    expect(dockerMsg).toContain('config:');
    expect(dockerMsg).not.toContain('template/deploy/to-docker/');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-removed-docker-'));
    try {
      fs.mkdirSync(path.join(tmp, 'template', 'deploy', 'to-docker'), { recursive: true });
      const localMsg = said('docker', { projectRoot: tmp });
      expect(localMsg).toContain('template/deploy/to-docker/');
      expect(localMsg).toContain('does not read');

      // An enabled removed target after an enabled npm target stops BEFORE npm runs.
      for (const legacy of ['docker', 'rust-warp', 'rust']) {
        const projDir = path.join(tmp, `order-${legacy}`);
        fs.mkdirSync(projDir, { recursive: true });
        fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'demo', version: '0.1.0' }), 'utf8');
        const deploymentProject = {
          doc: {
            pkg: { type: 'npm', enabled: true, version: '0.1.0', params: { name: '@demo/pkg' } },
            old: { type: legacy, enabled: true },
          },
          isDirty: false,
          yamlDocument: new Map([['pkg', { set() { throw new Error('npm target must not run'); } }], ['old', { set() {} }]]),
          async save() { throw new Error('deploymentProject.save must not run'); },
        };
        await expect(
          runDeployTargets({
            deploymentProject,
            apiContext: { context: { projectDir: projDir, project: { projectDir: projDir } } },
            runtime: 'bun',
            kind: 'node',
            projectRoot: projDir,
          })
        ).rejects.toThrow(`The target 'old' has type: ${legacy}`);
        expect(fs.existsSync(path.join(projDir, '.npmrc'))).toBe(false);
        expect(deploymentProject.isDirty).toBe(false);
        expect(deploymentProject.doc.pkg.version).toBe('0.1.0');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    for (const legacy of ['rust-warp', 'rust']) {
      const msg = said(legacy);
      expect(msg).toContain('no longer in the Flownet CLI');
      expect(msg).toContain('features.cli.app');
      expect(msg).toContain('type: binary');
      expect(msg).toContain('type: image');
      expect(msg).toContain('type: crates');
      expect(() => assertTargetsCanRun({ app: { enabled: false, type: legacy } })).not.toThrow();
    }
    expect(() => assertTargetsCanRun({ app: { enabled: false, type: 'docker' } })).not.toThrow();
  });

  test('turned off, a removed type is passed over; the types that stay are not stopped; unknown types fail generically', () => {
    expect(() => assertTargetsCanRun({ app: { enabled: false, type: 'ios' } })).not.toThrow();
    for (const type of ['npm', 'gcs', 'crates', 'binary', 'image']) {
      const runtime = (type === 'crates' || type === 'binary') ? 'rust' : 'bun';
      expect(() => assertTargetsCanRun({ app: { enabled: true, type } }, { runtime })).not.toThrow();
    }
    expect(said('pypi')).toContain("Unsupported deploy target type 'pypi'");
    expect(said('pypi')).toContain('Supported: atom, npm, crates, binary, image, gcs');
  });
});
