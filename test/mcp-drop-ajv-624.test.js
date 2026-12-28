import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MCP_SERVER_SHIM_SOURCE,
  analyzeMcpServerImporters,
  assertMcpServerShimsExport,
  buildMcpCompileConfig,
  findExternalMcpServerImporters,
  resolveMcpShimTarget,
  splitExecArgv,
} from '../src/utils/fbin/mcp-shim.js';
import { compileBinary } from '../src/utils/fbin/compile.js';
import { readProject } from '../src/utils/fbin/project.js';
import { buildPackageView } from '../src/builder/common/views/package.js';

const ROOT = path.resolve(import.meta.dir, '..');
const FNODE_BIN = path.join(ROOT, 'bin', 'fnode');
const FBIN_BIN = path.join(ROOT, 'bin', 'fbin');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runMcpStdio(binPath, requests) {
  const r = spawnSync(binPath, ['--cli-mode', 'mcp', '--mcp-transport', 'stdio'], {
    input: requests.map((x) => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15_000,
  });
  const lines = (r.stdout || '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { status: r.status, stderr: r.stderr || '', lines };
}

function bundleUsesAjv(entry, { useShim = false, cwd }) {
  const tmp = mkTmp('fnet-624-check-');
  try {
    const shimPath = path.join(tmp, 'shim.mjs');
    fs.writeFileSync(shimPath, MCP_SERVER_SHIM_SOURCE, 'utf8');
    const runner = `
      const plugins = ${useShim ? `[{ name: 's', setup(b) { b.onResolve({ filter: /^@modelcontextprotocol\\/server\\/_shims$/ }, () => ({ path: ${JSON.stringify(shimPath)} })); } }]` : '[]'};
      const res = await Bun.build({ entrypoints: [${JSON.stringify(entry)}], target: 'bun', metafile: true, plugins });
      if (!res.success) { console.error(res.logs); process.exit(1); }
      const text = await res.outputs[0].text();
      console.log(JSON.stringify({
        bytes: text.length,
        hasAjvProvider: text.includes('AjvJsonSchemaValidator'),
        hasAjvPkg: Object.keys(res.metafile.inputs).some((k) => k.includes('node_modules/ajv/')),
        inputs: Object.keys(res.metafile.inputs),
      }));
    `;
    const out = execFileSync(process.execPath, ['-e', runner], { cwd, encoding: 'utf8' }).trim();
    return JSON.parse(out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('leave @modelcontextprotocol/server Ajv validator out of compiled MCP binaries (#624)', () => {
  test('installed @modelcontextprotocol/server exposes ./_shims with exact exports [DefaultJsonSchemaValidator, process]', async () => {
    const pkgPath = path.join(ROOT, 'node_modules', '@modelcontextprotocol', 'server', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(Object.hasOwn(pkg.exports, './_shims')).toBe(true);

    const mod = await import('@modelcontextprotocol/server/_shims');
    expect(Object.keys(mod).sort()).toEqual(['DefaultJsonSchemaValidator', 'process']);
    expect(assertMcpServerShimsExport(ROOT).found).toBe(true);
  });

  test('shim DefaultJsonSchemaValidator throws a clear error naming Flownet and jsonSchemaValidator', async () => {
    const tmp = mkTmp('fnet-624-shim-throw-');
    try {
      const shimPath = path.join(tmp, 'shim.mjs');
      fs.writeFileSync(shimPath, MCP_SERVER_SHIM_SOURCE, 'utf8');
      const mod = await import(shimPath);
      expect(mod.process).toBe(process);
      expect(() => new mod.DefaultJsonSchemaValidator()).toThrow(/jsonSchemaValidator/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('assertMcpServerShimsExport fails loudly when ./_shims export is missing', () => {
    const tmp = mkTmp('fnet-624-missing-shims-');
    try {
      const sdkDir = path.join(tmp, 'node_modules', '@modelcontextprotocol', 'server');
      fs.mkdirSync(sdkDir, { recursive: true });
      fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: '@modelcontextprotocol/server', version: '9.0.0', exports: { '.': './index.js' } }));
      expect(() => assertMcpServerShimsExport(tmp)).toThrow(/\.\/_shims/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('option-to-field table maps every fbin compile option to Bun.build({ compile })', () => {
    expect(splitExecArgv('--smol --title="my app"')).toEqual(['--smol', '--title=my app']);
    expect(splitExecArgv('')).toEqual([]);

    const cfg = buildMcpCompileConfig({
      entry: '/ws/dist/cli/esm/index.js',
      outfile: '/out/app.exe',
      target: { name: 'bun-windows-x64', host: false, os: 'windows' },
      sourcemap: true,
      bytecode: true,
      trimOption: { locales: ['en', 'de-AT'] },
      autoloadDotenv: false,
      autoloadBunfig: true,
      assets: ['data.txt'],
      execArgv: '--smol --expose-gc',
      external: ['fsevents'],
      windows: { hideConsole: true, title: 'Demo', icon: 'app.ico' },
      cwd: '/ws',
      platform: 'win32',
    });

    expect(cfg).toEqual({
      entrypoints: ['/ws/dist/cli/esm/index.js'],
      sourcemap: 'linked',
      bytecode: true,
      external: ['fsevents'],
      compile: {
        outfile: '/out/app.exe',
        target: 'bun-windows-x64',
        trim: { locales: ['en', 'de-AT'] },
        autoloadDotenv: false,
        autoloadBunfig: true,
        assets: ['/ws/data.txt'],
        execArgv: ['--smol', '--expose-gc'],
        windows: {
          hideConsole: true,
          icon: '/ws/app.ico',
          title: 'Demo',
        },
      },
    });

    const offCfg = buildMcpCompileConfig({
      entry: '/ws/entry.js',
      outfile: '/out/app',
      target: { name: 'bun-darwin-arm64', host: true, os: 'darwin' },
      sourcemap: false,
      bytecode: false,
      trimOption: false,
    });
    expect(offCfg).toEqual({
      entrypoints: ['/ws/entry.js'],
      sourcemap: 'none',
      compile: { outfile: '/out/app' },
    });
  });

  test('non-MCP plain script produces identical stdout/exit via bun build vs Bun.build({ compile })', async () => {
    const tmp = mkTmp('fnet-624-plain-parity-');
    try {
      const entry = path.join(tmp, 'app.js');
      fs.writeFileSync(entry, 'console.log("hello:" + process.argv.slice(2).join(","));\n');
      const bCli = path.join(tmp, 'b-cli');
      const bApi = path.join(tmp, 'b-api');
      execFileSync(process.execPath, ['build', entry, '--compile', '--trim', `--outfile=${bCli}`], { stdio: 'pipe' });
      const res = await Bun.build(buildMcpCompileConfig({
        entry,
        outfile: bApi,
        target: { name: 'host', host: true, os: process.platform },
        sourcemap: true,
        trimOption: true,
        cwd: tmp,
      }));
      expect(res.success).toBe(true);
      const outCli = execFileSync(bCli, ['a', 'b'], { encoding: 'utf8' });
      const outApi = execFileSync(bApi, ['a', 'b'], { encoding: 'utf8' });
      expect(outApi).toBe(outCli);
      expect(outApi.trim()).toBe('hello:a,b');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('Flownet MCP v2 node drops Ajv when compiled (dist and src) and still validates tool calls', async () => {
    const tmp = mkTmp('fnet-624-mcp-node-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-drop-ajv
input:
  type: object
  required: [name]
  properties:
    name: { type: string }
    count: { type: integer }
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async ({ name, count = 1 }) => ({ ok: true, msg: `${name}:${count}` });\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });

      const ws = path.join(tmp, '.workspace', 'bun');
      expect(readProject(ws).mcpShim).toBe(true);

      const entry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
      const withAjv = bundleUsesAjv(entry, { useShim: false, cwd: ws });
      const withoutAjv = bundleUsesAjv(entry, { useShim: true, cwd: ws });
      expect(withAjv.hasAjvProvider).toBe(true);
      expect(withoutAjv.hasAjvProvider).toBe(false);
      expect(withoutAjv.bytes).toBeLessThan(withAjv.bytes);
      console.log(`[#624] MCP node bundle: ${withAjv.bytes}B -> ${withoutAjv.bytes}B (-${withAjv.bytes - withoutAjv.bytes}B)`);

      // Compile via fbin compile (both dist/cli/esm/index.js and src/cli/index.js)
      const outDist = path.join(tmp, 'mcp-dist');
      const outSrc = path.join(tmp, 'mcp-src');
      await compileBinary({ entry, outfile: outDist, cwd: ws, trim: true });
      await compileBinary({ entry: path.join(ws, 'src', 'cli', 'index.js'), outfile: outSrc, cwd: ws, trim: true });

      for (const bin of [outDist, outSrc]) {
        const res = runMcpStdio(bin, [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp-drop-ajv', arguments: { name: 'Ada', count: 2 } } },
          { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp-drop-ajv', arguments: { name: 'Ada', count: 'bad' } } },
        ]);
        expect(res.status).toBe(0);
        const byId = Object.fromEntries(res.lines.map((m) => [m.id, m]));
        expect(byId[2].result.tools.length).toBe(1);
        expect(byId[3].result.isError).toBeFalsy();
        expect(byId[3].result.content[0].text).toContain('Ada:2');
        expect(byId[4].result.isError).toBe(true);
        expect(byId[4].result.content[0].text).toMatch(/integer|must/i);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('Core directly importing @modelcontextprotocol/server warns and keeps Ajv via ordinary compile', async () => {
    const tmp = mkTmp('fnet-624-core-sdk-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-core-sdk
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), `
import { McpServer } from '@modelcontextprotocol/server';
export default async () => {
  const s = new McpServer({ name: 'inner', version: '1.0.0' });
  return { created: Boolean(s) };
};
`);
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      expect(readProject(ws).mcpShim).toBe(true);

      const out = path.join(tmp, 'mcp-core-bin');
      const c = spawnSync(process.execPath, [FBIN_BIN, 'compile', path.join(ws, 'dist', 'cli', 'esm', 'index.js'), '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(c.status).toBe(0);
      expect(c.stderr + c.stdout).toMatch(/Note: keeping @modelcontextprotocol\/server default Ajv validator/);
      expect(c.stderr + c.stdout).not.toMatch(/Warning: keeping @modelcontextprotocol\/server/);
      expect(c.stderr + c.stdout).toContain('src/index.js');

      const r = spawnSync(out, ['--stdout-format', 'json'], { encoding: 'utf8', timeout: 15_000 });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({ created: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('cli.extend cli/index.js constructing McpServer warns and keeps Ajv when compiled', async () => {
    const tmp = mkTmp('fnet-624-cli-extend-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'cli'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-cli-extend
features:
  app: false
  cli:
    extend: true
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async () => ({ ok: true });\n');
      fs.writeFileSync(path.join(tmp, 'cli', 'index.js'), `
import { McpServer } from '@modelcontextprotocol/server';
export default async () => {
  const s = new McpServer({ name: 'ext', version: '1.0.0' });
  console.log(JSON.stringify({ extCreated: Boolean(s) }));
};
`);
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      expect(readProject(ws).mcpShim).toBe(true);

      const out = path.join(tmp, 'mcp-ext-bin');
      const c = spawnSync(process.execPath, [FBIN_BIN, 'compile', path.join(ws, 'dist', 'cli', 'esm', 'index.js'), '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(c.status).toBe(0);
      expect(c.stderr + c.stdout).toMatch(/Note: keeping @modelcontextprotocol\/server default Ajv validator/);
      expect(c.stderr + c.stdout).not.toMatch(/Warning: keeping @modelcontextprotocol\/server/);
      expect(c.stderr + c.stdout).toContain('cli/index.js');

      const r = spawnSync(out, [], { encoding: 'utf8', timeout: 15_000 });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({ extCreated: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('Core namespace import of a module that re-exports @modelcontextprotocol/server warns and keeps Ajv', async () => {
    const tmp = mkTmp('fnet-624-reexport-');
    try {
      fs.mkdirSync(path.join(tmp, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-reexport
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'lib', 'a.js'), "export * from '@modelcontextprotocol/server';\n");
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), `
import * as sdk from './lib/a.js';
export default async () => ({ created: Boolean(new sdk.McpServer({ name: 'reexp', version: '1.0.0' })) });
`);
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      expect(readProject(ws).mcpShim).toBe(true);

      const out = path.join(tmp, 'mcp-reexp-bin');
      const c = spawnSync(process.execPath, [FBIN_BIN, 'compile', path.join(ws, 'dist', 'cli', 'esm', 'index.js'), '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(c.status).toBe(0);
      expect(c.stderr + c.stdout).toMatch(/Note: keeping @modelcontextprotocol\/server default Ajv validator/);
      expect(c.stderr + c.stdout).not.toMatch(/Warning: keeping @modelcontextprotocol\/server/);
      expect(c.stderr + c.stdout).toContain('lib/a.js');

      const r = spawnSync(out, ['--stdout-format', 'json'], { encoding: 'utf8', timeout: 15_000 });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({ created: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('workspace bunfig.toml preload does NOT run during fbin compile', async () => {
    const tmp = mkTmp('fnet-624-preload-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-preload
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async () => ({ ok: true });\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      const marker = path.join(tmp, 'preload-ran.txt');
      fs.writeFileSync(path.join(ws, 'preload.js'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
      fs.writeFileSync(path.join(ws, 'bunfig.toml'), 'preload = ["./preload.js"]\n');

      const out = path.join(tmp, 'mcp-preload-bin');
      // Invoke compileBinary directly with cwd: ws (as a compiled fbin binary runs) so an outer test launcher bun does not load ws/bunfig.toml itself.
      await compileBinary({
        entry: path.join(ws, 'dist', 'cli', 'esm', 'index.js'),
        outfile: out,
        cwd: ws,
        trim: true,
      });
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(out)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('other entry inside workspace or missing src/cli/index.js does NOT get shimmed', async () => {
    const tmp = mkTmp('fnet-624-strict-entry-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-strict
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async () => ({ ok: true });\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      const other = path.join(ws, 'other.js');
      fs.writeFileSync(other, `
import { McpServer } from '@modelcontextprotocol/server';
const s = new McpServer({ name: 'other', version: '1.0.0' });
console.log(JSON.stringify({ otherCreated: Boolean(s) }));
`);
      expect(resolveMcpShimTarget({ entry: other, entryProject: readProject(ws) }).eligible).toBe(false);
      expect(resolveMcpShimTarget({ entry: path.join(ws, 'dist', 'cli', 'esm', 'index.js'), entryProject: readProject(ws) }).eligible).toBe(true);
      expect(resolveMcpShimTarget({ entry: path.join(ws, 'src', 'cli', 'index.js'), entryProject: readProject(ws) }).eligible).toBe(true);

      const out = path.join(tmp, 'other-bin');
      const c = spawnSync(process.execPath, [FBIN_BIN, 'compile', other, '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(c.status).toBe(0);
      expect(c.stderr + c.stdout).not.toMatch(/keeping @modelcontextprotocol\/server default Ajv validator/);
      const r = spawnSync(out, [], { encoding: 'utf8', timeout: 15_000 });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toEqual({ otherCreated: true });

      fs.rmSync(path.join(ws, 'src', 'cli', 'index.js'));
      expect(resolveMcpShimTarget({ entry: path.join(ws, 'dist', 'cli', 'esm', 'index.js'), entryProject: readProject(ws) }).eligible).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('transitive package importing @modelcontextprotocol/server triggers metafile fallback with warning', async () => {
    const tmp = mkTmp('fnet-624-metafile-fallback-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-transitive
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async () => ({ created: false });\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      // Add fake-sdk-helper directly inside workspace node_modules after build so builder didn't see the SDK in Core
      const helperDir = path.join(ws, 'node_modules', 'fake-sdk-helper');
      fs.mkdirSync(helperDir, { recursive: true });
      fs.writeFileSync(path.join(helperDir, 'package.json'), JSON.stringify({ name: 'fake-sdk-helper', version: '1.0.0', type: 'module', main: 'index.js' }));
      fs.writeFileSync(path.join(helperDir, 'index.js'), `import { McpServer } from '@modelcontextprotocol/server';\nexport function makeServer() { return Boolean(new McpServer({ name: 'helper', version: '1.0.0' })); }\n`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), `import { makeServer } from 'fake-sdk-helper';\nexport default async () => ({ created: makeServer() });\n`);
      // Rebuild dist/cli with fake-sdk-helper present
      execFileSync(process.execPath, ['run', 'build'], { cwd: ws, stdio: 'pipe' });
      expect(readProject(ws).mcpShim).toBe(true);

      const out = path.join(tmp, 'mcp-trans-bin');
      const r = spawnSync(process.execPath, [FBIN_BIN, 'compile', path.join(ws, 'dist', 'cli', 'esm', 'index.js'), '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(r.status).toBe(0);
      expect(r.stderr + r.stdout).toContain('fake-sdk-helper');
      expect(r.stderr + r.stdout).toMatch(/Note: keeping @modelcontextprotocol\/server default Ajv validator/);
      expect(r.stderr + r.stdout).not.toMatch(/Warning: keeping @modelcontextprotocol\/server/);

      const runRes = spawnSync(out, ['--stdout-format', 'json'], { encoding: 'utf8', timeout: 15_000 });
      expect(runRes.status).toBe(0);
      expect(JSON.parse(runRes.stdout.trim())).toEqual({ created: true });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('Core importing an ordinary workspace package uses shim with no Note line and runs', async () => {
    const tmp = mkTmp('fnet-624-core-ord-pkg-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-core-ord
features:
  app: false
  cli:
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async () => ({ v: 0 });\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      const pkgDir = path.join(ws, 'node_modules', 'ordinary-helper');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'ordinary-helper', version: '1.0.0', type: 'module', main: 'index.js' }));
      fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export default () => 42;\n');
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), "import helper from 'ordinary-helper';\nexport default async () => ({ v: helper() });\n");
      execFileSync(process.execPath, ['run', 'build'], { cwd: ws, stdio: 'pipe' });

      const distEntry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
      const srcEntry = path.join(ws, 'src', 'cli', 'index.js');
      const analysis = await analyzeMcpServerImporters({
        bun: { file: process.execPath, env: undefined },
        srcEntry,
        entry: distEntry,
        workspaceDir: ws,
        runProcess: (file, args, opts) => {
          const r = spawnSync(file, args, { cwd: opts.cwd, env: opts.env, encoding: 'utf8' });
          return Promise.resolve({ code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' });
        },
      });
      expect(analysis).toEqual({ ok: true, externalImporters: [] });

      const out = path.join(tmp, 'mcp-core-ord-bin');
      const c = spawnSync(process.execPath, [FBIN_BIN, 'compile', distEntry, '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(c.status).toBe(0);
      expect(c.stderr).not.toMatch(/keeping @modelcontextprotocol\/server/);
      expect(c.stdout).not.toMatch(/keeping @modelcontextprotocol\/server/);

      const runRes = spawnSync(out, ['--stdout-format', 'json'], { encoding: 'utf8', timeout: 15_000 });
      expect(runRes.status).toBe(0);
      expect(JSON.parse(runRes.stdout.trim())).toEqual({ v: 42 });

      // Compiling src/cli/index.js directly fails in build 2 (workspace pkg not above src/) and prints a single short Note line.
      const srcFail = spawnSync(process.execPath, [FBIN_BIN, 'compile', srcEntry, '-o', path.join(tmp, 'mcp-core-ord-src'), '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(srcFail.status).toBe(1);
      const noteLines = (srcFail.stderr || '').split(/\r?\n/).filter((l) => l.startsWith('Note: keeping @modelcontextprotocol/server'));
      expect(noteLines.length).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('cli.extend importing an ordinary workspace package uses shim with no Note line and runs', async () => {
    const tmp = mkTmp('fnet-624-ext-ord-pkg-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'cli'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), `
name: mcp-ext-ord
features:
  app: false
  cli:
    extend: true
    mcp:
      enabled: true
`);
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default async () => ({ ok: true });\n');
      fs.writeFileSync(path.join(tmp, 'cli', 'index.js'), 'export default async () => { console.log(JSON.stringify({ v: 0 })); };\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      const pkgDir = path.join(ws, 'node_modules', 'ordinary-helper');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'ordinary-helper', version: '1.0.0', type: 'module', main: 'index.js' }));
      fs.writeFileSync(path.join(pkgDir, 'index.js'), 'export default () => 7;\n');
      fs.writeFileSync(path.join(tmp, 'cli', 'index.js'), "import helper from 'ordinary-helper';\nexport default async () => { console.log(JSON.stringify({ v: helper() })); };\n");
      execFileSync(process.execPath, ['run', 'build'], { cwd: ws, stdio: 'pipe' });

      const distEntry = path.join(ws, 'dist', 'cli', 'esm', 'index.js');
      const out = path.join(tmp, 'mcp-ext-ord-bin');
      const c = spawnSync(process.execPath, [FBIN_BIN, 'compile', distEntry, '-o', out, '--yes'], {
        cwd: ws,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(c.status).toBe(0);
      expect(c.stderr).not.toMatch(/keeping @modelcontextprotocol\/server/);
      expect(c.stdout).not.toMatch(/keeping @modelcontextprotocol\/server/);

      const runRes = spawnSync(out, [], { encoding: 'utf8', timeout: 15_000 });
      expect(runRes.status).toBe(0);
      expect(JSON.parse(runRes.stdout.trim())).toEqual({ v: 7 });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('non-MCP Flownet project omits mcpShim and plain script keeps server _shims untouched', () => {
    const tmp = mkTmp('fnet-624-non-mcp-');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), 'name: plain-node\nfeatures:\n  app: false\n');
      fs.writeFileSync(path.join(tmp, 'src', 'index.js'), 'export default () => 42;\n');
      execFileSync(process.execPath, [FNODE_BIN, 'build'], { cwd: tmp, stdio: 'pipe' });
      const ws = path.join(tmp, '.workspace', 'bun');
      const pkg = JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'));
      expect(Object.hasOwn(pkg.flownet, 'mcpShim')).toBe(false);
      expect(readProject(ws).mcpShim).toBe(false);
      // Stale cli.mcp.enabled + sdk: 2 with cli.enabled: false must NOT emit mcpShim.
      expect(
        buildPackageView({ doc: { features: { cli: { enabled: false, mcp: { enabled: true, sdk: 2 } } } } }).mcpShim
      ).toBe(false);
      expect(
        buildPackageView({ doc: { features: { cli: { enabled: true, mcp: { enabled: true, sdk: 2 } } } } }).mcpShim
      ).toBe(true);

      // Metafile helper ignores server internals and Flownet CLI entry, flags external importers only
      const importers = findExternalMcpServerImporters(
        {
          inputs: {
            'node_modules/@modelcontextprotocol/server/dist/index.mjs': { imports: [{ original: '@modelcontextprotocol/server/_shims', path: 'node_modules/@modelcontextprotocol/server/dist/shimsNode.mjs' }] },
            'src/cli/index.js': { imports: [{ original: '@modelcontextprotocol/server', path: 'node_modules/@modelcontextprotocol/server/dist/index.mjs' }] },
            'node_modules/@modelcontextprotocol/client/dist/index.mjs': { imports: [{ original: '@modelcontextprotocol/client/_shims', path: 'node_modules/@modelcontextprotocol/client/dist/shimsNode.mjs' }] },
            'node_modules/some-pkg/index.js': { imports: [{ original: '@modelcontextprotocol/server', path: 'node_modules/@modelcontextprotocol/server/dist/index.mjs' }] },
          },
        },
        { entry: path.join(ws, 'dist/cli/esm/index.js'), workspaceDir: ws, cwd: ws }
      );
      expect(importers).toEqual(['node_modules/some-pkg/index.js']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
