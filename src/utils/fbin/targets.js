/**
 * Where a binary is compiled for.
 *
 * Bun names a target bun-<os>-<arch>[-musl]: bun-darwin-arm64, bun-linux-x64,
 * bun-linux-arm64-musl, bun-windows-x64, ... (Bun 1.4.5; x64 picks AVX2 or AVX-512 when it runs,
 * so -baseline and -modern are accepted and mean the same binary). fbin takes that name, or the
 * same without "bun-" (linux-x64), or "auto" for this machine. 0.x of fbin offered linux, macos
 * and windows and passed them on, which Bun refuses ("Invalid Argument"); they are read as that
 * system on this machine's architecture.
 *
 * queries: which targets can fbin compile for · cross-compile a Flownet program · bun-darwin-arm64
 */

import { BinErrorCode, fail } from './errors.js';

const OS = { linux: 'linux', darwin: 'darwin', macos: 'darwin', mac: 'darwin', windows: 'windows', win32: 'windows', win: 'windows' };
const ARCH = { x64: 'x64', amd64: 'x64', 'x86_64': 'x64', arm64: 'arm64', aarch64: 'arm64' };
const CPU = new Set(['baseline', 'modern']);

/** This machine, as a target. */
export const hostTarget = () => ({
  os: OS[process.platform] ?? process.platform,
  arch: ARCH[process.arch] ?? process.arch,
  musl: false
});

/**
 * @typedef {Object} Target
 * @property {string} os - linux, darwin or windows
 * @property {string} arch - x64 or arm64
 * @property {boolean} musl
 * @property {string|null} cpu - baseline or modern, when named
 * @property {string} name - bun-<os>-<arch>[-musl][-cpu]
 * @property {boolean} host - this machine: compiled without --target, natively
 * @property {boolean} exe - a Windows program (.exe)
 */

/** @returns {Target} */
export const resolveTarget = (input = 'auto') => {
  const text = String(input ?? 'auto').trim().toLowerCase();
  const host = hostTarget();
  let os;
  let arch;
  let musl = false;
  let cpu = null;

  if (text === '' || text === 'auto' || text === 'host') {
    ({ os, arch } = host);
  } else if (OS[text]) {
    os = OS[text];
    arch = host.arch;
  } else {
    for (const part of text.replace(/^bun-/, '').split('-')) {
      if (OS[part] && !os) os = OS[part];
      else if (ARCH[part] && !arch) arch = ARCH[part];
      else if (part === 'musl') musl = true;
      else if (CPU.has(part)) cpu = part;
      else fail(BinErrorCode.INVALID, `'${input}' is not a target: write auto, or <os>-<arch>[-musl] as bun-linux-x64, darwin-arm64, windows-x64, linux-arm64-musl.`);
    }
    if (!os) fail(BinErrorCode.INVALID, `The target '${input}' names no system (linux, darwin, windows).`);
    arch ??= host.arch;
  }
  if (musl && os !== 'linux') fail(BinErrorCode.INVALID, `The target '${input}': musl is a Linux C library.`);

  const name = `bun-${os}-${arch}${musl ? '-musl' : ''}${cpu ? `-${cpu}` : ''}`;
  return { os, arch, musl, cpu, name, host: os === host.os && arch === host.arch && !musl && !cpu, exe: os === 'windows' };
};

/** Several targets: a list, or a text with commas. */
export const resolveTargets = (input) => {
  const list = Array.isArray(input) ? input : String(input ?? 'auto').split(',');
  const seen = new Map();
  for (const item of list.map((part) => String(part).trim()).filter(Boolean)) {
    const target = resolveTarget(item);
    seen.set(target.name, target);
  }
  return seen.size > 0 ? [...seen.values()] : [resolveTarget('auto')];
};
