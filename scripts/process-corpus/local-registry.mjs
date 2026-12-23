/**
 * Ephemeral local npm proxy registry for proof harness ONLY (fnetai/cli#531).
 *
 * Serves packed `@fnet/end-tree@0.3.0` and `@fnet/shell-flow@0.8.0` from temp copies
 * of the local worktrees (never mutating the worktrees) and passes every other request
 * transparently to https://registry.npmjs.org.
 *
 * Also writes a Bun `--preload` script that redirects hardcoded
 * `https://registry.npmjs.org/` fetches inside `@fnet/npm-list-versions` to this server.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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

export async function startLocalRegistry({
  endTreeDir,
  shellFlowDir,
  endTreeVersion = '0.3.0',
  shellFlowVersion = '0.8.0',
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-local-reg-'));
  const etWs = fs.existsSync(path.join(endTreeDir, '.workspace', 'package.json'))
    ? path.join(endTreeDir, '.workspace')
    : endTreeDir;
  const sfWs = fs.existsSync(path.join(shellFlowDir, '.workspace', 'package.json'))
    ? path.join(shellFlowDir, '.workspace')
    : shellFlowDir;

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

  const tarballs = new Map([
    [`/_tarballs/end-tree-${endTreeVersion}.tgz`, etPack.tgzPath],
    [`/_tarballs/shell-flow-${shellFlowVersion}.tgz`, sfPack.tgzPath],
  ]);

  let serverUrl = '';

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = req.url || '/';
      const pathname = reqUrl.split('?')[0];
      if (tarballs.has(pathname)) {
        const file = tarballs.get(pathname);
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        fs.createReadStream(file).pipe(res);
        return;
      }

      const decoded = decodeURIComponent(pathname);
      if (decoded === '/@fnet/end-tree') {
        const meta = makeMeta(etUpstream, {
          name: '@fnet/end-tree',
          version: endTreeVersion,
          pkgJson: etPack.pkgJson,
          tarballUrl: `${serverUrl}/_tarballs/end-tree-${endTreeVersion}.tgz`,
          shasum: etPack.shasum,
          integrity: etPack.integrity,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(meta));
        return;
      }
      if (decoded === '/@fnet/shell-flow') {
        const meta = makeMeta(sfUpstream, {
          name: '@fnet/shell-flow',
          version: shellFlowVersion,
          pkgJson: sfPack.pkgJson,
          tarballUrl: `${serverUrl}/_tarballs/shell-flow-${shellFlowVersion}.tgz`,
          shasum: sfPack.shasum,
          integrity: sfPack.integrity,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(meta));
        return;
      }

      const upstreamRes = await fetch(`${UPSTREAM}${reqUrl}`, {
        headers: {
          accept: req.headers.accept || '*/*',
        },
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

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  serverUrl = `http://127.0.0.1:${port}`;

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

  return {
    url: serverUrl,
    preloadPath,
    endTreeVersion,
    shellFlowVersion,
    configureHome(fakeHome) {
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.npmrc'), `registry=${serverUrl}/\n`, 'utf8');
      fs.writeFileSync(path.join(fakeHome, '.bunfig.toml'), `[install]\nregistry = "${serverUrl}/"\n`, 'utf8');
    },
    envFor(baseEnv, fakeHome, bunCacheDir) {
      this.configureHome(fakeHome);
      return {
        ...baseEnv,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        BUN_INSTALL_CACHE_DIR: bunCacheDir,
        NPM_CONFIG_REGISTRY: `${serverUrl}/`,
        BUN_CONFIG_REGISTRY: `${serverUrl}/`,
      };
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
