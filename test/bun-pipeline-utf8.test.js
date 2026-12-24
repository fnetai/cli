import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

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
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

/**
 * Run a CLI command and feed `payloadBuf` into stdin in chunks (including tiny prime-sized
 * slices to deterministically split 2-, 3-, and 4-byte UTF-8 sequences across chunk boundaries).
 */
function runPipedChunked(cmd, args, payloadBuf, { cwd, env, chunkSize = 0 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    if (!chunkSize) {
      child.stdin.end(payloadBuf);
      return;
    }

    let offset = 0;
    const writeNext = () => {
      while (offset < payloadBuf.length) {
        const end = Math.min(offset + chunkSize, payloadBuf.length);
        const ok = child.stdin.write(payloadBuf.subarray(offset, end));
        offset = end;
        if (!ok) {
          child.stdin.once('drain', writeNext);
          return;
        }
        // Yield briefly on small payloads so the OS pipe delivers separate chunks.
        if (payloadBuf.length <= 200_000 && offset < payloadBuf.length && (offset / chunkSize) % 64 === 0) {
          setImmediate(writeNext);
          return;
        }
      }
      child.stdin.end();
    };
    writeNext();
  });
}

describe('Bun pipeline full-mode multibyte UTF-8 input (#318)', () => {
  // Mix of 2-byte (Turkish/Latin), 3-byte (CJK), and 4-byte (emoji) UTF-8 code points (~140 KB).
  const unit = 'Türkiye ğşüöçİ 日本語テスト 한국어 🚀🎉🧪 café ';
  const largeText = unit.repeat(2500); // > 140 KB UTF-8

  test('Bun node CLI preserves multibyte UTF-8 across chunk boundaries in --pipeline-mode full (json and text)', async () => {
    const dir = makeTempDir('fnet-318-node-', {
      'fnode.yml': `name: pipe-utf8-node
features:
  s::runtime.type: bun
  s::cli.pipeline.enabled: true
`,
      'src/index.js': `export default async function (input) {
  const s = typeof input?.text === 'string' ? input.text : (typeof input?.data === 'string' ? input.data : '');
  const fffd = (s.match(/\\uFFFD/g) || []).length;
  return { length: s.length, fffd, text: s };
}
`,
    });

    const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
    const rBuild = spawnSync('bun', [FNODE_CLI, 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rBuild.status, err: rBuild.stderr }).toMatchObject({ status: 0 });

    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');

    // 1. Large JSON payload through pipe (140+ KB, naturally spans multiple OS pipe buffers)
    const jsonBuf = Buffer.from(JSON.stringify({ text: largeText }), 'utf8');
    expect(jsonBuf.length).toBeGreaterThan(100_000);
    const rJson = await runPipedChunked('bun', [cliEntry, '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], jsonBuf, {
      cwd: dir,
      env,
    });
    expect({ code: rJson.code, err: rJson.stderr }).toMatchObject({ code: 0 });
    const parsedJson = JSON.parse(rJson.stdout);
    expect(parsedJson.fffd).toBe(0);
    expect(parsedJson.length).toBe(largeText.length);
    expect(parsedJson.text).toBe(largeText);

    // 2. Deterministically split multibyte UTF-8 with prime 13-byte writes in JSON mode
    const smallMultibyte = unit.repeat(40);
    const smallJsonBuf = Buffer.from(JSON.stringify({ text: smallMultibyte }), 'utf8');
    const rSplit = await runPipedChunked('bun', [cliEntry, '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], smallJsonBuf, {
      cwd: dir,
      env,
      chunkSize: 13,
    });
    expect({ code: rSplit.code, err: rSplit.stderr }).toMatchObject({ code: 0 });
    const parsedSplit = JSON.parse(rSplit.stdout);
    expect(parsedSplit.fffd).toBe(0);
    expect(parsedSplit.text).toBe(smallMultibyte);

    // 3. Full-mode text format with large multibyte UTF-8
    const textBuf = Buffer.from(largeText, 'utf8');
    const rText = await runPipedChunked(
      'bun',
      [cliEntry, '--cli-mode', 'pipeline', '--pipeline-mode', 'full', '--pipeline-format', 'text'],
      textBuf,
      { cwd: dir, env },
    );
    expect({ code: rText.code, err: rText.stderr }).toMatchObject({ code: 0 });
    expect(rText.stdout).toContain('fffd: 0');
    expect(rText.stdout).toContain(`length: ${largeText.length}`);
    expect(rText.stdout).not.toContain('\uFFFD');
  }, 120_000);

  test('Bun flow CLI preserves multibyte UTF-8 across chunk boundaries in --pipeline-mode full', async () => {
    const dir = makeTempDir('fnet-318-flow-', {
      'fnet.yml': `name: pipe-utf8-flow
features:
  print_steps: false
  s::runtime.type: bun
  s::cli.pipeline.enabled: true
`,
      'fnet/flows.yaml': `main:
  params:
    - text: ""
  steps:
    - check:
        return:
          length: e::v.text.length
          fffd: e::(v.text.match(/\\uFFFD/g) || []).length
          text: v::text
`,
    });

    const env = { ...process.env, NO_COLOR: '1', BUN_INSTALL_CACHE_DIR };
    const rBuild = spawnSync('bun', [FNET_CLI, 'build'], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rBuild.status, err: rBuild.stderr }).toMatchObject({ status: 0 });

    const cliEntry = path.join(dir, '.workspace', 'bun', 'dist', 'cli', 'esm', 'index.js');
    const jsonBuf = Buffer.from(JSON.stringify({ text: largeText }), 'utf8');
    const rFlow = await runPipedChunked('bun', [cliEntry, '--cli-mode', 'pipeline', '--pipeline-mode', 'full'], jsonBuf, {
      cwd: dir,
      env,
      chunkSize: 4099, // prime chunk size guaranteed to split multibyte UTF-8 sequences
    });
    expect({ code: rFlow.code, err: rFlow.stderr }).toMatchObject({ code: 0 });
    const parsed = JSON.parse(rFlow.stdout);
    expect(parsed.fffd).toBe(0);
    expect(parsed.length).toBe(largeText.length);
    expect(parsed.text).toBe(largeText);
  }, 120_000);
});
