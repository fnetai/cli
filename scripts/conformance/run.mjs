#!/usr/bin/env bun
/**
 * Runtime-agnostic conformance corpus runner (fnetai/cli#451).
 *
 * Usage:
 *   bun scripts/conformance/run.mjs --runtime bun|rust [--area <area>] [--case <area/case>] [--update] [--keep-temp]
 *
 * Rules:
 * - Goldens are recorded ONLY from `--runtime bun --update` and checked into `conformance/<area>/<case>/golden/`.
 * - Every other runtime must reproduce the raw bytes identically unless an explicit, reviewed entry
 *   exists in `conformance/deviations.yml` (stale deviations fail the run).
 * - Each case builds once into an isolated temp directory (sharing one temp CARGO_TARGET_DIR for Rust).
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { loadDeviations, evaluateStream } from './deviations.mjs';
import { formatBufferDiff } from './diff.mjs';
import { startLocalRegistry } from '../process-corpus/local-registry.mjs';
import { assertBuiltFlowLocalPackages, assertNotNpmCache } from '../process-corpus/assert-local-packages.mjs';
import { cliCommand, getCliBinDir } from '../../test/helpers/cli-bin.js';

const ROOT = path.resolve(import.meta.dir, '..', '..');
const CONFORMANCE_DIR = path.join(ROOT, 'conformance');
const FNODE_CLI = path.join(ROOT, 'src', 'fnode-cli', 'index.js');
const FNET_CLI = path.join(ROOT, 'src', 'fnet-cli', 'index.js');
const EXE_EXT = process.platform === 'win32' ? '.exe' : '';
const BUN_INSTALL_CACHE_DIR =
  process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), '.bun', 'install', 'cache');

function parseCliFlags(argv) {
  const opts = {
    runtime: '',
    areas: [],
    cases: [],
    update: false,
    keepTemp: false,
    localEndTree: '',
    localShellFlow: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runtime' && argv[i + 1]) {
      opts.runtime = argv[++i];
    } else if (a.startsWith('--runtime=')) {
      opts.runtime = a.slice('--runtime='.length);
    } else if (a === '--area' && argv[i + 1]) {
      opts.areas.push(argv[++i]);
    } else if (a.startsWith('--area=')) {
      opts.areas.push(a.slice('--area='.length));
    } else if (a === '--case' && argv[i + 1]) {
      opts.cases.push(argv[++i]);
    } else if (a.startsWith('--case=')) {
      opts.cases.push(a.slice('--case='.length));
    } else if (a === '--local-end-tree' && argv[i + 1]) {
      opts.localEndTree = path.resolve(argv[++i]);
    } else if (a.startsWith('--local-end-tree=')) {
      opts.localEndTree = path.resolve(a.slice('--local-end-tree='.length));
    } else if (a === '--local-shell-flow' && argv[i + 1]) {
      opts.localShellFlow = path.resolve(argv[++i]);
    } else if (a.startsWith('--local-shell-flow=')) {
      opts.localShellFlow = path.resolve(a.slice('--local-shell-flow='.length));
    } else if (a === '--update') {
      opts.update = true;
    } else if (a === '--keep-temp') {
      opts.keepTemp = true;
    } else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: bun scripts/conformance/run.mjs --runtime bun|rust [--area <area>] [--case <area/case>] [--local-end-tree <dir> --local-shell-flow <dir>] [--update] [--keep-temp]',
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  if (!opts.runtime) {
    console.error('Error: --runtime <bun|rust> is required');
    process.exit(1);
  }
  if (opts.update && opts.runtime !== 'bun') {
    console.error('Error: --update is only allowed with --runtime bun (Bun is the canonical golden source)');
    process.exit(1);
  }
  return opts;
}

function discoverCases(conformanceDir, { areas = [], cases = [] } = {}) {
  if (!fs.existsSync(conformanceDir)) return [];
  const found = [];
  const areaEntries = fs.readdirSync(conformanceDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const area of areaEntries) {
    if (areas.length > 0 && !areas.includes(area)) continue;
    const areaDir = path.join(conformanceDir, area);
    const caseEntries = fs.readdirSync(areaDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const caseName of caseEntries) {
      const slug = `${area}/${caseName}`;
      if (cases.length > 0 && !cases.includes(slug)) continue;
      const caseDir = path.join(areaDir, caseName);
      const caseFile = path.join(caseDir, 'case.yml');
      if (!fs.existsSync(caseFile)) continue;
      const meta = Bun.YAML.parse(fs.readFileSync(caseFile, 'utf8'));
      found.push({ area, name: caseName, slug, dir: caseDir, meta });
    }
  }
  return found;
}

function makeScrubbedEnv(fakeHome, cargoTargetDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    TMPDIR: os.tmpdir(),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    TZ: 'UTC',
    LC_ALL: 'C',
    LANG: 'C',
    NO_COLOR: '1',
    BUN_INSTALL_CACHE_DIR,
    CARGO_HOME: process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'),
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'),
    CARGO_TARGET_DIR: cargoTargetDir,
    ...extra,
  };
  if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return env;
}

function injectRuntimeIntoManifest(manifestText, { runtime, validateInput = false }) {
  const doc = Bun.YAML.parse(manifestText);
  if (!doc || typeof doc !== 'object') {
    throw new Error('Case manifest must be a YAML mapping');
  }
  doc.features = doc.features && typeof doc.features === 'object' ? doc.features : {};
  const rt = doc.features.runtime && typeof doc.features.runtime === 'object' ? { ...doc.features.runtime } : {};
  rt.type = runtime;
  if (runtime === 'rust' && validateInput) {
    rt.validate_input = true;
  }
  doc.features.runtime = rt;
  return Bun.YAML.stringify(doc, null, 2);
}

function prepareProjectDir({ caseEntry, runtime, destDir }) {
  const projectSrc = path.join(caseEntry.dir, 'project');
  const kind = caseEntry.meta.kind;
  if (kind !== 'fnode' && kind !== 'fnet') {
    throw new Error(`${caseEntry.slug}: kind must be "fnode" or "fnet"`);
  }

  fs.mkdirSync(destDir, { recursive: true });

  const manifestName = kind === 'fnode'
    ? (fs.existsSync(path.join(projectSrc, 'fnode.yml')) ? 'fnode.yml' : 'fnode.yaml')
    : (fs.existsSync(path.join(projectSrc, 'fnet.yml')) ? 'fnet.yml' : 'fnet.yaml');
  const manifestSrc = path.join(projectSrc, manifestName);
  if (!fs.existsSync(manifestSrc)) {
    throw new Error(`${caseEntry.slug}: missing project/${manifestName}`);
  }
  const renderedManifest = injectRuntimeIntoManifest(fs.readFileSync(manifestSrc, 'utf8'), {
    runtime,
    validateInput: Boolean(caseEntry.meta.validate_input),
  });
  fs.writeFileSync(path.join(destDir, manifestName), renderedManifest, 'utf8');

  if (kind === 'fnode') {
    const rtSrcDir = path.join(projectSrc, 'src', runtime);
    if (!fs.existsSync(rtSrcDir)) {
      throw new Error(`${caseEntry.slug}: missing per-runtime Core source project/src/${runtime}/`);
    }
    fs.cpSync(rtSrcDir, path.join(destDir, 'src'), { recursive: true });
    const fnetSrcDir = path.join(projectSrc, 'fnet');
    if (fs.existsSync(fnetSrcDir)) {
      fs.cpSync(fnetSrcDir, path.join(destDir, 'fnet'), { recursive: true });
    }
  } else {
    const fnetSrcDir = path.join(projectSrc, 'fnet');
    if (!fs.existsSync(fnetSrcDir)) {
      throw new Error(`${caseEntry.slug}: missing portable flow directory project/fnet/`);
    }
    fs.cpSync(fnetSrcDir, path.join(destDir, 'fnet'), { recursive: true });
    // Copy any optional runtime-specific helper sources if present
    const rtSrcDir = path.join(projectSrc, 'src', runtime);
    if (fs.existsSync(rtSrcDir)) {
      fs.cpSync(rtSrcDir, path.join(destDir, 'src'), { recursive: true });
    }
  }

  const parsedManifest = Bun.YAML.parse(renderedManifest);
  return { kind, projectName: parsedManifest.name };
}

function runCommandAsync(cmd, args, { cwd, env, stdinBuf = null, chunkSize = 0, timeoutMs = 30_000, expectTimeout = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      if (expectTimeout) {
        resolve({
          exitCode: 124,
          signal: null,
          stdout: Buffer.from('TIMEOUT\n', 'utf8'),
          stderr: Buffer.alloc(0),
        });
      } else {
        reject(new Error(`Timed out after ${timeoutMs}ms running ${cmd} ${args.join(' ')}`));
      }
    }, timeoutMs);

    const outChunks = [];
    const errChunks = [];
    // Fast-exiting binaries (e.g. invalid-flag rejection) may close stdin before we finish writing.
    child.stdin.on('error', () => {});
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (signal ? 128 : 1),
        signal,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
      });
    });

    if (stdinBuf === null) {
      child.stdin.end();
      return;
    }
    if (!chunkSize) {
      child.stdin.end(stdinBuf);
      return;
    }

    let offset = 0;
    const writeNext = () => {
      while (offset < stdinBuf.length) {
        const end = Math.min(offset + chunkSize, stdinBuf.length);
        const ok = child.stdin.write(stdinBuf.subarray(offset, end));
        offset = end;
        if (!ok) {
          child.stdin.once('drain', writeNext);
          return;
        }
        if (offset < stdinBuf.length) {
          setImmediate(writeNext);
          return;
        }
      }
      child.stdin.end();
    };
    writeNext();
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function stopServerProcess(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const closed = new Promise((r) => proc.once('close', r));
  try { proc.kill('SIGTERM'); } catch {}
  await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill('SIGKILL'); } catch {}
    await closed;
  }
}

async function waitForHttpServerReady({ port, readyPath = '/', readyMethod = 'OPTIONS', proc, timeoutMs = 15_000 }) {
  const url = `http://127.0.0.1:${port}${readyPath}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`HTTP server exited early (code=${proc.exitCode}, signal=${proc.signalCode}) before becoming ready`);
    }
    try {
      const resp = await fetch(url, { method: readyMethod, signal: AbortSignal.timeout(1000) });
      if (resp.status >= 200 && resp.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for HTTP server at ${url}`);
}

async function runHttpTranscript({ built, adapter, runSpec, caseDir, cwd, env }) {
  const port = await getFreePort();
  const rawArgv = Array.isArray(runSpec.argv) ? runSpec.argv.map(String) : [];
  let hasPortPlaceholder = false;
  const expandedArgv = rawArgv.map((a) => {
    if (a.includes('${PORT}')) {
      hasPortPlaceholder = true;
      return a.replaceAll('${PORT}', String(port));
    }
    return a;
  });
  if (!hasPortPlaceholder) {
    expandedArgv.push('--cli-host', '127.0.0.1', '--cli-port', String(port));
  }

  const cmdArgs = adapter.invokeArgs(built, expandedArgv);
  const proc = spawn(built.cmd, cmdArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const srvOutChunks = [];
  const srvErrChunks = [];
  proc.stdout.on('data', (c) => srvOutChunks.push(c));
  proc.stderr.on('data', (c) => srvErrChunks.push(c));

  try {
    await waitForHttpServerReady({
      port,
      readyPath: runSpec.ready_path || '/',
      readyMethod: runSpec.ready_method || 'OPTIONS',
      proc,
      timeoutMs: Number(runSpec.ready_timeout_ms || 15_000),
    });

    const reqList = Array.isArray(runSpec.requests)
      ? runSpec.requests
      : runSpec.request
        ? [runSpec.request]
        : [];
    const includeHeaders = Array.isArray(runSpec.include_headers)
      ? runSpec.include_headers.map((h) => String(h).toLowerCase())
      : [];

    const transcripts = [];
    for (const req of reqList) {
      const method = String(req.method || 'POST').toUpperCase();
      const reqPath = String(req.path || '/');
      const headers = req.headers && typeof req.headers === 'object' ? { ...req.headers } : {};
      let body;
      if (req.body_file) {
        body = fs.readFileSync(path.join(caseDir, req.body_file));
      } else if (typeof req.body === 'string') {
        body = req.body;
      }
      const fetchOpts = {
        method,
        headers,
        signal: AbortSignal.timeout(Number(req.timeout_ms || 10_000)),
      };
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
        fetchOpts.body = body;
      }
      const resp = await fetch(`http://127.0.0.1:${port}${reqPath}`, fetchOpts);
      const rawBody = await resp.text();
      const contentType = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const entry = { status: resp.status, contentType, body: rawBody };
      if (includeHeaders.length > 0) {
        entry.headers = {};
        for (const h of includeHeaders) {
          entry.headers[h] = resp.headers.get(h) ?? null;
        }
      }
      transcripts.push(entry);
    }

    const payload = Array.isArray(runSpec.requests) ? transcripts : transcripts[0] ?? null;
    return {
      exitCode: 0,
      signal: null,
      stdout: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
      stderr: Buffer.alloc(0),
    };
  } catch (err) {
    const srvOut = Buffer.concat(srvOutChunks).toString('utf8');
    const srvErr = Buffer.concat(srvErrChunks).toString('utf8');
    throw new Error(`${err.message}\n--- server stdout ---\n${srvOut}\n--- server stderr ---\n${srvErr}`);
  } finally {
    await stopServerProcess(proc);
  }
}

function writeStagedFiles(baseDir, filesMap) {
  if (!filesMap || typeof filesMap !== 'object') return;
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = path.resolve(baseDir, rel);
    if (!full.startsWith(path.resolve(baseDir) + path.sep)) {
      throw new Error(`Staged file path escapes root: ${rel}`);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(content), 'utf8');
  }
}

async function runBuildCheck({ kind, buildDir, env, runSpec }) {
  const cli = kind === 'fnode' ? FNODE_CLI : FNET_CLI;
  const buildMode = String(runSpec.build_mode || 'file');
  const { cmd, args } = cliCommand(kind, cli, ['build', '--mode', buildMode], { bunPath: 'bun' });
  const res = await runCommandAsync(cmd, args, {
    cwd: buildDir,
    env,
    timeoutMs: Number(runSpec.timeout_ms || 60_000),
  });
  const payload = {
    ok: res.exitCode === 0,
    status: res.exitCode,
    stderr: res.stderr.toString('utf8'),
  };
  return {
    exitCode: 0,
    signal: null,
    stdout: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
    stderr: Buffer.alloc(0),
  };
}

function startHttpFixtureServer(routes) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const urlObj = new URL(req.url, 'http://127.0.0.1');
        const spec = routes[urlObj.pathname];
        if (!spec) {
          res.writeHead(404, 'Not Found', { 'content-type': 'text/plain' });
          res.end('Not Found');
          return;
        }
        if (typeof spec.raw_response === 'string') {
          req.socket.end(spec.raw_response);
          return;
        }
        if (spec.redirect_countdown === true) {
          const n = Number(urlObj.searchParams.get('n') || '0');
          if (n > 0) {
            res.writeHead(302, 'Found', { location: `${urlObj.pathname}?n=${n - 1}` });
            res.end();
          } else {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ hops_left: 0 }));
          }
          return;
        }
        const finish = () => {
          if (res.writableEnded) return;
          const status = Number(spec.status ?? 200);
          const statusText = typeof spec.status_text === 'string' ? spec.status_text : undefined;
          const headers = {};
          if (spec.content_type) headers['content-type'] = String(spec.content_type);
          if (spec.headers && typeof spec.headers === 'object') {
            for (const [k, v] of Object.entries(spec.headers)) {
              headers[k] = String(v);
            }
          }
          let body = typeof spec.body_base64 === 'string'
            ? Buffer.from(spec.body_base64, 'base64')
            : (typeof spec.body === 'string' ? spec.body : '');
          if (spec.echo === true) {
            if (!headers['content-type']) headers['content-type'] = 'application/json; charset=utf-8';
            const pickedHeaders = {};
            const echoHeaders = Array.isArray(spec.echo_headers)
              ? spec.echo_headers.map((h) => String(h).toLowerCase())
              : ['content-type', 'x-test'];
            for (const h of echoHeaders) {
              pickedHeaders[h] = req.headers[h] ?? null;
            }
            body = JSON.stringify({
              method: req.method,
              path: urlObj.pathname,
              query: urlObj.search,
              headers: pickedHeaders,
              body: rawBody,
            });
          }
          if (statusText !== undefined) {
            res.writeHead(status, statusText, headers);
          } else {
            res.writeHead(status, headers);
          }
          if (req.method === 'HEAD' || status === 204 || status === 304) {
            res.end();
            return;
          }
          const bodyDelayMs = Number(spec.body_delay_ms || 0);
          if (bodyDelayMs > 0) {
            res.flushHeaders();
            setTimeout(() => {
              if (!res.writableEnded) res.end(body);
            }, bodyDelayMs);
            return;
          }
          res.end(body);
        };
        const delayMs = Number(spec.delay_ms || 0);
        if (delayMs > 0) {
          setTimeout(finish, delayMs);
        } else {
          finish();
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

const RUNTIMES = {
  bun: {
    build({ kind, buildDir, env, localRegistry, slug }) {
      const cli = kind === 'fnode' ? FNODE_CLI : FNET_CLI;
      if (localRegistry && getCliBinDir()) {
        throw new Error('FNET_TEST_CLI_BIN_DIR cannot be combined with localRegistry (--preload).');
      }
      const { cmd, args } = localRegistry
        ? { cmd: 'bun', args: ['--preload', localRegistry.preloadPath, cli, 'build'] }
        : cliCommand(kind, cli, ['build'], { bunPath: 'bun' });
      const res = spawnSync(cmd, args, {
        cwd: buildDir,
        env,
        encoding: 'utf8',
        timeout: 120_000,
      });
      if (res.status !== 0) {
        throw new Error(`bun build failed (status=${res.status}):\n${res.stdout}\n${res.stderr}`);
      }
      const wsDir = path.join(buildDir, '.workspace', 'bun');
      const sfPkg = path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'package.json');
      const etCandidates = [
        path.join(wsDir, 'node_modules', '@fnet', 'end-tree', 'package.json'),
        path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'node_modules', '@fnet', 'end-tree', 'package.json'),
      ];
      const sfVer = fs.existsSync(sfPkg) ? JSON.parse(fs.readFileSync(sfPkg, 'utf8')).version : null;
      const etPkg = etCandidates.find((p) => fs.existsSync(p));
      const etVer = etPkg ? JSON.parse(fs.readFileSync(etPkg, 'utf8')).version : null;
      if (sfVer || etVer) {
        console.log(`  [${slug}] packages: @fnet/shell-flow@${sfVer ?? 'none'}, @fnet/end-tree@${etVer ?? 'none'}`);
      }
      if (localRegistry) {
        assertBuiltFlowLocalPackages(wsDir, {
          expectedEndTree: localRegistry.endTreeVersion,
          expectedShellFlow: localRegistry.shellFlowVersion,
          label: slug,
        });
      }
      return {
        cmd: 'bun',
        entry: path.join(wsDir, 'dist', 'cli', 'esm', 'index.js'),
        buildDir,
      };
    },
    invokeArgs(built, argv) {
      // `bun <script> -- ...` strips a leading `--`, so prepend one `--` when the run's
      // argv itself begins with `--` to match compiled binaries.
      if (argv[0] === '--') {
        return [built.entry, '--', ...argv];
      }
      return [built.entry, ...argv];
    },
  },
  rust: {
    build({ kind, projectName, buildDir, env }) {
      const cli = kind === 'fnode' ? FNODE_CLI : FNET_CLI;
      const { cmd, args } = cliCommand(kind, cli, ['build', '--dev'], { bunPath: 'bun' });
      const res = spawnSync(cmd, args, {
        cwd: buildDir,
        env: { ...env, RUSTFLAGS: '-D warnings' },
        encoding: 'utf8',
        timeout: 240_000,
      });
      if (res.status !== 0) {
        throw new Error(`rust build failed (status=${res.status}):\n${res.stdout}\n${res.stderr}`);
      }
      return {
        cmd: path.join(buildDir, '.workspace', 'rust', '.bin', `${projectName}${EXE_EXT}`),
        entry: null,
        buildDir,
      };
    },
    invokeArgs(_built, argv) {
      return [...argv];
    },
  },
};

async function main() {
  const tStart = performance.now();
  const opts = parseCliFlags(process.argv.slice(2));
  const adapter = RUNTIMES[opts.runtime];
  if (!adapter) {
    console.error(`Error: unsupported runtime "${opts.runtime}". Supported: ${Object.keys(RUNTIMES).join(', ')}`);
    process.exit(1);
  }

  const { entries: allDeviations, byKey: deviationsByKey } = loadDeviations(CONFORMANCE_DIR);
  const allCases = discoverCases(CONFORMANCE_DIR);
  const selectedCases = discoverCases(CONFORMANCE_DIR, { areas: opts.areas, cases: opts.cases });

  if (selectedCases.length === 0) {
    console.error('Error: no conformance cases matched the filter.');
    process.exit(1);
  }

  // Validate that every deviation entry targets a real `<area>/<case>/<run-id>` in the corpus.
  const allTargets = new Set();
  for (const c of allCases) {
    for (const r of c.meta.runs || []) {
      allTargets.add(`${c.slug}/${r.id}`);
    }
  }
  for (const d of allDeviations) {
    if (!allTargets.has(d.target)) {
      console.error(`Error: conformance/deviations.yml references unknown target "${d.target}"`);
      process.exit(1);
    }
  }

  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `fnet-conformance-${opts.runtime}-`)));
  const fakeHome = path.join(tmpRoot, 'home');
  const cargoTargetDir = path.join(tmpRoot, 'cargo-target');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(cargoTargetDir, { recursive: true });

  if (Boolean(opts.localEndTree) !== Boolean(opts.localShellFlow)) {
    console.error('Error: pass BOTH --local-end-tree and --local-shell-flow together (refusing to silently fall back to npm for one of them).');
    process.exit(1);
  }
  let localRegistry = null;
  let passed = 0;
  let failed = 0;
  let deviatedCount = 0;
  const failures = [];

  try {
    if (opts.localEndTree && opts.localShellFlow) {
      assertNotNpmCache('@fnet/end-tree', FNET_CLI);
      assertNotNpmCache('@fnet/shell-flow', FNET_CLI);
      localRegistry = await startLocalRegistry({
        endTreeDir: opts.localEndTree,
        shellFlowDir: opts.localShellFlow,
      });
      localRegistry.cacheDir = path.join(tmpRoot, 'bun-cache');
      fs.mkdirSync(localRegistry.cacheDir, { recursive: true });
      console.log(`Local registry active at ${localRegistry.url} (@fnet/end-tree@${localRegistry.endTreeVersion}, @fnet/shell-flow@${localRegistry.shellFlowVersion})`);
    } else if (opts.runtime === 'bun') {
      console.log('Registry: default npm (no --local-end-tree / --local-shell-flow; using published package versions)');
    }

    for (const caseEntry of selectedCases) {
      const caseStart = performance.now();
      const buildDir = path.join(tmpRoot, 'cases', caseEntry.area, caseEntry.name);
      const { kind, projectName } = prepareProjectDir({
        caseEntry,
        runtime: opts.runtime,
        destDir: buildDir,
      });

      const rawBaseEnv = makeScrubbedEnv(fakeHome, cargoTargetDir);
      const baseEnv = localRegistry
        ? localRegistry.envFor(rawBaseEnv, fakeHome, localRegistry.cacheDir)
        : rawBaseEnv;
      const runs = caseEntry.meta.runs || [];
      const needsFullBuild = runs.some((r) => (r.mode || 'cli') !== 'build');
      const built = needsFullBuild
        ? adapter.build({ kind, projectName, buildDir, env: baseEnv, localRegistry, slug: caseEntry.slug })
        : null;
      const buildMs = Math.round(performance.now() - caseStart);

      const goldenDir = path.join(caseEntry.dir, 'golden');
      if (opts.update) {
        fs.mkdirSync(goldenDir, { recursive: true });
      }

      const fixtureServer = caseEntry.meta.http_fixture
        ? await startHttpFixtureServer(caseEntry.meta.http_fixture)
        : null;
      const closedPortUrl = caseEntry.meta.http_fixture
        ? `http://127.0.0.1:${await getFreePort()}`
        : null;

      try {
      for (const runSpec of runs) {
        const target = `${caseEntry.slug}/${runSpec.id}`;
        const mode = runSpec.mode || 'cli';
        if (mode !== 'cli' && mode !== 'http' && mode !== 'build') {
          throw new Error(`${target}: unsupported mode "${mode}" (expected "cli", "http", or "build")`);
        }

        let runHome = fakeHome;
        let runCwd = buildDir;
        if (runSpec.home_files || runSpec.cwd_files || runSpec.cwd_subdir) {
          const runIsolationDir = path.join(tmpRoot, 'runs', caseEntry.area, caseEntry.name, runSpec.id);
          if (runSpec.home_files) {
            runHome = path.join(runIsolationDir, 'home');
            fs.mkdirSync(runHome, { recursive: true });
            writeStagedFiles(runHome, runSpec.home_files);
          }
          if (runSpec.cwd_files || runSpec.cwd_subdir) {
            const cwdBase = path.join(runIsolationDir, 'cwd');
            fs.mkdirSync(cwdBase, { recursive: true });
            writeStagedFiles(cwdBase, runSpec.cwd_files);
            runCwd = runSpec.cwd_subdir ? path.join(cwdBase, String(runSpec.cwd_subdir)) : cwdBase;
            fs.mkdirSync(runCwd, { recursive: true });
          }
        }

        const expandFixture = (val) => {
          let s = String(val);
          if (fixtureServer) s = s.replaceAll('${FIXTURE_URL}', fixtureServer.baseUrl);
          if (closedPortUrl) s = s.replaceAll('${CLOSED_PORT_URL}', closedPortUrl);
          return s;
        };
        const expandedEnv = {};
        for (const [k, v] of Object.entries(runSpec.env || {})) {
          expandedEnv[k] = expandFixture(v);
        }
        const runEnv = makeScrubbedEnv(runHome, cargoTargetDir, expandedEnv);
        let result;
        if (mode === 'build') {
          result = await runBuildCheck({
            kind,
            buildDir,
            env: runEnv,
            runSpec,
          });
        } else if (mode === 'http') {
          result = await runHttpTranscript({
            built,
            adapter,
            runSpec,
            caseDir: caseEntry.dir,
            cwd: runCwd,
            env: runEnv,
          });
        } else {
          const argv = Array.isArray(runSpec.argv) ? runSpec.argv.map(expandFixture) : [];
          let stdinBuf = null;
          if (runSpec.stdin_file) {
            stdinBuf = fs.readFileSync(path.join(caseEntry.dir, runSpec.stdin_file));
          } else if (typeof runSpec.stdin === 'string') {
            stdinBuf = Buffer.from(expandFixture(runSpec.stdin), 'utf8');
          }

          const cmdArgs = adapter.invokeArgs(built, argv);
          result = await runCommandAsync(built.cmd, cmdArgs, {
            cwd: runCwd,
            env: runEnv,
            stdinBuf,
            chunkSize: Number(runSpec.chunk_size || 0),
            timeoutMs: Number(runSpec.timeout_ms || 30_000),
            expectTimeout: Boolean(runSpec.expect_timeout),
          });
        }

        const stdoutPath = path.join(goldenDir, `${runSpec.id}.stdout`);
        const stderrPath = path.join(goldenDir, `${runSpec.id}.stderr`);
        const exitPath = path.join(goldenDir, `${runSpec.id}.exit`);

        if (opts.update) {
          fs.writeFileSync(stdoutPath, result.stdout);
          fs.writeFileSync(stderrPath, result.stderr);
          fs.writeFileSync(exitPath, `${result.exitCode}\n`, 'utf8');
          console.log(`  UPDATED ${target} (exit=${result.exitCode}, stdout=${result.stdout.length}B, stderr=${result.stderr.length}B)`);
          passed++;
          continue;
        }

        if (!fs.existsSync(stdoutPath) || !fs.existsSync(stderrPath) || !fs.existsSync(exitPath)) {
          failed++;
          failures.push(`FAIL ${target}: missing golden files in ${path.relative(ROOT, goldenDir)} (run with --runtime bun --update)`);
          continue;
        }

        const expectedExit = Number(fs.readFileSync(exitPath, 'utf8').trim());
        const expectedStdout = fs.readFileSync(stdoutPath);
        const expectedStderr = fs.readFileSync(stderrPath);

        const runErrors = [];
        let runDeviated = false;

        if (result.exitCode !== expectedExit) {
          runErrors.push(`  [exit] expected ${expectedExit}, actual ${result.exitCode}`);
        }

        const outDev = deviationsByKey.get(`${target}::${opts.runtime}::stdout`);
        const outEval = evaluateStream({
          target,
          runtime: opts.runtime,
          stream: 'stdout',
          canonicalBuf: expectedStdout,
          actualBuf: result.stdout,
          deviation: outDev,
        });
        if (outEval.deviated) runDeviated = true;
        if (!outEval.ok) {
          runErrors.push(
            outEval.message || formatBufferDiff('stdout', outEval.expectedBuf, outEval.actualForDiff || result.stdout),
          );
        }

        const errDev = deviationsByKey.get(`${target}::${opts.runtime}::stderr`);
        const errEval = evaluateStream({
          target,
          runtime: opts.runtime,
          stream: 'stderr',
          canonicalBuf: expectedStderr,
          actualBuf: result.stderr,
          deviation: errDev,
        });
        if (errEval.deviated) runDeviated = true;
        if (!errEval.ok) {
          runErrors.push(
            errEval.message || formatBufferDiff('stderr', errEval.expectedBuf, errEval.actualForDiff || result.stderr),
          );
        }

        if (runErrors.length > 0) {
          failed++;
          failures.push(`FAIL ${target} (${opts.runtime}):\n${runErrors.join('\n')}`);
          console.log(`  ✗ ${target}`);
        } else {
          passed++;
          if (runDeviated) deviatedCount++;
          const tag = runDeviated ? ' (deviation)' : '';
          console.log(`  ✓ ${target}${tag}`);
        }
      }

      console.log(`  [${caseEntry.slug}] build=${buildMs}ms`);
      } finally {
        if (fixtureServer) await fixtureServer.close();
      }
    }
  } finally {
    if (localRegistry) {
      try { await localRegistry.close(); } catch {}
    }
    if (opts.keepTemp) {
      console.log(`Kept temp directory: ${tmpRoot}`);
    } else {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  }

  const totalSec = ((performance.now() - tStart) / 1000).toFixed(2);
  if (failures.length > 0) {
    console.error('\n--- Conformance Failures ---');
    for (const msg of failures) console.error(msg);
  }
  console.log(
    `\nConformance (${opts.runtime}): ${passed} passed, ${failed} failed, ${deviatedCount} via deviations.yml (${selectedCases.length} cases, ${totalSec}s)`,
  );
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`Conformance runner error: ${err?.stack || err}`);
  process.exit(1);
});
