/**
 * Unique-marker leftover process scanner & cleanup for scripts/process-corpus (fnetai/cli#515).
 *
 * Checks three independent signals so no process can hide:
 *   1. argv (`ps -eo pid=,ppid=,pgid=,stat=,command=` on macOS/Linux)
 *   2. env var `FNET_CORPUS_MARKER=<marker>` (`/proc/<pid>/environ` on Linux)
 *   3. heartbeat files `<heartbeatDir>/<marker>.<role>.alive` (macOS, Linux, Windows)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function parsePsLines(stdout) {
  const rows = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      stat: m[4],
      command: m[5],
    });
  }
  return rows;
}

function readLinuxEnvMarker(pid, marker) {
  try {
    const buf = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    return buf.includes(`FNET_CORPUS_MARKER=${marker}`);
  } catch {
    return false;
  }
}

export function scanMarkerProcesses(marker, { excludePids = new Set(), includeZombies = false } = {}) {
  if (process.platform === 'win32') return [];
  const res = spawnSync('ps', ['-eo', 'pid=,ppid=,pgid=,stat=,command='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 5_000,
  });
  if (res.status !== 0) return [];
  const rows = parsePsLines(res.stdout || '');
  const selfPid = process.pid;
  const matched = [];
  for (const row of rows) {
    if (row.pid === selfPid || excludePids.has(row.pid)) continue;
    if (!includeZombies && row.stat.startsWith('Z')) continue;
    const inArgv = row.command.includes(marker);
    const inEnv = !inArgv && process.platform === 'linux' && readLinuxEnvMarker(row.pid, marker);
    if (inArgv || inEnv) {
      matched.push({ ...row, matchedBy: inArgv ? 'argv' : 'env' });
    }
  }
  return matched;
}

export function snapshotHeartbeats(heartbeatDir, marker) {
  const snap = new Map();
  if (!heartbeatDir || !fs.existsSync(heartbeatDir)) return snap;
  for (const name of fs.readdirSync(heartbeatDir)) {
    if (!name.startsWith(`${marker}.`) || !name.endsWith('.alive')) continue;
    const full = path.join(heartbeatDir, name);
    try {
      const st = fs.statSync(full);
      const val = fs.readFileSync(full, 'utf8').trim();
      snap.set(name, { file: full, mtimeMs: st.mtimeMs, val });
    } catch {}
  }
  return snap;
}

export function diffActiveHeartbeats(before, after) {
  const active = [];
  for (const [name, cur] of after) {
    const prev = before.get(name);
    if (!prev || cur.val !== prev.val || cur.mtimeMs > prev.mtimeMs) {
      active.push({ name, file: cur.file, before: prev?.val ?? null, after: cur.val });
    }
  }
  return active;
}

export function cleanupMarkerProcesses(marker, opts = {}) {
  const found = scanMarkerProcesses(marker, opts);
  for (const proc of found) {
    try {
      process.kill(proc.pid, 'SIGKILL');
    } catch {}
  }
  return found;
}
