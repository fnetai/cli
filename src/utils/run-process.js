/**
 * The one subprocess door for the Flownet CLI (G9).
 *
 * Every non-interactive CLI spawn goes through `runProcess()` / `runSelf()`, tracked by the
 * active `@fnet/shell-flow` `ProcessManager` (`@fnet/end-tree`).
 * Interactive pass-through shells (`express enter`) call `runPassThrough()` explicitly.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { startIn } from '@fnet/end-tree';

/**
 * Buffer streamed text and emit redacted output line by line (holding back the last
 * unfinished line until a newline arrives or `flush()` is called) so a secret split
 * across adjacent chunks is still redacted before being written.
 * @param {(chunk: string) => void} writeFn
 * @param {(text: string) => string} redactFn
 */
export function createLineRedactor(writeFn, redactFn) {
  let pending = '';
  return {
    push(text) {
      if (!text) return;
      pending += text;
      const nl = pending.lastIndexOf('\n');
      if (nl !== -1) {
        writeFn(redactFn(pending.slice(0, nl + 1)));
        pending = pending.slice(nl + 1);
      }
    },
    flush() {
      if (pending) {
        writeFn(redactFn(pending));
        pending = '';
      }
    },
  };
}

const newMark = () => crypto.randomBytes(12).toString('hex');

let cliProcessManager = null;

export function setCliProcessManager(pm) {
  cliProcessManager = pm || null;
}

export function getCliProcessManager() {
  return cliProcessManager;
}

/**
 * Quote-aware argument splitter (e.g. for `npm_install_flags`).
 * Supports single quotes, double quotes, and backslash escapes outside single quotes.
 */
export function splitArgs(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const args = [];
  let cur = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length && ['"', '\\', '$', '`'].includes(raw[i + 1])) {
        cur += raw[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      cur += raw[++i];
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new Error(`Unclosed quote (${quote}) in arguments: ${raw}`);
  }
  if (inToken) args.push(cur);
  return args;
}

function resolveWindowsCmd(command) {
  if (process.platform !== 'win32') return null;
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const check = (candidate) => {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
    return null;
  };
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    const ext = path.extname(command).toLowerCase();
    if (ext === '.cmd' || ext === '.bat') return check(command);
    if (!ext) {
      for (const e of ['.cmd', '.bat']) {
        const hit = check(command + e);
        if (hit) return hit;
      }
    }
    return null;
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const e of exts) {
      const hit = check(path.join(dir, command + e));
      if (hit) {
        const ext = path.extname(hit).toLowerCase();
        return ext === '.cmd' || ext === '.bat' ? hit : null;
      }
    }
  }
  return null;
}

