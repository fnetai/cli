/**
 * Leaves `@modelcontextprotocol/server`'s unused default Ajv validator out of compiled
 * Flownet MCP SDK v2 programs (`fnetai/cli#624`).
 *
 * Only runs for Flownet workspaces that mark `"flownet": { "mcpShim": true }` (MCP SDK v2
 * enabled and Core does not import `@modelcontextprotocol/server` itself). Uses `Bun.build`
 * with an `onResolve` plugin in a child `bun` process so the project's `tsconfig.json` stays
 * untouched and `metafile: true` catches any transitive package that also imports the SDK.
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
 * `node_modules/@modelcontextprotocol/server/` and Flownet's own CLI entry that import
 * `@modelcontextprotocol/server` (or any subpath of it).
 *
 * Self-contained so it can be serialized into the child `bun` runner script even when
 * Flownet itself runs as a compiled executable.
 *
 * @param {object} metafile
 * @param {{ entry: string, workspaceDir: string, cwd?: string }} ctx
 * @returns {string[]}
 */
export function findExternalMcpServerImporters(metafile, ctx) {
  const inputs = metafile && metafile.inputs;
  if (!inputs || typeof inputs !== 'object') return [];
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  const resolveAbs = (p) => {
    const s = String(p || '').replace(/\\/g, '/');
    if (!s) return '';
    if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) return s;
    const base = String(ctx.cwd || ctx.workspaceDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = (base ? base + '/' + s : s).split('/');
    const out = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop();
      else out.push(part);
    }
    return (base.startsWith('/') ? '/' : '') + out.join('/');
  };
  const entryAbs = resolveAbs(ctx.entry);
  const wsAbs = resolveAbs(ctx.workspaceDir).replace(/\/+$/, '');
  const cliDirPrefix = wsAbs + '/src/cli/';
  const ownBuiltEntry = wsAbs + '/dist/cli/esm/index.js';
  const ownSrcEntry = wsAbs + '/src/cli/index.js';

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
        orig.indexOf('@modelcontextprotocol/server/') === 0 ||
        impPath.indexOf('node_modules/@modelcontextprotocol/server/') !== -1
      ) {
        importsServer = true;
        break;
      }
    }
    if (!importsServer) continue;
    const abs = resolveAbs(inputKey);
    if (abs.indexOf('node_modules/@modelcontextprotocol/server/') !== -1) continue;
    if (abs === entryAbs || abs === ownBuiltEntry || abs === ownSrcEntry) continue;
    if (abs.indexOf(cliDirPrefix) === 0) continue;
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
    metafile: true,
    compile,
  };
  if (bytecode === true) config.bytecode = true;
  if (Array.isArray(external) && external.length > 0) config.external = [...external];
  return config;
}

/**
 * Compile one Flownet MCP SDK v2 entry using `Bun.build` in a child `bun` process,
 * substituting `@modelcontextprotocol/server/_shims` unless a non-CLI module imports
 * `@modelcontextprotocol/server` (detected via `metafile`).
 */
export async function runMcpShimmedBunBuild({
  bun,
  config,
  entry,
  workspaceDir,
  cwd,
  inherit = false,
  processManager,
  runProcess,
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-mcp-shim-'));
  try {
    const shimPath = path.join(tmpDir, 'mcp-server-shims.mjs');
    const configPath = path.join(tmpDir, 'config.json');
    const resultPath = path.join(tmpDir, 'result.json');
    const runnerPath = path.join(tmpDir, 'runner.mjs');

    fs.writeFileSync(shimPath, MCP_SERVER_SHIM_SOURCE, 'utf8');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ buildConfig: config, entry, workspaceDir, cwd, shimPath, resultPath }),
      'utf8'
    );
    const runnerSource = `import fs from 'node:fs';
const { buildConfig, entry, workspaceDir, cwd, shimPath, resultPath } = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const findExternalMcpServerImporters = (${findExternalMcpServerImporters.toString()});
const shimPlugin = {
  name: 'fnet-mcp-server-shims',
  setup(build) {
    build.onResolve({ filter: /^@modelcontextprotocol\\/server\\/_shims$/ }, () => ({ path: shimPath }));
  },
};
const formatLogs = (logs) => (logs || []).map((l) => l?.message || String(l)).join('\\n');
const pass1 = await Bun.build({ ...buildConfig, plugins: [shimPlugin] });
if (!pass1.success) {
  const msg = formatLogs(pass1.logs);
  if (msg) process.stderr.write(msg + '\\n');
  process.exit(1);
}
const externalImporters = findExternalMcpServerImporters(pass1.metafile, { entry, workspaceDir, cwd });
if (externalImporters.length > 0) {
  process.stderr.write(
    \`Warning: keeping @modelcontextprotocol/server default Ajv validator because \${externalImporters.join(', ')} also imports @modelcontextprotocol/server.\\n\`
  );
  const pass2 = await Bun.build(buildConfig);
  if (!pass2.success) {
    const msg = formatLogs(pass2.logs);
    if (msg) process.stderr.write(msg + '\\n');
    process.exit(1);
  }
  fs.writeFileSync(resultPath, JSON.stringify({ shimmed: false, externalImporters }));
} else {
  fs.writeFileSync(resultPath, JSON.stringify({ shimmed: true, externalImporters: [] }));
}
`;
    fs.writeFileSync(runnerPath, runnerSource, 'utf8');

    const res = await runProcess(bun.file, [runnerPath], {
      cwd,
      inherit,
      env: bun.env,
      processManager,
    });
    let meta = null;
    if (fs.existsSync(resultPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      } catch {
        meta = null;
      }
    }
    return { ...res, mcpShim: meta };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
