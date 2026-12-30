import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FNET_CLI = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function runFnet(args, cwd, timeout = 240_000) {
  const res = Bun.spawnSync([process.execPath, FNET_CLI, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return {
    status: res.exitCode,
    stdout: res.stdout.toString('utf8'),
    stderr: res.stderr.toString('utf8'),
  };
}

function makeRustAppPlayProject(playYaml) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-rust-play-app-'));
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    [
      'name: rust-play-app',
      'features:',
      '  runtime:',
      '    type: rust',
      '  print_steps: false',
      '  cli:',
      '    app:',
      '      enabled: true',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet', 'flows.yaml'),
    [
      'main:',
      '  steps:',
      '    - greet:',
      '        return:',
      '          msg: "hello from rust"',
      '',
      'app:',
      '  steps:',
      '    - call_greet:',
      '        call: api:main',
      '        result: answer',
      '    - show:',
      '        form: npm:@fnet/form-dialog',
      '        props:',
      '          title: Greeting',
      '          description: e::v.answer.msg',
      '          controls:',
      '            - title: Close',
      '',
      playYaml,
      '',
    ].join('\n'),
    'utf8'
  );
  return dir;
}

describe('fnet play with Rust cli.app (#639)', () => {
  test('plays page list (server: true) against compiled Rust binary, skips unsupported entries, and exits non-zero when nothing plays', () => {
    const dir = makeRustAppPlayProject(`$play:
  page:
    entry: app
    server: true
    steps:
      - screen: "Greeting | hello from rust | Close"
      - click: Close
  lib_only:
    entry: library
    steps:
      - returns: ok
  mcp_only:
    entry: mcp
    steps:
      - tools: []
  host_only:
    entry: host
    steps:
      - returns: ok
  a2a_only:
    entry: a2a
    steps:
      - send: hi
  with_answers:
    entry: program
    steps:
      - run: []
        answers:
          - ada`);
    try {
      // 1. Mixed run: page runs against Rust binary; library/mcp/host/a2a are skipped clearly; with_answers exits 2.
      const mixed = runFnet(['play', 'page', 'lib_only', 'mcp_only', 'host_only', 'a2a_only'], dir);
      const mixedOut = mixed.stdout + mixed.stderr;
      expect({ status: mixed.status, out: mixedOut }).toMatchObject({ status: 0 });
      expect(mixedOut).toContain("Skipping play list 'lib_only'");
      expect(mixedOut).toContain('entry: library');
      expect(mixedOut).toContain("Skipping play list 'mcp_only'");
      expect(mixedOut).toContain('entry: mcp');
      expect(mixedOut).toContain("Skipping play list 'host_only'");
      expect(mixedOut).toContain("Skipping play list 'a2a_only'");
      expect(mixedOut).toContain('4 skipped');

      // 2. --no-build page-only list succeeds cleanly.
      const pageOnly = runFnet(['play', '--no-build', 'page'], dir);
      expect({ status: pageOnly.status, out: pageOnly.stdout + pageOnly.stderr }).toMatchObject({ status: 0 });

      // 3. Unsupported-only list exits non-zero and names why nothing ran.
      const nonePlayed = runFnet(['play', '--no-build', 'lib_only', 'mcp_only'], dir);
      const noneOut = nonePlayed.stdout + nonePlayed.stderr;
      expect(nonePlayed.status).toBe(2);
      expect(noneOut).toContain('No play lists were played');
      expect(noneOut).toContain("Skipping play list 'lib_only'");
      expect(noneOut).toContain("Skipping play list 'mcp_only'");

      // 4. answers: on a program run: step exits 2 (could not be played), not 1 (difference).
      const answersRes = runFnet(['play', '--no-build', 'with_answers'], dir);
      const answersOut = answersRes.stdout + answersRes.stderr;
      expect(answersRes.status).toBe(2);
      expect(answersOut).toContain('answers: is not played on the Rust runtime');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
