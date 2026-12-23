// A deploy target whose type is no longer in the CLI stops the deploy before any target runs,
// with a message that says so; turned off, it is passed over.
import { test, expect, describe } from 'bun:test';
import { assertTargetsCanRun } from '../src/builder/deploy/deploy-to/index.js';

describe('deploy types that are gone', () => {
  const said = (type) => {
    try { assertTargetsCanRun({ app: { enabled: true, type } }); return 'runs'; }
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

  test('turned off, a removed type is passed over; the types that stay are not stopped; unknown types fail generically', () => {
    expect(() => assertTargetsCanRun({ app: { enabled: false, type: 'ios' } })).not.toThrow();
    for (const type of ['npm', 'docker', 'gcs', 'rust', 'rust-warp', 'crates', 'binary']) {
      const runtime = (type === 'crates' || type === 'binary') ? 'rust' : 'bun';
      expect(() => assertTargetsCanRun({ app: { enabled: true, type } }, { runtime })).not.toThrow();
    }
    expect(said('pypi')).toContain("Unsupported deploy target type 'pypi'");
    expect(said('pypi')).toContain('Supported: atom, npm, crates, binary, docker, gcs, rust-warp');
  });
});
