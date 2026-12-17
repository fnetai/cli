import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { computePythonCliMeta, assertSafePythonH11Pin, PYTHON_H11_VERSION } from '../src/builder/api/init-features/python.js';
import { mergePythonDependencies } from '../src/builder/common/python-requirements.js';
import deployToPypi from '../src/builder/deploy/pypi/index.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_CLI = path.join(REPO_ROOT, 'src', 'fnode-cli', 'index.js');
const NOTICE = 'listening on all interfaces; use --cli-host 127.0.0.1 or cli.host to restrict';

function findPython() {
  for (const bin of ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

const PYTHON_BIN = findPython();
const HAS_H11 = Boolean(
  PYTHON_BIN && spawnSync(PYTHON_BIN, ['-c', 'import h11'], { stdio: 'ignore' }).status === 0
);
const HAS_CONDA = spawnSync('conda', ['--version'], { stdio: 'ignore' }).status === 0;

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

function startPyServer(pythonBin, cliFile, wsSrc, args, { cwd, env = {}, readyRegex, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [cliFile, ...args], {
      cwd,
      env: { ...process.env, PYTHONPATH: wsSrc, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitInfo = null;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Timed out waiting for Python server startup. stdout=${stdout} stderr=${stderr}`));
      }
    }, timeoutMs);

    const checkReady = () => {
      const m = stdout.match(readyRegex);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        const port = Number(m[1]);
        setTimeout(() => {
          const stop = (sig = 'SIGTERM') => new Promise((res) => {
            if (exitInfo) return res({ ...exitInfo, stdout, stderr });
            child.once('exit', (code, signal) => res({ code, signal, stdout, stderr }));
            child.kill(sig);
            setTimeout(() => {
              if (!exitInfo) child.kill('SIGKILL');
            }, 2500).unref?.();
          });
          resolve({ port, child, stop, getLogs: () => ({ stdout, stderr }) });
        }, 100);
      }
    };

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
      checkReady();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Python server exited early (code=${code}, signal=${signal}): stdout=${stdout} stderr=${stderr}`));
      }
    });
  });
}

function rawTcpExchange(port, payload, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const chunks = [];
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString('latin1'));
    }, timeoutMs);
    sock.on('connect', () => {
      sock.write(payload);
    });
    sock.on('data', (d) => chunks.push(d));
    sock.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('latin1'));
    });
    sock.on('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('latin1'));
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) resolve(Buffer.concat(chunks).toString('latin1'));
      else reject(err);
    });
  });
}

function signHmac(secret, buf) {
  return `sha256=${crypto.createHmac('sha256', secret).update(buf).digest('hex')}`;
}