function quoteWindowsCmdArg(arg, command) {
  const s = String(arg);
  if (s === '') return '""';
  // cmd.exe expands %VAR% even inside double quotes; %% only escapes inside a batch file, not on `cmd /c`.
  // Never print the argument value itself (may contain a secret).
  if (s.includes('%')) {
    throw new Error(
      `Cannot invoke Windows .cmd/.bat safely for "${command}" through cmd.exe because an argument contains '%' (cmd.exe expands %VAR% even inside quotes)`
    );
  }
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

function prepareSpawn(command, args, shell) {
  if (shell) return { file: command, argv: args, shell: true };
  if (process.platform === 'win32') {
    const cmdFile = resolveWindowsCmd(command);
    if (cmdFile) {
      const cmdExe = process.env.ComSpec || 'cmd.exe';
      const line = [quoteWindowsCmdArg(cmdFile, command), ...args.map((a) => quoteWindowsCmdArg(a, command))].join(' ');
      return { file: cmdExe, argv: ['/d', '/s', '/c', `"${line}"`], shell: false, windowsVerbatimArguments: true };
    }
  }
  return { file: command, argv: args, shell: false };
}

/**
 * Run a non-interactive subprocess owned by the CLI's ProcessManager (`@fnet/end-tree`).
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {object} [options.env]
 * @param {'inherit'|'capture'|'stream'|'pipe-out-inherit-err'} [options.stdio='capture']
 * @param {boolean} [options.streamStderr=false]
 * @param {boolean} [options.shell=false]
 * @param {boolean} [options.windowsHide]
 * @param {boolean} [options.throwOnError=false]
 * @param {boolean} [options.rejectOnSpawnError=false]
 * @param {number} [options.grace]
 * @param {object} [options.processManager]
 * @param {(text: string) => string} [options.redact]
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
 */
export function runProcess(command, args = [], {
  cwd,
  env,
  stdio = 'capture',
  streamStderr = false,
  shell = false,
  windowsHide = process.platform === 'win32',
  throwOnError = false,
  rejectOnSpawnError = false,
  grace,
  processManager = cliProcessManager,
  redact,
} = {}) {
  const spawnStdio =
    stdio === 'inherit' ? 'inherit'
      : stdio === 'pipe-out-inherit-err' ? ['ignore', 'pipe', 'inherit']
        : ['ignore', 'pipe', 'pipe'];
  const prepared = prepareSpawn(command, args, shell);
  const mark = newMark();
  const mergedEnv = env ? { ...process.env, ...env } : process.env;
  const useRedact = typeof redact === 'function';
  const outDecoder = useRedact ? new StringDecoder('utf8') : null;
  const errDecoder = useRedact ? new StringDecoder('utf8') : null;
  const outRedactor = useRedact && stdio === 'stream'
    ? createLineRedactor((text) => process.stdout.write(text), redact)
    : null;
  const errRedactor = useRedact && (stdio === 'stream' || streamStderr)
    ? createLineRedactor((text) => process.stderr.write(text), redact)
    : null;
  const flushStreams = () => {
    if (!useRedact) return;
    const remOut = outDecoder.end();
    const remErr = errDecoder.end();
    if (remOut) {
      stdout += remOut;
      outRedactor?.push(remOut);
    }
    if (remErr) {
      stderr += remErr;
      errRedactor?.push(remErr);
    }
    outRedactor?.flush();
    errRedactor?.flush();
  };
  let stdout = '';
  let stderr = '';
  return new Promise((resolve, reject) => {
    const child = startIn(
      mark,
      {
        cwd,
        env: mergedEnv,
        stdio: spawnStdio,
        shell: prepared.shell,
        windowsHide,
        ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (opts) => spawn(prepared.file, prepared.argv, opts)
    );

    if (processManager) {
      const trackOpts = grace !== undefined ? { mark, grace, silent: false } : { mark, silent: false };
      processManager.track(child, trackOpts);
    }

    child.stdout?.on('data', (chunk) => {
      if (useRedact) {
        const text = outDecoder.write(chunk);
        stdout += text;
        outRedactor?.push(text);
        return;
      }
      const text = chunk.toString();
      stdout += text;
      if (stdio === 'stream') process.stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (useRedact) {
        const text = errDecoder.write(chunk);
        stderr += text;
        errRedactor?.push(text);
        return;
      }
      const text = chunk.toString();
      stderr += text;
      if (stdio === 'stream' || streamStderr) process.stderr.write(chunk);
    });

    child.on('error', (error) => {
      flushStreams();
      const safeOut = useRedact ? redact(stdout) : stdout;
      const safeErr = useRedact ? redact(stderr || String(error.message)) : (stderr || String(error.message));
      if (rejectOnSpawnError || throwOnError) {
        reject(error);
        return;
      }
      resolve({ code: 127, signal: null, stdout: safeOut, stderr: safeErr });
    });

    child.on('close', (code, signal) => {
      flushStreams();
      const safeOut = useRedact ? redact(stdout) : stdout;
      const safeErr = useRedact ? redact(stderr) : stderr;
      const result = { code: code ?? (signal ? null : 1), signal: signal ?? null, stdout: safeOut, stderr: safeErr };
      if (throwOnError && result.code !== 0) {
        const err = new Error(`${command} exited with code ${result.code ?? result.signal}${safeErr ? `: ${safeErr.trim()}` : ''}`);
        err.code = result.code;
        err.signal = result.signal;
        err.stdout = safeOut;
        err.stderr = safeErr;
        reject(err);
        return;
      }
      resolve(result);
    });
  });
}

/**
 * Invoke this exact CLI process (never a stale `fnet`/`fnode` from PATH).
 */
export function runSelf(args = [], options = {}) {
  const isCompiled = !process.argv[1] || process.argv[1].startsWith('/$bunfs/') || process.argv[1].startsWith('B:\\~BUN\\');
  const command = process.execPath;
  const argv = isCompiled ? args : [process.argv[1], ...args];
  return runProcess(command, argv, options);
}

/**
 * Explicit G9 pass-through for interactive terminal shells (`express enter`).
 * Does NOT track the child or hijack terminal signals.
 */
export function runPassThrough(command, args = [], { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: 'inherit',
      shell: false,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code: code ?? 0, signal: signal ?? null }));
  });
}
