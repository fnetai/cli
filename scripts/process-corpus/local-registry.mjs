/**
 * Ephemeral local npm proxy registry for proof harness ONLY (fnetai/cli#531).
 *
 * Serves packed `@fnet/end-tree` and `@fnet/shell-flow` from temp copies
 * of the local worktrees (never mutating the worktrees) and passes every other request
 * transparently to https://registry.npmjs.org.
 *
 * Runs the HTTP server in a dedicated child Bun process watching its stdin pipe so:
 *   1. `spawnSync` callers in `run.mjs` / `verify-mixtures.mjs` never deadlock the server.
 *   2. If the parent process dies or is SIGKILLed, stdin EOF shuts the server down cleanly.
 *
 * Also writes a Bun `--preload` script that redirects hardcoded
 * `https://registry.npmjs.org/` fetches inside `@fnet/npm-list-versions` to this server.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const UPSTREAM = 'https://registry.npmjs.org';

function packWorkspace(workspaceDir, outTgz, { name, version, rewriteDeps }) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-pack-stage-'));
  try {
    const pkgDir = path.join(stage, 'package');
    fs.cpSync(workspaceDir, pkgDir, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        return base !== 'node_modules' && base !== '.git' && base !== '.cache';
      },
    });
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    pkgJson.name = name;
    pkgJson.version = version;
    if (rewriteDeps) rewriteDeps(pkgJson);
    fs.writeFileSync(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8');

    const tar = spawnSync('tar', ['-czf', outTgz, '-C', stage, 'package'], { encoding: 'utf8' });
    if (tar.status !== 0) {
      throw new Error(`tar pack failed for ${name}@${version}: ${tar.stderr}`);
    }
    const buf = fs.readFileSync(outTgz);
    const shasum = crypto.createHash('sha1').update(buf).digest('hex');
    const integrity = 'sha512-' + crypto.createHash('sha512').update(buf).digest('base64');
    return { pkgJson, shasum, integrity, size: buf.length, tgzPath: outTgz };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function fetchUpstreamMeta(pkgName) {
  try {
    const res = await fetch(`${UPSTREAM}/${encodeURIComponent(pkgName).replace('%40', '@')}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function makeMeta(baseMeta, { name, version, pkgJson, tarballUrl, shasum, integrity }) {
  const now = new Date().toISOString();
  const base = baseMeta && typeof baseMeta === 'object' ? structuredClone(baseMeta) : {
    name,
    'dist-tags': {},
    versions: {},
    time: { created: now, modified: now },
  };
  base.name = name;
  base['dist-tags'] = { ...(base['dist-tags'] || {}), latest: version };
  base.versions = {
    ...(base.versions || {}),
    [version]: {
      ...pkgJson,
      _id: `${name}@${version}`,
      dist: {
        tarball: tarballUrl,
        shasum,
        integrity,
      },
    },
  };
  base.time = { ...(base.time || {}), [version]: now, modified: now };
  return base;
}

const SERVER_SCRIPT = `
import fs from 'node:fs';
import http from 'node:http';

const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { upstream, tarballs, metas } = cfg;
const tarballMap = new Map(Object.entries(tarballs));
let serverUrl = '';

const shutdown = () => {
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 500).unref?.();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.stdin.on('error', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = req.url || '/';
    const pathname = reqUrl.split('?')[0];
    if (tarballMap.has(pathname)) {
      const file = tarballMap.get(pathname);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
      return;
    }
    const decoded = decodeURIComponent(pathname);
    if (Object.prototype.hasOwnProperty.call(metas, decoded)) {
      const meta = JSON.parse(metas[decoded].replaceAll('__SERVER_URL__', serverUrl));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(meta));
      return;
    }
    const upstreamRes = await fetch(upstream + reqUrl, {
      headers: { accept: req.headers.accept || '*/*' },
      signal: AbortSignal.timeout(30_000),
    });
    const headers = {};
    const ct = upstreamRes.headers.get('content-type');
    if (ct) headers['content-type'] = ct;
    res.writeHead(upstreamRes.status, headers);
    const body = Buffer.from(await upstreamRes.arrayBuffer());
    res.end(body);
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err?.message || err) }));
  }
});

