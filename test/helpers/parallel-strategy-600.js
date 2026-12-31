import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');

export function buildFlow(flowsYaml, runtime = 'bun', mode = 'file', extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fnet-600-${runtime}-`));
  fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: par-strategy-600\nfeatures:\n  runtime:\n    type: ${runtime}\n  cli:\n    enabled: true\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), flowsYaml, 'utf8');
  const res = spawnSync(process.execPath, [FNET_CLI, 'build', ...(mode ? ['--mode', mode] : [])], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    timeout: 120_000,
  });
  return { dir, res, out: `${res.stdout}\n${res.stderr}` };
}
