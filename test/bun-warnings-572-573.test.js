import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET = path.join(ROOT, 'bin', 'fnet');
const TMP_DIRS = [];

function makeTemp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Bun warnings (#572, #573) and Rust shell hint (#573)', () => {
  test('#572: Bun warns on from: + call: without import:, and stays silent on use:e::, new:, form:', () => {
    const dirWarn = makeTemp('bun-572-warn-');
    fs.mkdirSync(path.join(dirWarn, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dirWarn, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dirWarn, 'fnet.yml'), `name: w572\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`, 'utf8');
    fs.writeFileSync(path.join(dirWarn, 'src', 'helper.js'), `export function greet() { return 'hi'; }\nexport default function () { return 'def'; }\n`, 'utf8');
    fs.writeFileSync(
      path.join(dirWarn, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - hello:\n        from: src:helper\n        call: greet\n        return: v::out\n`,
      'utf8'
    );
    const rWarn = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: dirWarn, encoding: 'utf8', timeout: 60_000 });
    expect(rWarn.status, `${rWarn.stdout}\n${rWarn.stderr}`).toBe(0);
    expect(rWarn.stderr).toContain('/main/hello');
    expect(rWarn.stderr).toContain('greet');
    expect(rWarn.stderr).toContain('import: src:helper');

    // Silent on call: use:e:: and new:
    const dirOk = makeTemp('bun-572-ok-');
    fs.mkdirSync(path.join(dirOk, 'fnet'), { recursive: true });
    fs.mkdirSync(path.join(dirOk, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dirOk, 'fnet.yml'), `name: ok572\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`, 'utf8');
    fs.writeFileSync(path.join(dirOk, 'src', 'helper.js'), `export const bag = { hi: () => 'ok' };\nexport class Box { go() { return 1; } }\n`, 'utf8');
    fs.writeFileSync(
      path.join(dirOk, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - a:\n        from: src:helper\n        call: use:e::bag.hi\n    - b:\n        from: src:helper\n        import: Box\n        new: []\n        call: go\n`,
      'utf8'
    );
    const rOk = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: dirOk, encoding: 'utf8', timeout: 60_000 });
    expect(rOk.status, `${rOk.stdout}\n${rOk.stderr}`).toBe(0);
    expect(rOk.stderr).not.toContain("without 'import:'");
  }, 60_000);

  test('#573: Bun warns on shell: { steps: [...] } and shell: {}; Rust refuses steps: with write commands: hint', () => {
    const dirBun = makeTemp('bun-573-');
    fs.mkdirSync(path.join(dirBun, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dirBun, 'fnet.yml'), `name: b573\nfeatures:\n  runtime:\n    type: bun\n  app: false\n`, 'utf8');
    fs.writeFileSync(
      path.join(dirBun, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - hello:\n        shell:\n          steps:\n            - echo hello\n    - empty:\n        shell: {}\n`,
      'utf8'
    );
    const rBun = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: dirBun, encoding: 'utf8', timeout: 60_000 });
    expect(rBun.status, `${rBun.stdout}\n${rBun.stderr}`).toBe(0);
    expect(rBun.stderr).toContain('/main/hello');
    expect(rBun.stderr).toContain('commands:');
    expect(rBun.stderr).toContain('/main/empty');

    const dirRust = makeTemp('rust-573-');
    fs.mkdirSync(path.join(dirRust, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(dirRust, 'fnet.yml'), `name: r573\nfeatures:\n  runtime:\n    type: rust\n  app: false\n`, 'utf8');
    fs.writeFileSync(
      path.join(dirRust, 'fnet', 'flows.yaml'),
      `main:\n  steps:\n    - hello:\n        shell:\n          steps:\n            - echo hello\n`,
      'utf8'
    );
    const rRust = spawnSync(FNET, ['build', '--mode', 'file'], { cwd: dirRust, encoding: 'utf8', timeout: 60_000 });
    expect(rRust.status).toBe(1);
    const combined = `${rRust.stdout}\n${rRust.stderr}`;
    expect(combined).toContain('commands:');
    expect(combined).not.toContain('use a Bun flow');
  }, 60_000);
});
