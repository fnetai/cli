/**
 * Compiling a program into one executable file with Bun.
 *
 * What Bun 1.4.5 does, and what fbin does with it (each tried):
 * - --compile already minifies (it implies --production).
 * - --sourcemap embeds the map in the executable (compressed): a crash points at the source
 *   (app.js:1:28), not at /$bunfs/root/<name>:4:9. On by default. The .map file Bun also writes
 *   beside it is not needed and is removed.
 * - --bytecode moves parsing to build time: faster start, on request.
 * - A compiled program loads .env and bunfig.toml from the folder it runs in, unless it was
 *   compiled with --no-compile-autoload-dotenv / --no-compile-autoload-bunfig. Left as Bun's
 *   default unless asked, and written in the record so it can be seen.
 * - A target other than this machine is named bun-<os>-<arch>[-musl]; Bun downloads that
 *   runtime once.
 * - On Apple silicon a binary whose signature does not match its content is killed
 *   (fnetai/cli#19). A macOS binary compiled on a Mac is verified (codesign --verify --strict)
 *   and signed ad hoc again when it does not verify.
 *
 * Beside each binary a record is written, <binary>.fbin.json: the project's name and version,
 * the target, Bun's and the CLI's versions, the SHA-256 and the options. fbin install reads it.
 *
 * queries: how does fbin compile a program · fbin compile options · embedded source map ·
 * bytecode · .env autoload of a compiled program · <binary>.fbin.json
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runProcess as sharedRunProcess } from '../run-process.js';
import { BinErrorCode, fail } from './errors.js';
import { resolveTargets } from './targets.js';
import { readProject } from './project.js';
import {
  analyzeMcpServerImporters,
  assertMcpServerShimsExport,
  buildMcpCompileConfig,
  resolveMcpShimTarget,
  runMcpShimmedBunBuild,
} from './mcp-shim.js';

/**
 * The Bun that compiles, as { file, env }.
 * - The CLI run by Bun itself (bun bin/fbin): that Bun.
 * - Else the bun on the PATH. (Only bun.exe on Windows: Node does not start a .cmd without a
 *   shell.)
 * The CLI may itself be a compiled executable (the release binaries Homebrew installs): its own
 * file is not taken for Bun. Run as `fbin build ...` it would run fbin, exit 0 and compile
 * nothing. With BUN_BE_BUN=1 it acts as the Bun it carries, but that Bun cannot compile for
 * this machine: it copies its own file, which already holds a program ("Error writing
 * standalone module graph: InvalidObject", Bun 1.4.5). So without a bun on the PATH, fbin says
 * so.
 */
export const findBun = () => {
  const own = path.basename(process.execPath).toLowerCase();
  if (process.versions?.bun && (own === 'bun' || own === 'bun.exe')) return { file: process.execPath, env: undefined };
  const names = process.platform === 'win32' ? ['bun.exe'] : ['bun'];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).isFile()) return { file, env: undefined };
      } catch {
        // not here
      }
    }
  }
  fail(BinErrorCode.NO_BUN, 'Bun is not on the PATH, and fbin compiles with it. Install it: https://bun.com (curl -fsSL https://bun.com/install | bash)');
};

const runProcess = (file, args, { cwd, inherit = false, env, processManager } = {}) =>
  sharedRunProcess(file, args, {
    cwd,
    env,
    stdio: inherit ? 'inherit' : 'capture',
    ...(processManager !== undefined ? { processManager } : {}),
  });

export const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });

/** The file a target's binary goes to: the outfile for one target, a suffix per target else. */
const outputFor = (outfile, target, several) => {
  let file = outfile;
  if (several) {
    const ext = path.extname(outfile).toLowerCase() === '.exe' ? '.exe' : '';
    const base = ext ? outfile.slice(0, -4) : outfile;
    file = `${base}-${target.os}-${target.arch}${target.musl ? '-musl' : ''}${target.cpu ? `-${target.cpu}` : ''}`;
  }
  if (target.exe && !file.toLowerCase().endsWith('.exe')) file += '.exe';
  return file;
};