describe('Phase 6.2: Python --cli-mode http & webhook (h11==0.16.0, #274/#282/#288/#289)', () => {
  test('fnode create --runtime python writes s::cli.host: 127.0.0.1; h11==0.16.0 and code paths are strictly gated', async () => {
    const parent = makeTempDir('fnet-py62-create-');
    const r = spawnSync(
      process.execPath,
      [FNODE_CLI, 'create', '--name', 'py-srv', '--runtime', 'python', '--no-build', '--no-git'],
      { cwd: parent, encoding: 'utf8' }
    );
    expect(r.status).toBe(0);
    const yml = fs.readFileSync(path.join(parent, 'py-srv', 'fnode.yml'), 'utf8');
    expect(yml).toContain('s::runtime.type: python');
    expect(yml).toContain('s::runtime.typed_flags: true');
    expect(yml).toContain('s::runtime.validate_input: true');
    expect(yml).toContain('s::cli.host: 127.0.0.1');

    // No h11 when neither http nor webhook is enabled
    const none = computePythonCliMeta({ features: { runtime: { type: 'python' }, cli: { enabled: true } } });
    expect(none.httpServerEnabled).toBe(false);
    expect(none.requiredPackages).toEqual([]);

    // h11==0.16.0 added when http or webhook enabled, respecting user pin
    const httpOnly = computePythonCliMeta({
      name: 'demo-api',
      features: { runtime: { type: 'python' }, cli: { enabled: true, http: { enabled: true }, host: '127.0.0.1', port: 4100 } },
    });
    expect(httpOnly.httpEnabled).toBe(true);
    expect(httpOnly.webhookEnabled).toBe(false);
    expect(httpOnly.requiredPackages).toEqual([{ package: 'h11', version: PYTHON_H11_VERSION }]);
    expect(httpOnly.cliServes).toEqual({ port_env: 'DEMO_API_PORT', host_env: 'DEMO_API_HOST' });

    const userH11 = mergePythonDependencies([{ package: 'h11', version: '>=0.16,<1' }], [], httpOnly.requiredPackages);
    expect(userH11.setupDependencies.map((d) => d.requirement)).toEqual(['h11>=0.16,<1']);

    // Build-time validation of cli.port / cli.host when server mode is enabled (matches Bun & Rust)
    expect(() => computePythonCliMeta({
      name: 'bad-port',
      features: { runtime: { type: 'python' }, cli: { http: { enabled: true }, port: 'abc' } },
    })).toThrow(/cli\.port must be a port number/);
    expect(() => computePythonCliMeta({
      name: 'bad-host',
      features: { runtime: { type: 'python' }, cli: { webhook: { enabled: true }, host: '' } },
    })).toThrow(/cli\.host must be an address/);

    // Code gating & to-pyip setup.py pin checks
    const makePkg = async (cliFeatures) => {
      const dir = makeTempDir('fnet-py62-pypi-', {
        'src/default/index.py': 'def default(**kwargs):\n    return kwargs\n',
      });
      const res = await deployToPypi({
        atom: { doc: { name: 'py_srv_pkg', features: { runtime: { type: 'python' }, cli: { enabled: true, ...cliFeatures } } } },
        target: { version: '0.1.0', dryRun: true, params: { name: 'py_srv_pkg', package_name: 'py_srv_pkg' } },
        projectDir: dir,
        dependencies: [],
        context: { tags: [] },
        yamlTarget: { set: () => {} },
      });
      return {
        setupPy: fs.readFileSync(path.join(res.deployer.outDir, 'setup.py'), 'utf8'),
        cliPy: fs.readFileSync(path.join(res.deployer.outDir, 'py_srv_pkg', 'cli', 'index.py'), 'utf8'),
      };
    };

    const pkgOff = await makePkg({});
    expect(pkgOff.setupPy).not.toContain('h11');
    expect(pkgOff.cliPy).not.toContain('_handle_h11_connection');

    const pkgHttp = await makePkg({ http: { enabled: true } });
    expect(pkgHttp.setupPy).toContain(`"h11==${PYTHON_H11_VERSION}"`);
    expect(pkgHttp.cliPy).toContain('_run_http_server');
    expect(pkgHttp.cliPy).not.toContain('_run_webhook_server');

    const pkgWh = await makePkg({ webhook: { enabled: true } });
    expect(pkgWh.setupPy).toContain(`"h11==${PYTHON_H11_VERSION}"`);
    expect(pkgWh.cliPy).toContain('_run_webhook_server');
    expect(pkgWh.cliPy).not.toContain('_run_http_server');
  });

  test.if(HAS_H11 || HAS_CONDA)('HTTP mode: CORS, 405/404/500/200, keep-alive, concurrency, #274/#289 smuggling/431 guards, #282 flags, #288 notice, env precedence, and signals', async () => {
    const dir = makeTempDir('fnet-py62-http-', {
      'fnode.yml': `name: http-demo
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  cli:
    http:
      enabled: true
`,
      'src/index.py': `import time
def default(name="world", fail=False, delay=0, **kwargs):
    if delay:
        time.sleep(float(delay))
    if fail:
        raise RuntimeError("The counter has no matcha")
    return {"name": name, "extra": kwargs}
`,
    });
    const buildArgs = HAS_H11 ? ['build', '--mode', 'file'] : ['build'];
    const build = spawnSync(process.execPath, [FNODE_CLI, ...buildArgs], { cwd: dir, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`build failed:\n${build.stdout}\n${build.stderr}`);

    const pyBin = HAS_H11 ? PYTHON_BIN : path.join(dir, '.workspace', '.conda', 'bin', 'python');
    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');

    // Default-mode passthrough of --cli-port / --cli-host
    const rPass = spawnSync(pyBin, [cliFile, '--name', 'Ada', '--cli-port', '9999', '--cli-host', 'example.local', '--stdout-format', 'json'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: wsSrc },
    });
    expect(rPass.status).toBe(0);
    const oPass = JSON.parse(rPass.stdout);
    expect(oPass.extra['cli-port']).toBe(9999);
    expect(oPass.extra['cli-host']).toBe('example.local');

    // #282 bare flag & invalid port checks
    const rBarePort = spawnSync(pyBin, [cliFile, '--cli-mode', 'http', '--cli-port'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: wsSrc } });
    expect(rBarePort.status).toBe(1);
    expect(rBarePort.stderr).toContain('Missing value for --cli-port');

    const rBadPort = spawnSync(pyBin, [cliFile, '--cli-mode', 'http', '--cli-port', '70000'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: wsSrc } });
    expect(rBadPort.status).toBe(1);
    expect(rBadPort.stderr).toContain('Invalid value for --cli-port');

    // #288: unset host binds all interfaces and emits the exact single stderr notice
    const srvAll = await startPyServer(pyBin, cliFile, wsSrc, ['--cli-mode', 'http', '--cli-port', '0'], {
      cwd: dir,
      readyRegex: /HTTP server started on port (\d+) \(native http\)/,
    });
    const logsAll = await srvAll.stop();
    expect(logsAll.stderr.trim()).toBe(NOTICE);

    // Explicit --cli-host 127.0.0.1 is silent on stderr
    const srv = await startPyServer(pyBin, cliFile, wsSrc, ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'], {
      cwd: dir,
      readyRegex: /HTTP server started on port (\d+) \(native http\)/,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // OPTIONS -> 200 empty, no Content-Type, CORS headers
      const rOpt = await fetch(`${base}/any-path`, { method: 'OPTIONS' });
      expect(rOpt.status).toBe(200);
      expect(rOpt.headers.get('access-control-allow-origin')).toBe('*');
      expect(rOpt.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
      expect(rOpt.headers.get('access-control-allow-headers')).toBe('Content-Type');
      expect(rOpt.headers.get('content-type')).toBeNull();
      expect(await rOpt.text()).toBe('');

      // GET /wrong -> 405 before 404
      const rGet = await fetch(`${base}/wrong`, { method: 'GET' });
      expect(rGet.status).toBe(405);
      expect(rGet.headers.get('access-control-allow-origin')).toBe('*');

      // POST /wrong -> 404
      const r404 = await fetch(`${base}/wrong`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(r404.status).toBe(404);

      // POST /http-demo valid -> 200 JSON + CORS
      const rOk = await fetch(`${base}/http-demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Ada' }) });
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get('content-type')).toBe('application/json');
      expect(rOk.headers.get('access-control-allow-origin')).toBe('*');
      expect(await rOk.json()).toEqual({ name: 'Ada', extra: {} });

      // Core error -> 500
      const rErr = await fetch(`${base}/http-demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fail: true }) });
      expect(rErr.status).toBe(500);
      expect((await rErr.json()).error).toContain('The counter has no matcha');

      // Invalid JSON & non-object JSON -> 500
      const rBadJson = await fetch(`${base}/http-demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
      expect(rBadJson.status).toBe(500);

      const rNonObj = await fetch(`${base}/http-demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[1,2]' });
      expect(rNonObj.status).toBe(500);
      expect(await rNonObj.json()).toEqual({ error: 'Request body must be a JSON object' });

      // Sync Core concurrency via asyncio.to_thread: two 0.25s sleeps finish in < 0.45s
      const t0 = Date.now();
      const [c1, c2] = await Promise.all([
        fetch(`${base}/http-demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'c1', delay: 0.25 }) }).then((r) => r.json()),
        fetch(`${base}/http-demo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'c2', delay: 0.25 }) }).then((r) => r.json()),
      ]);
      expect(c1.name).toBe('c1');
      expect(c2.name).toBe('c2');
      expect(Date.now() - t0).toBeLessThan(470);

      // Keep-alive consecutive requests on one TCP connection
      const b1 = '{"name":"k1"}';
      const b2 = '{"name":"k2"}';
      const kaRaw = await rawTcpExchange(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\nContent-Length: ${b1.length}\r\n\r\n${b1}` +
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: ${b2.length}\r\n\r\n${b2}`
      );
      expect((kaRaw.match(/HTTP\/1\.1 200/g) || []).length).toBe(2);
      expect(kaRaw).toContain('"name":"k1"');
      expect(kaRaw).toContain('"name":"k2"');

      // #274 / #289 Protocol & Smuggling attack vectors:
      // 1. Missing Host in HTTP/1.1 -> 400
      const noHost = await rawTcpExchange(srv.port, 'POST /http-demo HTTP/1.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
      expect(noHost.startsWith('HTTP/1.1 400')).toBe(true);

      // 2. CL+TE in both orders -> 400
      const clTe = await rawTcpExchange(srv.port, 'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n');
      expect(clTe.startsWith('HTTP/1.1 400')).toBe(true);

      const teCl = await rawTcpExchange(srv.port, 'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n');
      expect(teCl.startsWith('HTTP/1.1 400')).toBe(true);

      // 3. CL+TE after keep-alive chunked request -> 200 then 400
      const kaClTe = await rawTcpExchange(
        srv.port,
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n7\r\n{"a":1}\r\n0\r\n\r\n' +
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(kaClTe.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 200', 'HTTP/1.1 400']);

      // 4. CL+TE after a large 12 KiB padding header (under 16 KiB) -> 400
      const pad12k = `X-Pad: ${'a'.repeat(12000)}\r\n`;
      const clTeAfterLarge = await rawTcpExchange(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\n${pad12k}Content-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`
      );
      expect(clTeAfterLarge.startsWith('HTTP/1.1 400')).toBe(true);

      // 5. Oversized header (>16 KiB) -> 431 and closes connection (no smuggling bypass for pipelined CL+TE)
      const pad20k = `X-Big: ${'b'.repeat(20000)}\r\n`;
      const over431 = await rawTcpExchange(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\n${pad20k}Content-Length: 2\r\nConnection: keep-alive\r\n\r\n{}` +
        'POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n'
      );
      expect(over431.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 431']);

      // 5b. Oversized OWS padding header (>16 KiB of spaces) -> 431 even though h11 strips OWS
      const overOws = await rawTcpExchange(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Spaces: ${' '.repeat(20000)}x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`
      );
      expect(overOws.startsWith('HTTP/1.1 431')).toBe(true);

      // 6. Oversized chunk-size line (>16 KiB) -> 431 and closes connection
      const overChunkLine = await rawTcpExchange(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2;${'c'.repeat(20000)}\r\n{}\r\n0\r\n\r\n`
      );
      expect(overChunkLine.startsWith('HTTP/1.1 431')).toBe(true);

      // 7. Oversized chunked trailer (>16 KiB) -> 431 and closes connection
      const overTrailer = await rawTcpExchange(
        srv.port,
        `POST /http-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\nX-Trailer: ${'d'.repeat(20000)}\r\n\r\n`
      );
      expect(overTrailer.startsWith('HTTP/1.1 431')).toBe(true);

      // 8. Absolute-form URI -> 404
      const absUri = await rawTcpExchange(
        srv.port,
        'POST http://example.com/http-demo HTTP/1.1\r\nHost: example.com\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'
      );
      expect(absUri.startsWith('HTTP/1.1 404')).toBe(true);
    } finally {
      const stopped = await srv.stop('SIGINT');
      expect(stopped.stderr).not.toContain(NOTICE);
      expect(stopped.stderr).not.toContain('Traceback');
      if (process.platform !== 'win32') {
        expect(stopped.signal).toBe('SIGINT');
      }
    }
  }, 60000);

  test.if(HAS_H11 || HAS_CONDA)('Webhook mode: raw-bytes HMAC-SHA256, dispatch order, CORS casing, custom path, no-secret mode, env precedence, and header injection guard', async () => {
    const dir = makeTempDir('fnet-py62-webhook-', {
      'fnode.yml': `name: wh-demo
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  s::cli.host: 127.0.0.1
  s::cli.port: 3999
  cli:
    webhook:
      enabled: true
`,
      'src/index.py': `async def default(event="ping", fail=False, **kwargs):
    if fail:
        raise RuntimeError("webhook boom")
    return {"event": event, "extra": kwargs}
`,
    });
    const buildArgs = HAS_H11 ? ['build', '--mode', 'file'] : ['build'];
    const build = spawnSync(process.execPath, [FNODE_CLI, ...buildArgs], { cwd: dir, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`build failed:\n${build.stdout}\n${build.stderr}`);

    const pyBin = HAS_H11 ? PYTHON_BIN : path.join(dir, '.workspace', '.conda', 'bin', 'python');
    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');

    // Default-mode passthrough of --webhook-*
    const rPass = spawnSync(pyBin, [cliFile, '--event', 'e', '--webhook-path', '/h', '--webhook-secret', 's', '--webhook-signature-header', 'X-Sig', '--stdout-format', 'json'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: wsSrc },
    });
    expect(rPass.status).toBe(0);
    const oPass = JSON.parse(rPass.stdout);
    expect(oPass.extra['webhook-path']).toBe('/h');
    expect(oPass.extra['webhook-secret']).toBe('s');
    expect(oPass.extra['webhook-signature-header']).toBe('X-Sig');

    // Header injection guard on --webhook-signature-header
    const rBadHdr = spawnSync(pyBin, [cliFile, '--cli-mode', 'webhook', '--webhook-signature-header', 'X-Bad\r\nX-Evil: 1'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: wsSrc },
    });
    expect(rBadHdr.status).toBe(1);
    expect(rBadHdr.stderr).toContain('Invalid value for --webhook-signature-header');

    // Start webhook with WEBHOOK_SECRET + custom mixed-case header + custom path + cli.host: 127.0.0.1 (no stderr notice!) + WH_DEMO_PORT=0 env override
    const secret = 'my-webhook-secret';
    const srv = await startPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'webhook', '--webhook-path', '/hooks/gh', '--webhook-signature-header', 'X-Custom-Sig'],
      {
        cwd: dir,
        env: { WEBHOOK_SECRET: secret, WH_DEMO_PORT: '0' },
        readyRegex: /Webhook server started on port (\d+)/,
      }
    );

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // Startup stdout lines
      const logs = srv.getLogs();
      expect(logs.stdout).toContain('Webhook endpoint: /hooks/gh');
      expect(logs.stdout).toContain('Signature verification: enabled (header: X-Custom-Sig)');
      expect(logs.stderr).not.toContain(NOTICE);

      // OPTIONS preserves original mixed-case header in Access-Control-Allow-Headers
      const rOpt = await fetch(`${base}/any`, { method: 'OPTIONS' });
      expect(rOpt.status).toBe(200);
      expect(rOpt.headers.get('access-control-allow-headers')).toBe('Content-Type, X-Custom-Sig');
      expect(rOpt.headers.get('content-type')).toBeNull();

      // Method 405 & path 404
      expect((await fetch(`${base}/wrong`, { method: 'GET' })).status).toBe(405);
      expect((await fetch(`${base}/wrong`, { method: 'POST', body: '{}' })).status).toBe(404);

      // Missing signature -> 401
      const rNoSig = await fetch(`${base}/hooks/gh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(rNoSig.status).toBe(401);
      expect(await rNoSig.json()).toEqual({ error: 'Missing signature header: X-Custom-Sig' });

      // Invalid / uppercase-hex signature -> 401
      const validBody = Buffer.from('{"event":"push"}', 'utf8');
      const upperSig = signHmac(secret, validBody).toUpperCase().replace('SHA256=', 'sha256=');
      const rUpper = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Custom-Sig': upperSig },
        body: validBody,
      });
      expect(rUpper.status).toBe(401);
      expect(await rUpper.json()).toEqual({ error: 'Invalid signature' });

      // Raw-bytes HMAC over non-UTF-8 bytes (0xff 0xfe): signature PASSES -> 400 Invalid JSON payload (not 401!)
      const rawNonUtf8 = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
      const rRawHmac = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Custom-Sig': signHmac(secret, rawNonUtf8) },
        body: rawNonUtf8,
      });
      expect(rRawHmac.status).toBe(400);
      expect(await rRawHmac.json()).toEqual({ error: 'Invalid JSON payload' });

      // Valid signed JSON -> 200
      const rOk = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Custom-Sig': signHmac(secret, validBody) },
        body: validBody,
      });
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ event: 'push', extra: {} });

      // Core error -> 500 with type: processing_error
      const failBody = Buffer.from('{"fail":true}', 'utf8');
      const rFail = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Custom-Sig': signHmac(secret, failBody) },
        body: failBody,
      });
      expect(rFail.status).toBe(500);
      expect(await rFail.json()).toEqual({ error: 'webhook boom', type: 'processing_error' });

      // Non-object JSON -> 500 with type: processing_error
      const arrBody = Buffer.from('[1,2]', 'utf8');
      const rArr = await fetch(`${base}/hooks/gh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Custom-Sig': signHmac(secret, arrBody) },
        body: arrBody,
      });
      expect(rArr.status).toBe(500);
      expect(await rArr.json()).toEqual({ error: 'Request body must be a JSON object', type: 'processing_error' });
    } finally {
      await srv.stop();
    }

    // No-secret mode accepts unsigned requests
    const srvNoSec = await startPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'webhook', '--cli-port', '0'],
      {
        cwd: dir,
        env: { WEBHOOK_SECRET: '' },
        readyRegex: /Webhook server started on port (\d+)/,
      }
    );
    try {
      expect(srvNoSec.getLogs().stdout).toContain('Signature verification: disabled (no secret provided)');
      const r = await fetch(`http://127.0.0.1:${srvNoSec.port}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"event":"unsigned"}',
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ event: 'unsigned', extra: {} });
    } finally {
      await srvNoSec.stop();
    }
  }, 60000);

  test('h11 pin floor refuses user pins below 0.16.0 (CVE-2025-43859) when HTTP/webhook is enabled', () => {
    for (const bad of [
      [{ package: 'h11', version: '0.14.0' }],
      [{ package: 'h11', version: '==0.15.9' }],
      [{ package: 'h11', version: '<0.16' }],
      [{ package: 'h11', version: '<=0.15.0' }],
      [{ package: 'h11', version: '~=0.14.0' }],
      [{ package: 'h11', version: '>=0.14.0,<0.17' }],
      [{ package: 'h11', version: '0.16.0a1' }],
      [{ package: 'h11' }],
      ['h11==0.14.0'],
      { h11: '0.15.0' },
    ]) {
      expect(() => assertSafePythonH11Pin(bad)).toThrow(/CVE-2025-43859/);
      expect(() => computePythonCliMeta({
        name: 'bad-h11',
        dependencies: bad,
        features: { runtime: { type: 'python' }, cli: { http: { enabled: true } } },
      })).toThrow(/CVE-2025-43859/);
    }

    // Safe pins (>=0.16.0) are accepted
    for (const ok of [
      [{ package: 'h11', version: '0.16.0' }],
      [{ package: 'h11', version: '==0.16.0' }],
      [{ package: 'h11', version: '>=0.16.0,<1.0' }],
      [{ package: 'h11', version: '~=0.16.0' }],
      ['h11==0.17.0'],
      { h11: '>=0.16.0' },
    ]) {
      expect(() => assertSafePythonH11Pin(ok)).not.toThrow();
    }

    // Non-HTTP Python projects are untouched even if they pin an older h11
    expect(() => computePythonCliMeta({
      name: 'plain-py',
      dependencies: [{ package: 'h11', version: '0.14.0' }],
      features: { runtime: { type: 'python' } },
    })).not.toThrow();
  });

  test.if(HAS_H11 || HAS_CONDA)('Review hardening: HEAD 405+pipelining, NaN/Infinity rejection & null serialization, lone surrogate error, closed stderr, Expect: 100-continue, --cli-host :: dual-stack and localhost single bind', async () => {
    const dir = makeTempDir('fnet-py62-review-', {
      'fnode.yml': `name: rev-demo
features:
  s::runtime.type: python
  s::runtime.typed_flags: true
  cli:
    http:
      enabled: true
    webhook:
      enabled: true
`,
      'src/index.py': `def default(mode="ok", a=None, msg=None, **kwargs):
    if mode == "nan":
        return {"n": float("nan"), "inf": float("inf"), "ninf": float("-inf"), "nested": [float("nan")]}
    if mode == "surrogate_err":
        raise RuntimeError(f"bad \\ud800 surrogate {msg or ''}")
    return {"mode": mode, "a": a, "msg": msg}
`,
    });

    const b = spawnSync('bun', [FNODE_CLI, 'build', ...(HAS_H11 ? ['--mode', 'file'] : [])], { cwd: dir, encoding: 'utf8' });
    expect(b.status).toBe(0);

    const wsSrc = path.join(dir, '.workspace', 'src');
    const cliFile = path.join(wsSrc, 'cli', 'index.py');
    const condaPy = path.join(dir, '.workspace', '.conda', 'bin', 'python');
    const pyBin = HAS_H11 ? PYTHON_BIN : condaPy;

    // 1. Live HTTP tests: HEAD + pipelining, NaN/Infinity, lone surrogate error, Expect: 100-continue
    const srv = await startPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'http', '--cli-host', '127.0.0.1', '--cli-port', '0'],
      { cwd: dir, readyRegex: /HTTP server started on port (\d+) \(native http\)/ }
    );
    try {
      // HEAD returns 405 with headers and zero body, and keeps pipelined POST working on same connection
      const headPipe = await rawTcpExchange(
        srv.port,
        'HEAD /rev-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n' +
        'POST /rev-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'
      );
      expect(headPipe.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 405', 'HTTP/1.1 200']);

      // NaN / Infinity / -Infinity literals rejected on parse -> 500
      for (const badBody of ['{"a":NaN}', '{"a":Infinity}', '{"a":-Infinity}']) {
        const r = await fetch(`http://127.0.0.1:${srv.port}/rev-demo`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: badBody,
        });
        expect(r.status).toBe(500);
        const j = await r.json();
        expect(j.error).toContain('Invalid JSON constant');
      }

      // 1e400 input and Core returning NaN/Infinity -> valid JSON with null (no bare Infinity/NaN)
      const r1e400 = await fetch(`http://127.0.0.1:${srv.port}/rev-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1e400}',
      });
      expect(r1e400.status).toBe(200);
      expect(await r1e400.json()).toEqual({ mode: 'ok', a: null, msg: null });

      const rNanRet = await fetch(`http://127.0.0.1:${srv.port}/rev-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"mode":"nan"}',
      });
      expect(rNanRet.status).toBe(200);
      expect(await rNanRet.json()).toEqual({ n: null, inf: null, ninf: null, nested: [null] });

      // Lone surrogate in Core error -> 500 JSON response (no dropped connection, no traceback)
      const rSurr = await fetch(`http://127.0.0.1:${srv.port}/rev-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"mode":"surrogate_err","msg":"\\ud800"}',
      });
      expect(rSurr.status).toBe(500);
      const surrText = await rSurr.text();
      expect(surrText).toContain('\\ud800');
      expect(() => JSON.parse(surrText)).not.toThrow();

      // Expect: 100-continue receives HTTP/1.1 100 immediately before body is sent, then 200
      const expectRes = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: srv.port });
        let buf = '';
        let sentBody = false;
        const timer = setTimeout(() => { sock.destroy(); reject(new Error(`100-continue timeout: ${buf}`)); }, 4000);
        sock.on('connect', () => {
          sock.write('POST /rev-demo HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: 100-continue\r\nContent-Length: 13\r\nConnection: close\r\n\r\n');
        });
        sock.on('data', (d) => {
          buf += d.toString('latin1');
          if (!sentBody && buf.includes('HTTP/1.1 100')) {
            sentBody = true;
            sock.write('{"mode":"ok"}');
          }
        });
        sock.on('end', () => { clearTimeout(timer); resolve(buf); });
        sock.on('error', (err) => { clearTimeout(timer); reject(err); });
      });
      expect(expectRes.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 100', 'HTTP/1.1 200']);
    } finally {
      const stopped = await srv.stop();
      expect(stopped.stderr).not.toContain('Traceback');
    }

    // 2. Webhook mode rejects NaN literal with 400 and handles lone surrogate error with 500
    const wh = await startPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'webhook', '--cli-host', '127.0.0.1', '--cli-port', '0'],
      { cwd: dir, env: { WEBHOOK_SECRET: '' }, readyRegex: /Webhook server started on port (\d+)/ }
    );
    try {
      const rNanWh = await fetch(`http://127.0.0.1:${wh.port}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":NaN}',
      });
      expect(rNanWh.status).toBe(400);
      expect(await rNanWh.json()).toEqual({ error: 'Invalid JSON payload' });

      const rSurrWh = await fetch(`http://127.0.0.1:${wh.port}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"mode":"surrogate_err"}',
      });
      expect(rSurrWh.status).toBe(500);
      const surrWhText = await rSurrWh.text();
      expect(surrWhText).toContain('"type":"processing_error"');
      expect(surrWhText).toContain('\\ud800');
    } finally {
      await wh.stop();
    }

    // 3. Closed stderr (fd 2 closed via `2>&-` AND broken stderr pipe) on unbound server must NOT crash
    const closedStderrChild = spawn(
      'sh',
      ['-c', 'exec 2>&-; exec "$1" "$2" --cli-mode http --cli-port 0', '_', pyBin, cliFile],
      { cwd: dir, env: { ...process.env, PYTHONPATH: wsSrc }, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let closedExited = false;
    closedStderrChild.once('exit', () => { closedExited = true; });
    try {
      const port = await new Promise((resolve, reject) => {
        let out = '';
        const t = setTimeout(() => { closedStderrChild.kill('SIGKILL'); reject(new Error(`closed-stderr startup timeout: ${out}`)); }, 8000);
        closedStderrChild.stdout.on('data', (d) => {
          out += d.toString('utf8');
          const m = out.match(/HTTP server started on port (\d+)/);
          if (m) { clearTimeout(t); resolve(Number(m[1])); }
        });
        closedStderrChild.once('exit', (code) => { clearTimeout(t); reject(new Error(`closed-stderr exited early (${code}): ${out}`)); });
      });
      const r = await fetch(`http://127.0.0.1:${port}/rev-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(r.status).toBe(200);
    } finally {
      if (!closedExited) {
        closedStderrChild.kill('SIGTERM');
        await new Promise((res) => {
          if (closedExited) return res();
          closedStderrChild.once('exit', res);
          setTimeout(() => { if (!closedExited) closedStderrChild.kill('SIGKILL'); res(); }, 2000).unref?.();
        });
      }
    }

    // 4. --cli-host :: binds dual-stack (IPv4 127.0.0.1 connects!) and --cli-host localhost binds cleanly on port 0
    const dualSrv = await startPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'http', '--cli-host', '::', '--cli-port', '0'],
      { cwd: dir, readyRegex: /HTTP server started on port (\d+) \(native http\)/ }
    );
    try {
      const rV4 = await fetch(`http://127.0.0.1:${dualSrv.port}/rev-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"mode":"dual"}',
      });
      expect(rV4.status).toBe(200);
      expect(await rV4.json()).toEqual({ mode: 'dual', a: null, msg: null });
    } finally {
      await dualSrv.stop();
    }

    const locSrv = await startPyServer(
      pyBin,
      cliFile,
      wsSrc,
      ['--cli-mode', 'http', '--cli-host', 'localhost', '--cli-port', '0'],
      { cwd: dir, readyRegex: /HTTP server started on port (\d+) \(native http\)/ }
    );
    try {
      const rLoc = await fetch(`http://localhost:${locSrv.port}/rev-demo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"mode":"loc"}',
      });
      expect(rLoc.status).toBe(200);
      expect(await rLoc.json()).toEqual({ mode: 'loc', a: null, msg: null });
    } finally {
      await locSrv.stop();
    }
  }, 60000);
});
