#!/usr/bin/env bun
/**
 * Runs `bun test <args>` against a local ephemeral npm registry serving packed
 * `@fnet/end-tree@0.3.0` and `@fnet/shell-flow@0.8.0` without modifying the tests themselves.
 *
 * Usage:
 *   bun scripts/process-corpus/run-with-local-registry.mjs --end-tree <dir> --shell-flow <dir> -- <bun test args...>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { startLocalRegistry } from './local-registry.mjs';

function parseArgs(argv) {
  let endTree = '';
  let shellFlow = '';
  const testArgs = [];
  let afterDash = false;
  for (let i = 0; i < argv.length; i++) {
    if (afterDash) {
      testArgs.push(argv[i]);
    } else if (argv[i] === '--') {
      afterDash = true;
    } else if (argv[i] === '--end-tree' && argv[i + 1]) {
      endTree = path.resolve(argv[++i]);
    } else if (argv[i] === '--shell-flow' && argv[i + 1]) {
      shellFlow = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown option: ${argv[i]}`);
    }
  }
  if (!endTree || !shellFlow || testArgs.length === 0) {
    throw new Error('Usage: bun scripts/process-corpus/run-with-local-registry.mjs --end-tree <dir> --shell-flow <dir> -- <bun test args...>');
  }
  return { endTree, shellFlow, testArgs };
}

async function main() {
  const { endTree, shellFlow, testArgs } = parseArgs(process.argv.slice(2));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-test-reg-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const bunCache = path.join(tmpRoot, 'bun-cache');
  const reg = await startLocalRegistry({ endTreeDir: endTree, shellFlowDir: shellFlow });
  const env = reg.envFor(process.env, fakeHome, bunCache);

  const cargoProbe = spawnSync('cargo', ['--version'], { env, encoding: 'utf8' });
  if (cargoProbe.error?.code !== 'ENOENT' && cargoProbe.status !== 0) {
    await reg.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    throw new Error(
      `cargo is on PATH but failed to run under local registry env (status=${cargoProbe.status}): ` +
      `${(cargoProbe.stderr || cargoProbe.stdout || cargoProbe.error?.message || '').trim()}`
    );
  }

  const wrapperPreload = path.join(tmpRoot, 'wrap-spawn-preload.js');
  fs.writeFileSync(
    wrapperPreload,
    `import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const LOCAL_PRELOAD = ${JSON.stringify(reg.preloadPath)};
const EXPECTED_SF = ${JSON.stringify(reg.shellFlowVersion)};
const EXPECTED_ET = ${JSON.stringify(reg.endTreeVersion)};
const origSpawnSync = cp.spawnSync;
cp.spawnSync = function wrappedSpawnSync(cmd, args, opts) {
  const entry = Array.isArray(args) && args.length >= 2 ? String(args[0]).replaceAll('\\\\', '/') : '';
  const isFnetBuild = cmd === process.execPath && entry.endsWith('/fnet-cli/index.js') && args[1] === 'build';
  if (!isFnetBuild) return origSpawnSync.call(this, cmd, args, opts);
  const res = origSpawnSync.call(this, cmd, ['--preload', LOCAL_PRELOAD, ...args], opts);
  if (res.status === 0 && opts?.cwd) {
    const wsCandidates = [
      path.join(opts.cwd, '.workspace', 'bun'),
      path.join(opts.cwd, '.workspace'),
    ];
    const sfPkg = wsCandidates
      .map((ws) => path.join(ws, 'node_modules', '@fnet', 'shell-flow', 'package.json'))
      .find((p) => fs.existsSync(p));
    if (sfPkg) {
      const wsDir = path.resolve(path.dirname(sfPkg), '..', '..', '..');
      const sfVer = JSON.parse(fs.readFileSync(sfPkg, 'utf8')).version;
      if (sfVer !== EXPECTED_SF) throw new Error(\`Local registry test expected @fnet/shell-flow@\${EXPECTED_SF}, got \${sfVer}\`);
      const etCandidates = [
        path.join(wsDir, 'node_modules', '@fnet', 'end-tree', 'package.json'),
        path.join(wsDir, 'node_modules', '@fnet', 'shell-flow', 'node_modules', '@fnet', 'end-tree', 'package.json'),
      ];
      const etPkg = etCandidates.find((p) => fs.existsSync(p));
      if (!etPkg) throw new Error(\`Local registry test missing @fnet/end-tree under \${wsDir}\`);
      const etVer = JSON.parse(fs.readFileSync(etPkg, 'utf8')).version;
      if (etVer !== EXPECTED_ET) throw new Error(\`Local registry test expected @fnet/end-tree@\${EXPECTED_ET}, got \${etVer}\`);
      console.error(\`[local-registry] verified \${path.basename(opts.cwd)}: @fnet/shell-flow@\${sfVer}, @fnet/end-tree@\${etVer}\`);
    }
  }
  return res;
};
syncBuiltinESMExports();
`,
    'utf8'
  );

  console.log(
    `Local registry active at ${reg.url} ` +
    `(@fnet/end-tree@${reg.endTreeVersion} from ${reg.packedFrom.endTree}, ` +
    `@fnet/shell-flow@${reg.shellFlowVersion} from ${reg.packedFrom.shellFlow})`
  );
  try {
    const exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['test', '--preload', wrapperPreload, ...testArgs], {
        cwd: process.cwd(),
        env,
        stdio: 'inherit',
      });
      child.once('exit', (code, sig) => resolve(code ?? (sig ? 1 : 0)));
    });
    process.exitCode = exitCode;
  } finally {
    await reg.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