/** On a Mac: the signature of a macOS binary must match it, or Apple silicon kills it. */
const checkSignature = async (file, target) => {
  if (target.os !== 'darwin') return { signed: null };
  if (process.platform !== 'darwin') {
    return { signed: false, note: 'compiled off a Mac: verify or sign it on a Mac before it runs (codesign --force --sign - <file>)' };
  }
  const verify = () => runProcess('/usr/bin/codesign', ['--verify', '--strict', file]);
  if ((await verify()).code === 0) return { signed: 'verified' };
  const sign = await runProcess('/usr/bin/codesign', ['--force', '--sign', '-', file]);
  const again = await verify();
  if (sign.code !== 0 || again.code !== 0) {
    fail(BinErrorCode.SIGNATURE, `The signature of ${file} does not match it, and signing it again failed: ${(again.stderr || sign.stderr).trim()}. Apple silicon would kill it.`);
  }
  return { signed: 'signed-again' };
};

/**
 * Bun's arguments for `trim` (#478): `true` is `--trim`; `{ locales: ['en', 'de-AT'] }` is
 * `--trim-locales=en,de-AT` (which implies `--trim`); `false` or nothing is none.
 *
 * @param {boolean|{locales?: string[]}|undefined} trim
 * @returns {string[]}
 */
export function trimArgs(trim) {
  if (trim === undefined || trim === null || trim === false) return [];
  if (trim === true) return ['--trim'];
  if (typeof trim === 'object' && !Array.isArray(trim)) {
    const keys = Object.keys(trim).filter((key) => key !== 'locales');
    if (keys.length) fail(BinErrorCode.INVALID, `trim takes true, or { locales: [...] }; it has ${keys.map((key) => `'${key}'`).join(', ')} too.`);
    if (trim.locales === undefined) return ['--trim'];
    const locales = Array.isArray(trim.locales) ? trim.locales.map(String) : [];
    if (!locales.length || locales.some((locale) => !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale))) {
      fail(BinErrorCode.INVALID, `trim.locales is a list of locale names such as en or de-AT; it is ${JSON.stringify(trim.locales)}.`);
    }
    return [`--trim-locales=${locales.join(',')}`];
  }
  fail(BinErrorCode.INVALID, `trim takes true, or { locales: [...] }; it is ${JSON.stringify(trim)}.`);
}

/**
 * @typedef {Object} CompileOptions
 * @property {string} entry - the program's entry (a Flownet project: dist/cli/esm/index.js)
 * @property {string} outfile - where the binary goes (for several targets, a suffix is added)
 * @property {string|string[]} [targets='auto']
 * @property {boolean} [sourcemap=true]
 * @property {boolean} [bytecode=false]
 * @property {boolean} [aot=false] - compile JS/TS to machine code for this machine (Bun's --aot, experimental)
 * @property {Record<string, string>} [define] - build-time `--define` replacements passed verbatim as `key=value`
 * @property {boolean|{locales?: string[]}} [trim=true] - leave out the Bun and Node.js APIs
 *   the program never calls (Bun's --trim, experimental): about half the size. With locales,
 *   only those locales are kept (--trim-locales, which implies --trim). A call to an API that
 *   was left out throws ERR_FEATURE_REMOVED, so a trimmed binary is tested before it is shipped.
 * @property {boolean} [autoloadDotenv] - undefined: Bun's default (on)
 * @property {boolean} [autoloadBunfig] - undefined: Bun's default (on)
 * @property {string[]} [assets] - files or folders to embed
 * @property {string} [execArgv] - runtime arguments the binary starts with
 * @property {string[]} [external]
 * @property {{icon?: string, hideConsole?: boolean, title?: string, publisher?: string, version?: string, description?: string, copyright?: string}} [windows]
 * @property {string} [cwd]
 * @property {boolean} [inherit=false] - show Bun's own output
 * @property {string} [cliVersion]
 */

/**
 * Compiles a program for each target and writes its record beside it.
 * @param {CompileOptions} options
 * @returns {Promise<Array<{ target: string, file: string, record: object, note?: string }>>}
 */
