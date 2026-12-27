import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  while (TMP_DIRS.length > 0) {
    const dir = TMP_DIRS.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildBunFlow(name, flowsYaml) {
  const dir = makeTempDir(`fnet-595-bun-${name}-`);
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n  print_steps: false\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const build = spawnSync(process.execPath, [FNET_CLI, 'build', '--mode', 'file'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect({ name, status: build.status, out: build.stdout, err: build.stderr }).toMatchObject({ status: 0 });
  return path.join(dir, '.workspace', 'bun');
}

describe('Bun outer stop without parallel: cancel: true (#595)', () => {
  test('http: aborts in-flight request on outer engine.signal while preserving timeout error text', async () => {
    const server = http.createServer((_req, _res) => {
      // Intentionally hang until client aborts.
    });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const port = server.address().port;
    const url = `http://127.0.0.1:${port}/hang`;

    try {
      const workDir = buildBunFlow(
        'bun-http-stop',
        [
          'main:',
          '  params:',
          '    - mode: abort',
          '  steps:',
          '    - pick:',
          '        switch:',
          '          - condition: e::v::mode === "abort"',
          '            steps:',
          '              - req:',
          '                  http:',
          `                    url: "${url}"`,
          '                    timeout: 5000',
          '              - d1:',
          '                  return: v::req',
          '          - condition: e::v::mode === "timeout"',
          '            steps:',
          '              - req2:',
          '                  http:',
          `                    url: "${url}"`,
          '                    timeout: 120',
          '              - d2:',
          '                  return: v::req2',
          '',
        ].join('\n')
      );
      const runner = path.join(workDir, '__run_595.mjs');
      fs.writeFileSync(
        runner,
        [
          "import Engine from './src/default/index.js';",
          'const mode = process.argv[2];',
          'const ac = new AbortController();',
          'if (mode === "abort") setTimeout(() => ac.abort(), 50);',
          'const t0 = Date.now();',
          'let res;',
          'try {',
          '  const v = await new Engine(mode === "abort" ? { signal: ac.signal } : {}).run({ mode });',
          '  res = { ok: true, v };',
          '} catch (e) {',
          '  res = { ok: false, code: e?.code ?? null, message: e?.message ?? String(e) };',
          '}',
          'console.log(JSON.stringify({ ms: Date.now() - t0, res }));',
          'process.exit(0);',
        ].join('\n'),
        'utf8'
      );

      const aborted = spawnSync(process.execPath, [runner, 'abort'], { cwd: workDir, encoding: 'utf8', timeout: 10_000 });
      expect(aborted.status, `${aborted.stdout}\n${aborted.stderr}`).toBe(0);
      const abortedData = JSON.parse(aborted.stdout.trim().split('\n').pop());
      expect(abortedData.res).toEqual({ ok: false, code: 'RUN_STOPPED', message: 'The run was stopped.' });
      expect(abortedData.ms).toBeLessThan(1500);

      const timedOut = spawnSync(process.execPath, [runner, 'timeout'], { cwd: workDir, encoding: 'utf8', timeout: 10_000 });
      expect(timedOut.status, `${timedOut.stdout}\n${timedOut.stderr}`).toBe(0);
      const timedOutData = JSON.parse(timedOut.stdout.trim().split('\n').pop());
      expect(timedOutData.res.ok).toBe(false);
      expect(timedOutData.res.message).toBe(`HTTP request timeout after 120ms: ${url}`);
    } finally {
      server.close();
    }
  }, 60_000);
});