server.on('error', (err) => {
  console.error(String(err?.stack || err));
  process.exit(1);
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  serverUrl = 'http://127.0.0.1:' + port;
  process.stdout.write(JSON.stringify({ url: serverUrl }) + '\\n');
});
`;

export async function startLocalRegistry({
  endTreeDir,
  shellFlowDir,
  endTreeVersion,
  shellFlowVersion,
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-local-reg-'));
  const resolvePkgDir = (rootDir) => {
    for (const rel of [
      path.join('.workspace', 'bun', 'package.json'),
      path.join('.workspace', 'rust', 'package.json'),
      path.join('.workspace', 'package.json'),
    ]) {
      if (fs.existsSync(path.join(rootDir, rel))) {
        return path.dirname(path.join(rootDir, rel));
      }
    }
    return rootDir;
  };
  const readPkgVersion = (wsDir, label, override) => {
    if (override) return override;
    const pkgPath = path.join(wsDir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      throw new Error(`Cannot determine ${label} version: missing ${pkgPath}`);
    }
    const ver = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    if (typeof ver !== 'string' || !ver.trim()) {
      throw new Error(`Cannot determine ${label} version: invalid "version" in ${pkgPath}`);
    }
    return ver.trim();
  };
  const etWs = resolvePkgDir(endTreeDir);
  const sfWs = resolvePkgDir(shellFlowDir);
  endTreeVersion = readPkgVersion(etWs, '@fnet/end-tree', endTreeVersion);
  shellFlowVersion = readPkgVersion(sfWs, '@fnet/shell-flow', shellFlowVersion);
  console.error(`[local-registry] packed @fnet/end-tree@${endTreeVersion} from ${etWs}`);
  console.error(`[local-registry] packed @fnet/shell-flow@${shellFlowVersion} from ${sfWs}`);

  const etPack = packWorkspace(etWs, path.join(tmpDir, `end-tree-${endTreeVersion}.tgz`), {
    name: '@fnet/end-tree',
    version: endTreeVersion,
  });
  const sfPack = packWorkspace(sfWs, path.join(tmpDir, `shell-flow-${shellFlowVersion}.tgz`), {
    name: '@fnet/shell-flow',
    version: shellFlowVersion,
    rewriteDeps: (pkg) => {
      pkg.dependencies = { ...(pkg.dependencies || {}), '@fnet/end-tree': endTreeVersion };
    },
  });

  const [etUpstream, sfUpstream] = await Promise.all([
    fetchUpstreamMeta('@fnet/end-tree'),
    fetchUpstreamMeta('@fnet/shell-flow'),
  ]);

  const etMeta = makeMeta(etUpstream, {
    name: '@fnet/end-tree',
    version: endTreeVersion,
    pkgJson: etPack.pkgJson,
    tarballUrl: `__SERVER_URL__/_tarballs/end-tree-${endTreeVersion}.tgz`,
    shasum: etPack.shasum,
    integrity: etPack.integrity,
  });
  const sfMeta = makeMeta(sfUpstream, {
    name: '@fnet/shell-flow',
    version: shellFlowVersion,
    pkgJson: sfPack.pkgJson,
    tarballUrl: `__SERVER_URL__/_tarballs/shell-flow-${shellFlowVersion}.tgz`,
    shasum: sfPack.shasum,
    integrity: sfPack.integrity,
  });

  const serverScriptPath = path.join(tmpDir, 'registry-server.mjs');
  const serverCfgPath = path.join(tmpDir, 'registry-config.json');
  fs.writeFileSync(serverScriptPath, SERVER_SCRIPT, 'utf8');
  fs.writeFileSync(
    serverCfgPath,
    JSON.stringify({
      upstream: UPSTREAM,
      tarballs: {
        [`/_tarballs/end-tree-${endTreeVersion}.tgz`]: etPack.tgzPath,
        [`/_tarballs/shell-flow-${shellFlowVersion}.tgz`]: sfPack.tgzPath,
      },
      metas: {
        '/@fnet/end-tree': JSON.stringify(etMeta),
        '/@fnet/shell-flow': JSON.stringify(sfMeta),
      },
    }),
    'utf8'
  );

  const child = spawn(process.execPath, [serverScriptPath, serverCfgPath], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  const serverUrl = await new Promise((resolve, reject) => {
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('local-registry child server timed out starting'));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        settled = true;
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(buf.slice(0, nl).trim());
          resolve(parsed.url);
        } catch (err) {
          reject(new Error(`local-registry bad startup line: ${buf.slice(0, 200)}`));
        }
      }
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`local-registry exited early (code=${code}, sig=${sig})`));
    });
  });

  // Redirect hardcoded `https://registry.npmjs.org/` inside @fnet/npm-list-versions to our local proxy.
  const preloadPath = path.join(tmpDir, 'registry-preload.js');
  fs.writeFileSync(
    preloadPath,
    `const LOCAL = ${JSON.stringify(serverUrl)};
const origFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (typeof input === 'string' && input.startsWith('https://registry.npmjs.org/')) {
    return origFetch(LOCAL + input.slice('https://registry.npmjs.org'.length), init);
  }
  if (input && typeof input === 'object' && typeof input.url === 'string' && input.url.startsWith('https://registry.npmjs.org/')) {
    return origFetch(new Request(LOCAL + input.url.slice('https://registry.npmjs.org'.length), input), init);
  }
  return origFetch(input, init);
};
`,
    'utf8'
  );

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
        try { child.kill('SIGTERM'); } catch {}
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    url: serverUrl,
    pid: child.pid,
    preloadPath,
    endTreeVersion,
    shellFlowVersion,
    packedFrom: { endTree: etWs, shellFlow: sfWs },
    configureHome(fakeHome) {
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.npmrc'), `registry=${serverUrl}/\n`, 'utf8');
      fs.writeFileSync(path.join(fakeHome, '.bunfig.toml'), `[install]\nregistry = "${serverUrl}/"\n`, 'utf8');
    },
    envFor(baseEnv, fakeHome, bunCacheDir) {
      this.configureHome(fakeHome);
      const realHome = baseEnv.HOME || os.homedir();
      return {
        ...baseEnv,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        RUSTUP_HOME: baseEnv.RUSTUP_HOME || path.join(realHome, '.rustup'),
        CARGO_HOME: baseEnv.CARGO_HOME || path.join(realHome, '.cargo'),
        BUN_INSTALL_CACHE_DIR: bunCacheDir,
        NPM_CONFIG_REGISTRY: `${serverUrl}/`,
        BUN_CONFIG_REGISTRY: `${serverUrl}/`,
      };
    },
    close,
  };
}
