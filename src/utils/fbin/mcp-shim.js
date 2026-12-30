/**
 * Leaves `@modelcontextprotocol/server`'s unused default Ajv validator out of compiled
 * Flownet MCP SDK v2 programs (`fnetai/cli#624`).
 *
 * Only runs when `package.json` marks `"flownet": { "mcpShim": true }` (MCP SDK v2 is on)
 * AND the compiled entry is literally Flownet's own `<workspace>/dist/cli/esm/index.js` or
 * `<workspace>/src/cli/index.js` AND `<workspace>/src/cli/index.js` exists.
 *
 * Before compiling, one child `bun` process (started with `--config=<temp>/empty-bunfig.toml`
 * so project `bunfig.toml` `preload` scripts never run) performs two `Bun.build` metafile
 * analyses (`target: 'bun'`, `metafile: true`, `write: false`):
 *   1. Project's own code: `entrypoints: [srcEntry]`, `packages: 'external'`. Catches Core,
 *      `cli.extend`, re-exports, dynamic `import()`, `require`, and `.ts` files importing
 *      `@modelcontextprotocol/server` without trying to resolve workspace `node_modules` from
 *      outside the workspace.
 *   2. Bundled packages: `entrypoints: [entry]`, packages bundled. Catches packages (and
 *      packages of packages) that import `@modelcontextprotocol/server`.
 *
 * The parent process reads `metafile.json` directly: if either list finds an importer outside
 * `node_modules/@modelcontextprotocol/server/` and Flownet's own `<workspace>/src/cli/` (or
 * `entry` itself in build 2), Flownet prints a short `Note:` and falls back to ordinary
 * `bun build --compile`. Otherwise it runs one shimmed `Bun.build({ compile })`.
 * `@modelcontextprotocol/client/_shims` is never intercepted.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BinErrorCode, fail } from './errors.js';

export const MCP_SERVER_SHIM_SOURCE = `import process from 'node:process';

export class DefaultJsonSchemaValidator {
  constructor() {
    throw new Error(
      "Flownet left the default Ajv validator of @modelcontextprotocol/server out of this compiled binary. " +
      "Hand Flownet's validator to McpServer (options.jsonSchemaValidator), or import @modelcontextprotocol/server " +
      "from your Core if you need its default validator."
    );
  }
}

export { process };
`;

function canonicalPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normForCompare(p) {
  const posix = String(p || '').replace(/\\/g, '/');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function firstLine(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
}

/**
 * Decide whether the entry is eligible for MCP server shim analysis.
 * Requires `mcpShim === true`, a known `workspaceDir`, an existing `<workspace>/src/cli/index.js`,
 * and `entry` matching `<workspace>/dist/cli/esm/index.js` or `<workspace>/src/cli/index.js`.
 *
 * @param {{ entry: string, entryProject: { mcpShim?: boolean, workspaceDir?: string|null } }} params
 * @returns {{ eligible: boolean, srcEntry?: string }}
 */
export function resolveMcpShimTarget({ entry, entryProject }) {
  if (!entryProject?.mcpShim || !entryProject?.workspaceDir) return { eligible: false };
  const wsDir = entryProject.workspaceDir;
  const srcEntry = path.join(wsDir, 'src', 'cli', 'index.js');
  if (!fs.existsSync(srcEntry)) return { eligible: false };

  const distEntry = path.join(wsDir, 'dist', 'cli', 'esm', 'index.js');
  const entryCanon = normForCompare(canonicalPath(entry));
  const srcCanon = normForCompare(canonicalPath(srcEntry));
  const distCanon = normForCompare(canonicalPath(distEntry));

  if (entryCanon !== distCanon && entryCanon !== srcCanon) {
    return { eligible: false };
  }
  return { eligible: true, srcEntry };
}

/**
 * Split an `execArgv` string into an argument array for `Bun.build({ compile: { execArgv } })`.
 * @param {string|string[]|undefined} raw
 * @returns {string[]}
 */