export const compileBinary = async (options) => {
  const cwd = options.cwd ?? process.cwd();
  const entry = path.resolve(cwd, options.entry);
  if (!fs.existsSync(entry)) {
    fail(BinErrorCode.NOT_FOUND, `The program to compile is not there: ${entry}. Build the project first (fnode build or fnet build).`);
  }
  if (!options.outfile) fail(BinErrorCode.INVALID, 'Where the binary goes (outfile) is not said.');
  const outfile = path.resolve(cwd, options.outfile);
  const targets = resolveTargets(options.targets);
  const aot = options.aot === true;
  if (aot) {
    const cross = targets.find((t) => !t.host);
    if (cross) {
      fail(
        BinErrorCode.INVALID,
        `--aot compiles only for the system it runs on, so it cannot build target '${cross.name}'. Remove aot or build on that system.`
      );
    }
  }
  const several = targets.length > 1;
  const bun = findBun();
  const bunVersion = (await runProcess(bun.file, ['--version'], { env: bun.env })).stdout.trim() || null;
  const project = readProject(cwd);
  const entryProject = readProject(path.dirname(entry));
  const mcpShimTarget = resolveMcpShimTarget({ entry, entryProject });
  let useMcpShim = false;
  if (mcpShimTarget.eligible) {
    const analysis = await analyzeMcpServerImporters({
      bun,
      srcEntry: mcpShimTarget.srcEntry,
      entry,
      workspaceDir: entryProject.workspaceDir,
      external: options.external,
      runProcess,
    });
    if (!analysis.ok) {
      process.stderr.write(
        `Note: keeping @modelcontextprotocol/server default Ajv validator because analyzing the project failed${analysis.error ? `: ${analysis.error}` : ''}\n`
      );
    } else if (analysis.externalImporters.length > 0) {
      process.stderr.write(
        `Note: keeping @modelcontextprotocol/server default Ajv validator because ${analysis.externalImporters.join(', ')} also imports @modelcontextprotocol/server.\n`
      );
    } else {
      assertMcpServerShimsExport(entryProject.workspaceDir);
      useMcpShim = true;
    }
  }
  const sourcemap = options.sourcemap !== false;
  const bytecode = options.bytecode === true;
  const trimOption = options.trim === undefined ? true : options.trim;
  const trim = trimArgs(trimOption);
  // Bun's --aot ignores --sourcemap (printing a warning) and disables .env and bunfig.toml autoload by default.
  const effectiveSourcemap = aot ? false : sourcemap;
  const effectiveAutoloadDotenv = options.autoloadDotenv !== undefined
    ? options.autoloadDotenv
    : (aot ? true : undefined);
  const effectiveAutoloadBunfig = options.autoloadBunfig !== undefined
    ? options.autoloadBunfig
    : (aot && trim.length === 0 ? true : undefined);
  const defineEntries = options.define && typeof options.define === 'object'
    ? Object.entries(options.define).filter(([k, v]) => typeof k === 'string' && k && v !== undefined)
    : [];
  const defineMap = defineEntries.length > 0
    ? Object.fromEntries(defineEntries.map(([k, v]) => [k, String(v)]))
    : undefined;

  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const results = [];
  for (const target of targets) {
    const file = outputFor(outfile, target, several);
    const args = ['build', entry, '--compile', `--outfile=${file}`];
    if (!target.host) args.push(`--target=${target.name}`);
    if (effectiveSourcemap) args.push('--sourcemap');
    if (bytecode) args.push('--bytecode');
    if (aot) args.push('--aot');
    args.push(...trim);
    if (effectiveAutoloadDotenv === false) args.push('--no-compile-autoload-dotenv');
    if (effectiveAutoloadDotenv === true) args.push('--compile-autoload-dotenv');
    if (effectiveAutoloadBunfig === false) args.push('--no-compile-autoload-bunfig');
    if (effectiveAutoloadBunfig === true) args.push('--compile-autoload-bunfig');
    for (const [k, v] of defineEntries) args.push(`--define=${k}=${String(v)}`);
    for (const asset of options.assets ?? []) args.push(`--asset=${path.resolve(cwd, asset)}`);
    if (options.execArgv) args.push(`--compile-exec-argv=${options.execArgv}`);
    for (const pkg of options.external ?? []) args.push(`--external=${pkg}`);
    if (target.os === 'windows') {
      const windows = options.windows ?? {};
      if (windows.hideConsole) args.push('--windows-hide-console');
      // Bun sets these with Windows' own API: only when compiling on Windows.
      if (process.platform === 'win32') {
        if (windows.icon) args.push(`--windows-icon=${path.resolve(cwd, windows.icon)}`);
        for (const key of ['title', 'publisher', 'version', 'description', 'copyright']) {
          if (windows[key]) args.push(`--windows-${key}=${windows[key]}`);
        }
      }
    }

    // An earlier binary is taken away first: what is there after the build is what was built.
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.fbin.json`, { force: true });
    const started = Date.now();
    let result;
    if (useMcpShim) {
      const mcpConfig = buildMcpCompileConfig({
        entry,
        outfile: file,
        target,
        sourcemap: effectiveSourcemap,
        bytecode,
        aot,
        define: defineMap,
        trimOption,
        autoloadDotenv: effectiveAutoloadDotenv,
        autoloadBunfig: effectiveAutoloadBunfig,
        assets: options.assets,
        execArgv: options.execArgv,
        external: options.external,
        windows: options.windows,
        cwd,
      });
      result = await runMcpShimmedBunBuild({
        bun,
        config: mcpConfig,
        cwd,
        inherit: options.inherit,
        runProcess,
      });
    } else {
      result = await runProcess(bun.file, args, { cwd, inherit: options.inherit, env: bun.env });
    }
    if (result.code !== 0 || !fs.existsSync(file)) {
      fail(BinErrorCode.COMPILE_FAILED, `Compiling ${entry} for ${target.name} failed (bun exited with ${result.code}${fs.existsSync(file) ? '' : ', and wrote no binary'})${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`, { command: [bun.file, ...args], stdout: result.stdout, stderr: result.stderr });
    }
    // The map is in the binary; the copy Bun writes beside it is not needed. Only that copy,
    // written by this build, is removed.
    if (effectiveSourcemap) {
      for (const map of [`${file}.map`, `${file.replace(/\.exe$/i, '')}.map`]) {
        try {
          if (fs.statSync(map).mtimeMs >= started - 1000) fs.rmSync(map, { force: true });
        } catch {
          // not written
        }
      }
    }
    if (target.os !== 'windows' && process.platform !== 'win32') fs.chmodSync(file, 0o755);

    const signature = await checkSignature(file, target);
    const stat = fs.statSync(file);
    const record = {
      written: 'fbin compile',
      name: project.name,
      version: project.version,
      project: project.name,
      projectDir: project.dir,
      entry,
      target: target.name,
      host: target.host,
      bun: bunVersion,
      cli: options.cliVersion ?? process.env.FNET_CLI_VERSION ?? null,
      size: stat.size,
      sha256: await sha256(file),
      builtAt: new Date().toISOString(),
      sourcemap: effectiveSourcemap,
      bytecode,
      ...(aot ? { aot: true } : {}),
      ...(trim.length ? { trim: trimOption?.locales ? { locales: trimOption.locales.map(String) } : true } : {}),
      autoload: {
        dotenv: options.autoloadDotenv ?? (aot ? 'on (preserved with --aot)' : 'bun default (on)'),
        // Bun loads bunfig.toml by default, but not from a binary compiled with --trim or --aot.
        bunfig: options.autoloadBunfig ?? (trim.length ? 'bun default with --trim (off)' : aot ? 'on (preserved with --aot)' : 'bun default (on)')
      },
      ...(Array.isArray(options.protocols) && options.protocols.length > 0 ? { protocols: options.protocols } : {}),
      ...(options.runtime ? { runtime: options.runtime } : {}),
      ...(typeof options.relocatable === 'boolean' ? { relocatable: options.relocatable } : {}),
      ...(signature.signed ? { signature: signature.signed } : {})
    };
    fs.writeFileSync(`${file}.fbin.json`, `${JSON.stringify(record, null, 2)}\n`);
    results.push({ target: target.name, file, record, ...(signature.note ? { note: signature.note } : {}) });
  }
  return results;
};

/** The record compile wrote beside a binary, when it is there and still describes the file. */
export const readCompileRecord = async (file) => {
  const recordFile = `${file}.fbin.json`;
  if (!fs.existsSync(recordFile)) return null;
  try {
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    // A record says which file it describes by its hash; one without, or for another file, is
    // not taken.
    if (typeof record.sha256 !== 'string' || record.sha256 !== (await sha256(file))) return null;
    return record;
  } catch {
    return null;
  }
};