export function splitExecArgv(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  const s = String(raw).trim();
  if (!s) return [];
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Verify that the installed `@modelcontextprotocol/server` still exposes `./_shims`.
 * Returns `{ found: false }` when the package is not installed on disk.
 *
 * @param {string} workspaceDir
 * @returns {{ found: boolean, version?: string, pkgPath?: string }}
 */
export function assertMcpServerShimsExport(workspaceDir) {
  let dir = path.resolve(workspaceDir);
  while (true) {
    const pkgPath = path.join(dir, 'node_modules', '@modelcontextprotocol', 'server', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const exportsField = pkg.exports;
      const hasShims =
        exportsField &&
        typeof exportsField === 'object' &&
        Object.hasOwn(exportsField, './_shims');
      if (!hasShims) {
        fail(
          BinErrorCode.COMPILE_FAILED,
          `@modelcontextprotocol/server (${pkg.version || 'unknown'}) no longer exports './_shims', so Flownet cannot safely leave its default Ajv validator out of this compiled MCP server.`
        );
      }
      return { found: true, version: pkg.version, pkgPath };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { found: false };
    dir = parent;
  }
}

/**
 * Inspect a `Bun.build` metafile and return sorted module paths outside
 * `node_modules/@modelcontextprotocol/server/`, Flownet's own generated `<workspace>/src/cli/`
 * files, and any explicit `excludeEntries` that import `@modelcontextprotocol/server` (or any
 * subpath of it).
 *
 * @param {object} metafile
 * @param {{ workspaceDir: string, cwd?: string, excludeEntries?: string[] }} ctx
 * @returns {string[]}
 */
export function findExternalMcpServerImporters(metafile, ctx) {
  const inputs = metafile && metafile.inputs;
  if (!inputs || typeof inputs !== 'object') return [];
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  const baseCwd = ctx.cwd || ctx.workspaceDir;
  const wsCanon = normForCompare(canonicalPath(ctx.workspaceDir)).replace(/\/+$/, '');
  const cliDirPrefix = wsCanon + '/src/cli/';
  const excluded = new Set(
    (Array.isArray(ctx.excludeEntries) ? ctx.excludeEntries : [])
      .filter(Boolean)
      .map((p) => normForCompare(canonicalPath(p)))
  );

  const found = [];
  const seen = new Set();
  for (const inputKey of Object.keys(inputs)) {
    const meta = inputs[inputKey];
    const imports = meta && Array.isArray(meta.imports) ? meta.imports : [];
    let importsServer = false;
    for (let i = 0; i < imports.length; i++) {
      const imp = imports[i];
      const orig = imp && imp.original ? String(imp.original) : '';
      const impPath = norm(imp && imp.path);
      if (
        orig === '@modelcontextprotocol/server' ||
        orig.startsWith('@modelcontextprotocol/server/') ||
        impPath === '@modelcontextprotocol/server' ||
        impPath.startsWith('@modelcontextprotocol/server/') ||
        impPath.includes('node_modules/@modelcontextprotocol/server/')
      ) {
        importsServer = true;
        break;
      }
    }
    if (!importsServer) continue;

    const absInput = path.isAbsolute(inputKey) ? inputKey : path.resolve(baseCwd, inputKey);
    const absCanon = normForCompare(canonicalPath(absInput));
    if (
      normForCompare(absInput).includes('node_modules/@modelcontextprotocol/server/') ||
      absCanon.includes('node_modules/@modelcontextprotocol/server/')
    ) continue;
    if (absCanon.startsWith(cliDirPrefix)) continue;
    if (excluded.has(absCanon)) continue;

    const label = norm(inputKey);
    if (!seen.has(label)) {
      seen.add(label);
      found.push(label);
    }
  }
  found.sort();
  return found;
}

/**
 * Translate every `fbin compile` option into its exact `Bun.build({ compile })` config.
 */
export function buildMcpCompileConfig({
  entry,
  outfile,
  target,
  sourcemap = true,
  bytecode = false,
  aot = false,
  define,
  trimOption = true,
  autoloadDotenv,
  autoloadBunfig,
  assets,
  execArgv,
  external,
  windows,
  cwd = process.cwd(),
  platform = process.platform,
}) {
  const compile = { outfile };
  if (target && !target.host) compile.target = target.name;
  if (aot === true) compile.aot = true;
  if (trimOption === true) {
    compile.trim = true;
  } else if (trimOption && typeof trimOption === 'object' && !Array.isArray(trimOption)) {
    if (Array.isArray(trimOption.locales) && trimOption.locales.length > 0) {
      compile.trim = { locales: trimOption.locales.map(String) };
    } else {
      compile.trim = true;
    }
  }
  if (typeof autoloadDotenv === 'boolean') compile.autoloadDotenv = autoloadDotenv;
  if (typeof autoloadBunfig === 'boolean') compile.autoloadBunfig = autoloadBunfig;
  if (Array.isArray(assets) && assets.length > 0) {
    compile.assets = assets.map((asset) => path.resolve(cwd, asset));
  }
  const execArgvList = splitExecArgv(execArgv);
  if (execArgvList.length > 0) compile.execArgv = execArgvList;
  if (target && target.os === 'windows' && windows && typeof windows === 'object') {
    const win = {};
    if (windows.hideConsole) win.hideConsole = true;
    // Bun sets these with Windows' own API: only when compiling on Windows.
    if (platform === 'win32') {
      if (windows.icon) win.icon = path.resolve(cwd, windows.icon);
      for (const key of ['title', 'publisher', 'version', 'description', 'copyright']) {
        if (windows[key]) win[key] = windows[key];
      }
    }
    if (Object.keys(win).length > 0) compile.windows = win;
  }

  const config = {
    entrypoints: [entry],
    sourcemap: sourcemap ? 'linked' : 'none',
    compile,
  };
  if (define && typeof define === 'object' && Object.keys(define).length > 0) {
    config.define = { ...define };
  }
  if (bytecode === true) config.bytecode = true;
  if (Array.isArray(external) && external.length > 0) config.external = [...external];
  return config;
}

/**
 * Run two `Bun.build` metafile analyses inside one child `bun` process started with an empty
 * `--config=<temp>/empty-bunfig.toml` so project `bunfig.toml` `preload` scripts never run:
 *   1. `srcEntry` with `packages: 'external'` (project's own code: Core, `cli.extend`, etc.).
 *   2. `entry` with packages bundled (packages that import `@modelcontextprotocol/server`).
 *
 * The parent reads `metafile.json` directly and merges both importer lists.
 *
 * @returns {Promise<{ ok: boolean, externalImporters: string[], error?: string }>}
 */
export async function analyzeMcpServerImporters({
  bun,
  srcEntry,
  entry,
  workspaceDir,
  external,
  processManager,
  runProcess,
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-mcp-analyze-'));
  try {
    const emptyConfigPath = path.join(tmpDir, 'empty-bunfig.toml');
    const configPath = path.join(tmpDir, 'analyze-config.json');
    const metafilePath = path.join(tmpDir, 'metafile.json');
    const runnerPath = path.join(tmpDir, 'analyze.mjs');

    fs.writeFileSync(emptyConfigPath, '', 'utf8');
    const ownConfig = {
      entrypoints: [srcEntry],
      target: 'bun',
      packages: 'external',
      metafile: true,
      write: false,
    };
    const pkgConfig = {
      entrypoints: [entry],
      target: 'bun',
      metafile: true,
      write: false,
    };
    if (Array.isArray(external) && external.length > 0) {
      ownConfig.external = [...external];
      pkgConfig.external = [...external];
    }
    fs.writeFileSync(configPath, JSON.stringify({ ownConfig, pkgConfig, metafilePath }), 'utf8');

    const runnerSource = `import fs from 'node:fs';
const { ownConfig, pkgConfig, metafilePath } = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const firstErrorLine = (logs) => {
  for (const l of logs || []) {
    const msg = String(l?.message || l || '').split(/\\r?\\n/).map((s) => s.trim()).find(Boolean);
    if (msg) return msg;
  }
  return '';
};
const runOne = async (cfg) => {
  try {
    const res = await Bun.build(cfg);
    if (!res.success) {
      const msg = firstErrorLine(res.logs);
      if (msg) process.stderr.write(msg + '\\n');
      process.exit(1);
    }
    return res.metafile || {};
  } catch (err) {
    const first = firstErrorLine(err?.errors) || String(err?.message || err || '').split(/\\r?\\n/).map((s) => s.trim()).find(Boolean);
    if (first) process.stderr.write(first + '\\n');
    process.exit(1);
  }
};
const ownMetafile = await runOne(ownConfig);
const pkgMetafile = await runOne(pkgConfig);
fs.writeFileSync(metafilePath, JSON.stringify({ ownMetafile, pkgMetafile }), 'utf8');
`;
    fs.writeFileSync(runnerPath, runnerSource, 'utf8');

    const res = await runProcess(bun.file, [`--config=${emptyConfigPath}`, runnerPath], {
      cwd: workspaceDir,
      inherit: false,
      env: bun.env,
      processManager,
    });
    if (res.code !== 0 || !fs.existsSync(metafilePath)) {
      const detail = firstLine(res.stderr || res.stdout);
      return { ok: false, externalImporters: [], error: detail || `bun exited with ${res.code}` };
    }
    const { ownMetafile, pkgMetafile } = JSON.parse(fs.readFileSync(metafilePath, 'utf8'));
    const ownImporters = findExternalMcpServerImporters(ownMetafile, {
      workspaceDir,
      cwd: workspaceDir,
    });
    const pkgImporters = findExternalMcpServerImporters(pkgMetafile, {
      workspaceDir,
      cwd: workspaceDir,
      excludeEntries: [entry],
    });
    const externalImporters = [...new Set([...ownImporters, ...pkgImporters])].sort();
    return { ok: true, externalImporters };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Compile one Flownet MCP SDK v2 entry using `Bun.build({ compile })` in a child `bun` process
 * with `@modelcontextprotocol/server/_shims` replaced by the throwing stub and an empty
 * `--config=<temp>/empty-bunfig.toml` so project `bunfig.toml` `preload` scripts never run.
 */
export async function runMcpShimmedBunBuild({
  bun,
  config,
  cwd,
  inherit = false,
  processManager,
  runProcess,
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-mcp-shim-'));
  try {
    const emptyConfigPath = path.join(tmpDir, 'empty-bunfig.toml');
    const shimPath = path.join(tmpDir, 'mcp-server-shims.mjs');
    const configPath = path.join(tmpDir, 'config.json');
    const runnerPath = path.join(tmpDir, 'runner.mjs');

    fs.writeFileSync(emptyConfigPath, '', 'utf8');
    fs.writeFileSync(shimPath, MCP_SERVER_SHIM_SOURCE, 'utf8');
    fs.writeFileSync(configPath, JSON.stringify({ buildConfig: config, shimPath }), 'utf8');
    const runnerSource = `import fs from 'node:fs';
const { buildConfig, shimPath } = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const shimPlugin = {
  name: 'fnet-mcp-server-shims',
  setup(build) {
    build.onResolve({ filter: /^@modelcontextprotocol\\/server\\/_shims$/ }, () => ({ path: shimPath }));
  },
};
const formatLogs = (logs) => (logs || []).map((l) => l?.message || String(l)).join('\\n');
const res = await Bun.build({ ...buildConfig, plugins: [shimPlugin] });
if (!res.success) {
  const msg = formatLogs(res.logs);
  if (msg) process.stderr.write(msg + '\\n');
  process.exit(1);
}
`;
    fs.writeFileSync(runnerPath, runnerSource, 'utf8');

    return await runProcess(bun.file, [`--config=${emptyConfigPath}`, runnerPath], {
      cwd,
      inherit,
      env: bun.env,
      processManager,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
