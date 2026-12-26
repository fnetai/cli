// ../../src/constants.js
var SPEC = Object.freeze({
  GRACE: 5000,
  LOOK: 100,
  KILL_POLL: 5,
  KILL_TRIES: 50,
  TWICE: 500,
  SETTLE_WAIT: 50,
  HEARD_WINDOW: 200,
  HEARD_POLL: 10,
  HEARD_TRIES: 8,
  SIGNALS: Object.freeze({
    SIGINT: 130,
    SIGTERM: 143,
    SIGHUP: 129,
    SIGQUIT: 131
  }),
  FNET_RUNS_ENV: "FNET_RUNS",
  FNET_RUNS_SEP: ":",
  FNET_RUN_FDS_ENV: "FNET_RUN_FDS",
  FNET_RUN_FDS_SEP: ",",
  FNET_RUN_FD_KV: "=",
  MEETING_PREFIX: "fnet-ending-"
});

// ../../src/windows.js
var builtin = (name) => process.getBuiltinModule(name);
var JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
var JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
var JOB_OBJECT_LIMIT_BREAKAWAY_OK = 2048;
var JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 8192;
var PROCESS_TERMINATE = 1;
var PROCESS_SET_QUOTA = 256;
var PROCESS_QUERY_LIMITED_INFORMATION = 4096;
var TH32CS_SNAPPROCESS = 2;
var ERROR_MORE_DATA = 234;
var INVALID_HANDLE_VALUE = 0xffffffffffffffffn;
var WIN_CLOSE_GRACE_CAP = 4000;
var WIN_POLL = 50;
var WIN_KILL_POLL = 10;
var WIN_KILL_MAX_WAIT = 1000;
var WIN_EXIT_CTRL = 130;
var TASKKILL = (pid) => ["/PID", String(pid), "/T", "/F"];
var k32;
function win() {
  if (k32 !== undefined)
    return k32;
  if (process.platform !== "win32") {
    k32 = null;
    return null;
  }
  try {
    const { dlopen, FFIType } = builtin("bun:ffi");
    k32 = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
      SetInformationJobObject: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      QueryInformationJobObject: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      TerminateJobObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.u64 },
      Process32FirstW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      QueryFullProcessImageNameW: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetSystemTimeAsFileTime: { args: [FFIType.ptr], returns: FFIType.void },
      GetConsoleProcessList: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
      GetLastError: { args: [], returns: FFIType.u32 }
    }).symbols;
  } catch {
    k32 = null;
  }
  return k32;
}
var jobs = new Map;
var keptJobs = new Set;
function isValidHandle(h) {
  return h !== 0n && h !== INVALID_HANDLE_VALUE;
}
function sleepSync(ms) {
  if (globalThis.Bun)
    Bun.sleepSync(ms);
  else
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function currentWindowsFiletime() {
  const api = win();
  if (!api)
    return null;
  const buf = new Uint8Array(8);
  api.GetSystemTimeAsFileTime(buf);
  return new DataView(buf.buffer).getBigUint64(0, true);
}
function hasWindowsConsole() {
  const api = win();
  if (!api)
    return false;
  const buf = new Uint32Array(8);
  return api.GetConsoleProcessList(buf, buf.length) > 0;
}
function selectDescendants(rootPid, rootCreatedAt, entries, snapshotAt = null) {
  if (rootCreatedAt === null || rootCreatedAt === undefined)
    return [];
  const childrenByParent = new Map;
  for (const entry of entries) {
    if (!entry || entry.pid <= 0 || entry.ppid <= 0)
      continue;
    let list = childrenByParent.get(entry.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(entry.ppid, list);
    }
    list.push(entry);
  }
  const selected = [];
  const seen = new Set([rootPid]);
  const queue = [{ pid: rootPid, createdAt: rootCreatedAt }];
  while (queue.length > 0) {
    const parent = queue.shift();
    if (parent.createdAt === null || parent.createdAt === undefined)
      continue;
    const kids = childrenByParent.get(parent.pid);
    if (!kids)
      continue;
    for (const kid of kids) {
      if (seen.has(kid.pid))
        continue;
      if (kid.createdAt === null || kid.createdAt === undefined)
        continue;
      if (kid.createdAt < parent.createdAt)
        continue;
      if (snapshotAt !== null && snapshotAt !== undefined && kid.createdAt > snapshotAt)
        continue;
      seen.add(kid.pid);
      selected.push(kid.pid);
      queue.push({ pid: kid.pid, createdAt: kid.createdAt });
    }
  }
  return selected;
}
function readCreatedAtHandle(api, h) {
  const c = new Uint8Array(8);
  const e = new Uint8Array(8);
  const k = new Uint8Array(8);
  const u = new Uint8Array(8);
  if (api.GetProcessTimes(h, c, e, k, u) === 0)
    return null;
  return new DataView(c.buffer).getBigUint64(0, true);
}
function queryJobPids(api, job) {
  let cap = 64;
  while (cap <= 65536) {
    const bytes = 8 + cap * 8;
    const buf = new Uint8Array(bytes);
    const outLen = new Uint32Array(1);
    const ok = api.QueryInformationJobObject(job, JOB_OBJECT_BASIC_PROCESS_ID_LIST, buf, bytes, outLen);
    const view = new DataView(buf.buffer);
    const assigned = view.getUint32(0, true);
    const count = view.getUint32(4, true);
    if (ok !== 0) {
      if (assigned > count && cap < 65536) {
        cap = Math.min(65536, Math.max(cap * 2, assigned + 16));
        continue;
      }
      const pids = [];
      for (let i = 0;i < count; i++) {
        const pid = Number(view.getBigUint64(8 + i * 8, true));
        if (pid > 0)
          pids.push(pid);
      }
      return pids;
    }
    if (api.GetLastError() === ERROR_MORE_DATA && cap < 65536) {
      cap = Math.min(65536, Math.max(cap * 2, assigned + 16));
      continue;
    }
    return null;
  }
  return null;
}
function isCmdExe(api, pid) {
  const h = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!isValidHandle(h))
    return false;
  try {
    const buf = new Uint16Array(512);
    const size = new Uint32Array([buf.length]);
    if (api.QueryFullProcessImageNameW(h, 0, buf, size) === 0)
      return false;
    const path = new TextDecoder("utf-16le").decode(buf.subarray(0, size[0]));
    const slash = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
    const base = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase();
    return base === "cmd.exe";
  } finally {
    api.CloseHandle(h);
  }
}
function onlyCmdLeft(api, pids) {
  if (pids.length === 0)
    return false;
  return pids.every((pid) => isCmdExe(api, pid));
}
function assignDescendantsViaToolhelp(api, job, rootPid, rootCreatedAt) {
  if (rootCreatedAt === null || rootCreatedAt === undefined)
    return 0;
  const snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!isValidHandle(snap))
    return 0;
  const snapshotAt = currentWindowsFiletime();
  if (snapshotAt === null) {
    api.CloseHandle(snap);
    return 0;
  }
  const byParent = new Map;
  try {
    const entry = new Uint8Array(568);
    const view = new DataView(entry.buffer);
    view.setUint32(0, 568, true);
    let ok = api.Process32FirstW(snap, entry);
    while (ok !== 0) {
      const pid = view.getUint32(8, true);
      const ppid = view.getUint32(32, true);
      if (pid > 0 && ppid > 0) {
        let list = byParent.get(ppid);
        if (!list) {
          list = [];
          byParent.set(ppid, list);
        }
        list.push(pid);
      }
      view.setUint32(0, 568, true);
      ok = api.Process32NextW(snap, entry);
    }
  } finally {
    api.CloseHandle(snap);
  }
  const candidates = [];
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const ppid = queue.shift();
    const kids = byParent.get(ppid);
    if (!kids)
      continue;
    for (const pid of kids) {
      if (visited.has(pid))
        continue;
      visited.add(pid);
      candidates.push({ pid, ppid });
      queue.push(pid);
    }
  }
  const handles = new Map;
  const entries = [];
  let assignedCount = 0;
  try {
    for (const { pid, ppid } of candidates) {
      const h = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (!isValidHandle(h))
        continue;
      const createdAt = readCreatedAtHandle(api, h);
      handles.set(pid, h);
      entries.push({ pid, ppid, createdAt });
    }
    const descendants = selectDescendants(rootPid, rootCreatedAt, entries, snapshotAt);
    for (const kid of descendants) {
      const h = handles.get(kid);
      if (h !== undefined && api.AssignProcessToJobObject(job, h) !== 0) {
        assignedCount += 1;
      }
    }
  } finally {
    for (const h of handles.values())
      api.CloseHandle(h);
  }
  return assignedCount;
}
function closeJob(api, job) {
  try {
    api.CloseHandle(job);
  } catch {}
}
function isConfirmedEmpty(api, job) {
  const pids = queryJobPids(api, job);
  return pids !== null && pids.length === 0;
}
async function terminateAndWaitAsync(api, entries, code = 1) {
  if (entries.length === 0)
    return;
  for (const entry of entries) {
    try {
      api.TerminateJobObject(entry.handle, code);
    } catch {}
  }
  const deadline = Date.now() + WIN_KILL_MAX_WAIT;
  let pending = [...entries];
  while (pending.length > 0 && Date.now() < deadline) {
    const next = [];
    for (const entry of pending) {
      if (isConfirmedEmpty(api, entry.handle))
        closeJob(api, entry.handle);
      else
        next.push(entry);
    }
    pending = next;
    if (pending.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, WIN_KILL_POLL));
    }
  }
  for (const entry of pending)
    closeJob(api, entry.handle);
}
function terminateAndWaitSync(api, entries, code = 1) {
  if (entries.length === 0)
    return;
  for (const entry of entries) {
    try {
      api.TerminateJobObject(entry.handle, code);
    } catch {}
  }
  const deadline = Date.now() + WIN_KILL_MAX_WAIT;
  let pending = [...entries];
  while (pending.length > 0 && Date.now() < deadline) {
    const next = [];
    for (const entry of pending) {
      if (isConfirmedEmpty(api, entry.handle))
        closeJob(api, entry.handle);
      else
        next.push(entry);
    }
    pending = next;
    if (pending.length > 0)
      sleepSync(WIN_KILL_POLL);
  }
  for (const entry of pending)
    closeJob(api, entry.handle);
}
function pruneKept(api) {
  for (const entry of [...keptJobs]) {
    if (isConfirmedEmpty(api, entry.handle)) {
      keptJobs.delete(entry);
      closeJob(api, entry.handle);
    }
  }
}
function addMarks(targetSet, marks) {
  if (!marks)
    return;
  if (typeof marks === "string") {
    if (marks)
      targetSet.add(marks);
    return;
  }
  for (const m of marks) {
    if (m)
      targetSet.add(m);
  }
}
function followOnWindows(pid, marks = null, spawnedAt = null) {
  if (!pid)
    return false;
  const existing = jobs.get(pid);
  if (existing) {
    addMarks(existing.marks, marks);
    return true;
  }
  const api = win();
  if (!api)
    return false;
  const job = api.CreateJobObjectW(null, null);
  if (!isValidHandle(job))
    return false;
  const info = new Uint8Array(144);
  new DataView(info.buffer).setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK, true);
  if (api.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, info.byteLength) === 0) {
    closeJob(api, job);
    return false;
  }
  let assigned = 0;
  let rootCreatedAt = spawnedAt;
  const proc = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (isValidHandle(proc)) {
    const ts = readCreatedAtHandle(api, proc);
    if (ts !== null)
      rootCreatedAt = ts;
    assigned = api.AssignProcessToJobObject(job, proc);
    api.CloseHandle(proc);
  }
  const descAssigned = assignDescendantsViaToolhelp(api, job, pid, rootCreatedAt);
  if (assigned === 0 && descAssigned === 0) {
    closeJob(api, job);
    return false;
  }
  const markSet = new Set;
  addMarks(markSet, marks);
  const entry = { handle: job, marks: markSet };
  if (assigned !== 0) {
    jobs.set(pid, entry);
  } else {
    keptJobs.add(entry);
  }
  return true;
}
function releaseOnWindows(pid) {
  const api = win();
  if (!api)
    return;
  const entry = jobs.get(pid);
  if (entry !== undefined) {
    jobs.delete(pid);
    if (isConfirmedEmpty(api, entry.handle))
      closeJob(api, entry.handle);
    else
      keptJobs.add(entry);
  }
  if (keptJobs.size > 0)
    pruneKept(api);
}
function hasLiveWindowsJobs() {
  const api = win();
  if (!api)
    return false;
  if (keptJobs.size > 0)
    pruneKept(api);
  for (const entry of jobs.values()) {
    if (!isConfirmedEmpty(api, entry.handle))
      return true;
  }
  return keptJobs.size > 0;
}
function windowsJobStats() {
  const api = win();
  if (api && keptJobs.size > 0)
    pruneKept(api);
  return { active: jobs.size, kept: keptJobs.size };
}
function taskkill(pid) {
  return new Promise((resolve) => {
    const killer = builtin("node:child_process").spawn("taskkill", TASKKILL(pid), { stdio: "ignore", windowsHide: true });
    killer.once("close", resolve);
    killer.once("error", resolve);
  });
}
function taskkillSync(pid) {
  builtin("node:child_process").spawnSync("taskkill", TASKKILL(pid), { stdio: "ignore", windowsHide: true });
}
function takeTargets(roots, { whole = false, mark = null } = {}) {
  const targetJobs = new Set;
  const fallbackPids = [];
  for (const root of roots) {
    const entry = jobs.get(root.pid);
    if (entry !== undefined) {
      jobs.delete(root.pid);
      targetJobs.add(entry);
    } else if (!root.ended && root.pid) {
      fallbackPids.push(root.pid);
    }
  }
  if (mark) {
    for (const [pid, entry] of [...jobs.entries()]) {
      if (entry.marks.has(mark)) {
        jobs.delete(pid);
        targetJobs.add(entry);
      }
    }
    for (const entry of [...keptJobs]) {
      if (entry.marks.has(mark)) {
        keptJobs.delete(entry);
        targetJobs.add(entry);
      }
    }
  }
  if (whole) {
    for (const [pid, entry] of [...jobs.entries()]) {
      jobs.delete(pid);
      targetJobs.add(entry);
    }
    for (const entry of [...keptJobs]) {
      keptJobs.delete(entry);
      targetJobs.add(entry);
    }
  }
  return { targetJobs, fallbackPids };
}
function isAliveWin(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
async function endOnWindows(roots, { grace = 5000, heard = false, hurry = {}, signalName = null, speakers = () => [], mark = null, whole = false } = {}) {
  const api = win();
  if (!api) {
    await Promise.all(roots.filter((root) => !root.ended).map((root) => taskkill(root.pid)));
    return;
  }
  const { targetJobs, fallbackPids } = takeTargets(roots, { whole, mark });
  if (!heard) {
    await terminateAndWaitAsync(api, [...targetJobs], 1);
    await Promise.all(fallbackPids.map((pid) => taskkill(pid)));
    return;
  }
  const numericGrace = Number.isNaN(Number(grace)) ? 5000 : Number(grace);
  const isClose = signalName === "SIGHUP";
  const effectiveGrace = isClose ? Math.min(numericGrace, WIN_CLOSE_GRACE_CAP) : numericGrace;
  const speakerCushion = isClose ? effectiveGrace : effectiveGrace + 500;
  const began = Date.now();
  const cmdOnlyStreak = new Map;
  let remainingFallbacks = fallbackPids;
  while (targetJobs.size > 0 || remainingFallbacks.length > 0) {
    const elapsed = Date.now() - began;
    const hurried = hurry.now === true;
    const expired = hurried || elapsed >= effectiveGrace;
    const activeSpeakers = new Set(typeof speakers === "function" ? speakers() : []);
    const toTerminate = [];
    for (const entry of [...targetJobs]) {
      const pids = queryJobPids(api, entry.handle);
      if (pids === null) {
        if (expired) {
          targetJobs.delete(entry);
          cmdOnlyStreak.delete(entry);
          toTerminate.push(entry);
        }
        continue;
      }
      if (pids.length === 0) {
        targetJobs.delete(entry);
        cmdOnlyStreak.delete(entry);
        closeJob(api, entry.handle);
        continue;
      }
      const hasActiveSpeaker = !hurried && activeSpeakers.size > 0 && pids.some((pid) => activeSpeakers.has(pid));
      const jobExpired = hurried || elapsed >= (hasActiveSpeaker ? speakerCushion : effectiveGrace);
      if (jobExpired) {
        targetJobs.delete(entry);
        cmdOnlyStreak.delete(entry);
        toTerminate.push(entry);
        continue;
      }
      if (onlyCmdLeft(api, pids)) {
        const streak = (cmdOnlyStreak.get(entry) ?? 0) + 1;
        if (streak >= 2) {
          targetJobs.delete(entry);
          cmdOnlyStreak.delete(entry);
          toTerminate.push(entry);
        } else {
          cmdOnlyStreak.set(entry, streak);
        }
      } else {
        cmdOnlyStreak.set(entry, 0);
      }
    }
    if (toTerminate.length > 0) {
      await terminateAndWaitAsync(api, toTerminate, WIN_EXIT_CTRL);
    }
    remainingFallbacks = remainingFallbacks.filter((pid) => isAliveWin(pid));
    if (expired && remainingFallbacks.length > 0) {
      await Promise.all(remainingFallbacks.map((pid) => taskkill(pid)));
      remainingFallbacks = [];
    }
    if (targetJobs.size > 0 || remainingFallbacks.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, WIN_POLL));
    }
  }
}
function endOnWindowsNow(roots, { whole = false, mark = null } = {}) {
  const api = win();
  if (!api) {
    for (const root of roots)
      if (!root.ended)
        taskkillSync(root.pid);
    return;
  }
  const { targetJobs, fallbackPids } = takeTargets(roots, { whole, mark });
  terminateAndWaitSync(api, [...targetJobs], 1);
  for (const pid of fallbackPids)
    taskkillSync(pid);
}

// ../../src/machine.js
var builtin2 = (name) => process.getBuiltinModule(name);
var selectedBackend = null;
var warnedPs = false;
var backend = () => selectedBackend;
function warnMacPsFallback(reason) {
  if (warnedPs || process.platform !== "darwin" || !globalThis.Bun)
    return;
  warnedPs = true;
  try {
    console.error(`[end-tree] warning: macOS kernel process reader unavailable${reason ? ` (${reason})` : ""}; falling back to ps (slower, blind to SIP-hidden origins)`);
  } catch {}
}
function readTable() {
  if (process.platform === "win32") {
    selectedBackend = "windows";
    return null;
  }
  if (process.platform === "linux") {
    const table = fromProc();
    if (table) {
      selectedBackend = "proc";
      return table;
    }
    selectedBackend = "ps";
    return fromPs();
  }
  if (mac()) {
    selectedBackend = "kernel";
    return fromKernel();
  }
  selectedBackend = "ps";
  return fromPs();
}
var knowsOrigins = () => process.platform === "darwin" && mac() !== null;
var hasPipeSupport = () => process.platform === "darwin" && mac() !== null;
function createUnitPipe() {
  return process.platform === "darwin" && mac() ? mac().createUnitPipe() : null;
}
function closeUnitPipe(unitPipe) {
  if (unitPipe && process.platform === "darwin" && mac())
    mac().closeUnitPipe(unitPipe);
}
function closeUnitPipeRead(unitPipe) {
  if (unitPipe && process.platform === "darwin" && mac())
    mac().closeUnitPipeRead(unitPipe);
}
function unitPipeHasReader(unitPipe) {
  if (!unitPipe || process.platform !== "darwin" || !mac())
    return false;
  return mac().unitPipeHasReader(unitPipe);
}
function verifyPipeFd(fd, handle) {
  if (process.platform !== "darwin" || !mac())
    return false;
  return mac().pipeHandle(process.pid, fd) === handle;
}
function hasAnyPipeHandle(pid, handles) {
  if (!handles || handles.size === 0 || process.platform !== "darwin" || !mac())
    return false;
  return mac().hasAnyPipeHandle(pid, handles);
}
function startOf(pid) {
  if (process.platform === "linux")
    return statOf(pid)?.started ?? null;
  return process.platform === "darwin" && mac() ? mac().ids(pid)?.started ?? null : null;
}
function carriers(pids, mark) {
  if (pids.length === 0)
    return [];
  if (process.platform === "linux") {
    return pids.filter((pid) => {
      try {
        return builtin2("node:fs").readFileSync(`/proc/${pid}/environ`, "latin1").includes(mark);
      } catch {
        return false;
      }
    });
  }
  if (mac())
    return pids.filter((pid) => mac().start(pid)?.includes(mark));
  const lines = ps(["eww", "-o", "pid=,command=", "-p", pids.join(",")]).split(`
`);
  return lines.filter((line) => line.includes(mark)).map((line) => Number.parseInt(line, 10));
}
var hides = (pid) => knowsOrigins() && mac().start(pid)?.includes("PATH=") === false;
function isForeground() {
  if (process.platform === "win32")
    return null;
  if (process.platform === "linux") {
    const fg = fgFromProc();
    if (fg !== null)
      return fg;
    return fgFromPs();
  }
  if (process.platform === "darwin" && mac())
    return mac().isForeground();
  return fgFromPs();
}
function procSignalMask(pid, key, number) {
  try {
    const match = new RegExp(`^${key}:\\s*([0-9a-f]+)$`, "m").exec(builtin2("node:fs").readFileSync(`/proc/${pid}/status`, "utf8"));
    if (!match)
      return null;
    const mask = BigInt(`0x${match[1]}`);
    return (mask & 1n << BigInt(number - 1)) !== 0n;
  } catch {
    return null;
  }
}
function ignores(pid, number) {
  if (process.platform === "darwin")
    return mac()?.ignores(pid, number) ?? null;
  return procSignalMask(pid, "SigIgn", number);
}
function catches(pid, number) {
  if (process.platform === "darwin")
    return mac()?.catches(pid, number) ?? null;
  return procSignalMask(pid, "SigCgt", number);
}
function signal(pid, name) {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function fgFromProc() {
  try {
    const stat = builtin2("node:fs").readFileSync("/proc/self/stat", "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (rest.length < 6)
      return null;
    const pgrp = Number(rest[2]);
    const tpgid = Number(rest[5]);
    if (!Number.isFinite(pgrp) || !Number.isFinite(tpgid))
      return null;
    return tpgid > 0 && tpgid === pgrp;
  } catch {
    return null;
  }
}
function fgFromPs() {
  try {
    const line = ps(["-o", "pid=,pgid=,tpgid=", "-p", String(process.pid)]).trim();
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s*$/.exec(line);
    if (!match)
      return null;
    const pgid = Number(match[2]);
    const tpgid = Number(match[3]);
    return tpgid > 0 && tpgid === pgid;
  } catch {
    return null;
  }
}
function statOf(pid) {
  let stat;
  try {
    stat = builtin2("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state, parent, group] = rest;
  if (rest.length < 20 || state === "Z" || state === "X")
    return null;
  return { parent: Number(parent), group: Number(group), started: rest[19], origin: null };
}
function fromProc() {
  const table = new Map;
  try {
    for (const name of builtin2("node:fs").readdirSync("/proc")) {
      const one = /^\d+$/.test(name) ? statOf(name) : null;
      if (one)
        table.set(Number(name), one);
    }
  } catch {
    return null;
  }
  return table.size > 0 ? table : null;
}
var kernel;
function mac() {
  if (kernel !== undefined)
    return kernel;
  try {
    const ffi = builtin2("bun:ffi");
    kernel = openKernel(ffi.dlopen, ffi.ptr);
    selectedBackend = "kernel";
  } catch (error) {
    kernel = null;
    selectedBackend = "ps";
    warnMacPsFallback(error instanceof Error ? error.message : String(error));
  }
  return kernel;
}
function openKernel(dlopen, ptr) {
  const isArm64 = process.arch === "arm64";
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    proc_listallpids: { args: ["ptr", "i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pidfdinfo: { args: ["i32", "i32", "i32", "ptr", "i32"], returns: "i32" },
    pipe: { args: ["ptr"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
    fcntl: isArm64 ? { args: ["i32", "i32", "u64", "u64", "u64", "u64", "u64", "u64", "i32"], returns: "i32" } : { args: ["i32", "i32", "i32"], returns: "i32" },
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "usize"], returns: "i32" }
  });
  const fcntlInt = isArm64 ? (fd, cmd, arg) => symbols.fcntl(fd, cmd, 0n, 0n, 0n, 0n, 0n, 0n, arg) : (fd, cmd, arg) => symbols.fcntl(fd, cmd, arg);
  const short = new Uint32Array(16);
  const bsd = new DataView(new ArrayBuffer(136));
  const unique = new BigUint64Array(7);
  const about = new DataView(new ArrayBuffer(648));
  const pipeFdInfo = new ArrayBuffer(184);
  const pipeFdInfoView = new DataView(pipeFdInfo);
  const pipeFdInfoBytes = new Uint8Array(pipeFdInfo);
  let fdListBuf = new ArrayBuffer(1024);
  let fdListBytes = new Uint8Array(fdListBuf);
  let fdListView = new DataView(fdListBuf);
  const ask = (mib, into) => {
    const length = new BigUint64Array([BigInt(into.byteLength)]);
    return symbols.sysctl(new Int32Array(mib), mib.length, into, length, null, 0) === 0 ? Number(length[0]) : 0;
  };
  let bytes = null;
  const all = {
    pids() {
      const room = new Int32Array(symbols.proc_listallpids(null, 0) + 256);
      return room.subarray(0, Math.max(0, symbols.proc_listallpids(room, room.byteLength)));
    },
    ids(pid) {
      if (symbols.proc_pidinfo(pid, 17, 0, unique, 56) !== 56)
        return null;
      return { started: String(unique[2]), origin: String(unique[3]) };
    },
    row(pid) {
      if (symbols.proc_pidinfo(pid, 13, 0, short, 64) !== 64 || short[3] === 5)
        return null;
      const [, parent, group] = short;
      const ids = all.ids(pid);
      return ids && { parent, group, ...ids };
    },
    start(pid) {
      bytes ??= new Uint8Array(1 << 20);
      const length = ask([1, 49, pid], bytes);
      return length > 0 ? Buffer.from(bytes.buffer, 0, length) : null;
    },
    ignores(pid, number) {
      if (ask([1, 14, 1, pid], about) !== 648)
        return null;
      return (about.getUint32(232, true) & 1 << number - 1) !== 0;
    },
    catches(pid, number) {
      if (ask([1, 14, 1, pid], about) !== 648)
        return null;
      return (about.getUint32(236, true) & 1 << number - 1) !== 0;
    },
    isForeground() {
      if (symbols.proc_pidinfo(process.pid, 3, 0, bsd.buffer, 136) !== 136)
        return null;
      const pgid = bsd.getUint32(100, true);
      const tpgid = bsd.getUint32(112, true);
      return tpgid > 0 && tpgid === pgid;
    },
    pipeHandle(pid, fd) {
      if (symbols.proc_pidfdinfo(pid, fd, 6, ptr(pipeFdInfoBytes), 184) !== 184)
        return null;
      return pipeFdInfoView.getBigUint64(160, true).toString(16);
    },
    hasAnyPipeHandle(pid, handles) {
      const needed = symbols.proc_pidinfo(pid, 1, 0, null, 0);
      if (needed <= 0)
        return false;
      const cap = needed + 64 * 8;
      if (fdListBuf.byteLength < cap) {
        fdListBuf = new ArrayBuffer(Math.max(cap, fdListBuf.byteLength * 2));
        fdListBytes = new Uint8Array(fdListBuf);
        fdListView = new DataView(fdListBuf);
      }
      const got = symbols.proc_pidinfo(pid, 1, 0, ptr(fdListBytes), fdListBuf.byteLength);
      if (got <= 0)
        return false;
      const count = Math.floor(got / 8);
      for (let i = 0;i < count; i++) {
        if (fdListView.getUint32(i * 8 + 4, true) !== 6)
          continue;
        const fd = fdListView.getInt32(i * 8, true);
        const handle = all.pipeHandle(pid, fd);
        if (handle && handles.has(handle))
          return true;
      }
      return false;
    },
    createUnitPipe() {
      const fds = new Int32Array(2);
      if (symbols.pipe(ptr(fds)) !== 0)
        return null;
      let [rfd, wfd] = fds;
      if (fcntlInt(wfd, 2, 1) === -1) {
        symbols.close(rfd);
        symbols.close(wfd);
        return null;
      }
      const hi = fcntlInt(rfd, 67, 10);
      if (hi !== -1) {
        symbols.close(rfd);
        rfd = hi;
      } else {
        fcntlInt(rfd, 2, 1);
      }
      const handle = all.pipeHandle(process.pid, rfd);
      if (!handle) {
        symbols.close(rfd);
        symbols.close(wfd);
        return null;
      }
      return { rfd, wfd, handle };
    },
    closeUnitPipeRead(unitPipe) {
      if (unitPipe.rfd >= 0) {
        symbols.close(unitPipe.rfd);
        unitPipe.rfd = -1;
      }
    },
    unitPipeHasReader(unitPipe) {
      if (unitPipe.wfd < 0)
        return false;
      if (symbols.proc_pidfdinfo(process.pid, unitPipe.wfd, 6, ptr(pipeFdInfoBytes), 184) !== 184)
        return false;
      return pipeFdInfoView.getBigUint64(168, true) !== 0n;
    },
    closeUnitPipe(unitPipe) {
      if (unitPipe.rfd >= 0) {
        symbols.close(unitPipe.rfd);
        unitPipe.rfd = -1;
      }
      if (unitPipe.wfd >= 0) {
        symbols.close(unitPipe.wfd);
        unitPipe.wfd = -1;
      }
    }
  };
  if (!all.row(process.pid))
    throw new Error("not the structures we know");
  return all;
}
function fromKernel() {
  const table = new Map;
  for (const pid of mac().pids()) {
    const one = pid > 0 ? mac().row(pid) : null;
    if (one)
      table.set(pid, one);
  }
  return table;
}
function ps(args) {
  const options = { env: { ...process.env, LC_ALL: "C" }, encoding: "utf8", timeout: 1000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 };
  const { status, stdout, pid } = builtin2("node:child_process").spawnSync("ps", args, options);
  return status === 0 ? stdout.split(`
`).filter((line) => Number.parseInt(line, 10) !== pid).join(`
`) : "";
}
function fromPs() {
  const table = new Map;
  for (const line of ps(["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="]).split(`
`)) {
    const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!found || found[4].startsWith("Z"))
      continue;
    table.set(Number(found[1]), { parent: Number(found[2]), group: Number(found[3]), started: found[5], origin: null });
  }
  return table.size > 0 ? table : null;
}

// ../../src/end-trees.js
var GRACE = SPEC.GRACE;
var LOOK = SPEC.LOOK;
var TABLE = Symbol("the next table");
var endings = new Set;
function* steps(tree, { grace = GRACE, heard = false, told, signalled = false, signalName = null, endedBySignal = () => false, speakers = () => [], hurry = {}, blind = () => {} }) {
  if (Number.isNaN(Number(grace)))
    grace = GRACE;
  const { roots } = tree;
  const running = roots.filter((root) => !root.ended);
  const began = Date.now();
  const over = () => hurry.now === true || Date.now() - began >= grace;
  for (let tries = 0;tries < SPEC.HEARD_TRIES && signalled && !heard && running.length > 0; tries++) {
    yield SPEC.HEARD_POLL;
    if (running.some(({ pid, group }) => !group && endedBySignal(pid)))
      heard = signalName || "SIGTERM";
  }
  let table = yield TABLE;
  if (!table) {
    blind();
    yield* endWithoutTable(roots, { over, heard });
    return;
  }
  const hasChildInTree = (pid) => tree.pids.some((other) => other !== pid && table.get(other)?.parent === pid);
  const tell = (pid) => {
    const who = `${pid} ${table.get(pid).started}`;
    if (!told.has(who)) {
      const useSigint = signalName === "SIGINT" && !heard && catches(pid, 2) === true && catches(pid, 15) === false && !hasChildInTree(pid);
      signal(pid, useSigint ? "SIGINT" : "SIGTERM");
    }
    told.add(who);
  };
  table = yield* look(tree, table);
  const original = new Set(tree.pids);
  const ours = table.get(process.pid)?.group;
  const heardIt = (pid) => Boolean(heard) && table.get(pid).group === ours;
  for (const { pid } of roots)
    if (tree.has(pid) && !heardIt(pid))
      tell(pid);
  if (heard === "SIGINT") {
    for (const pid of tree.pids)
      if (ignores(pid, 2))
        tell(pid);
  }
  let everybody = false;
  while (tree.pids.length > 0 && !over()) {
    everybody ||= Date.now() - began >= grace / 2;
    const speaking = new Set(speakers());
    for (const pid of tree.pids) {
      if (heardIt(pid) && !everybody)
        continue;
      const parentGone = !tree.has(table.get(pid).parent) && !tree.isRoot(pid);
      const knows = heardIt(pid) && heard === "SIGINT" && ignores(pid, 2) === false;
      if ((parentGone || everybody && original.has(pid)) && !knows && !tree.isBelow(pid, speaking))
        tell(pid);
    }
    yield LOOK;
    const next = yield TABLE;
    if (next)
      table = yield* look(tree, next);
  }
  for (let looks = 0;looks < SPEC.KILL_TRIES && tree.pids.length > 0; looks++) {
    tree.pids.forEach((pid) => signal(pid, "SIGKILL"));
    yield SPEC.KILL_POLL;
    const next = yield TABLE;
    if (next)
      yield* look(tree, next);
  }
}
function* look(tree, table) {
  tree.update(table);
  if (tree.pids.length > 0)
    return table;
  const next = (yield TABLE) ?? table;
  tree.update(next);
  return next;
}
function* endWithoutTable(roots, { over, heard }) {
  const all = roots.filter((root) => root.group || !root.ended).map(({ pid, group }) => group ? -pid : pid);
  for (const one of all)
    if (!heard || one < 0)
      signal(one, "SIGTERM");
  while (all.some((one) => signal(one, 0))) {
    if (over()) {
      for (const one of all)
        signal(one, "SIGKILL");
      return;
    }
    yield LOOK;
  }
}
var asked = null;
var nextTable = () => asked ??= new Promise((resolve) => {
  setImmediate(() => {
    asked = null;
    resolve(readTable());
  });
});
async function endTree(tree, options) {
  endings.add(tree);
  try {
    if (process.platform === "win32") {
      await endOnWindows(tree.roots, {
        grace: options?.grace,
        heard: options?.heard,
        hurry: options?.hurry,
        signalName: options?.signalName,
        speakers: options?.speakers,
        mark: options?.mark ?? null,
        whole: options?.whole === true
      });
      return;
    }
    const all = steps(tree, options);
    for (let step = all.next();!step.done; ) {
      const what = step.value;
      step = all.next(what === TABLE ? await nextTable() : await new Promise((resolve) => setTimeout(resolve, what)));
    }
  } finally {
    endings.delete(tree);
    tree.release?.();
  }
}
function block(ms) {
  if (globalThis.Bun)
    Bun.sleepSync(ms);
  else
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function endTreeNow(tree, options) {
  try {
    if (process.platform === "win32") {
      endOnWindowsNow(tree.roots, { whole: options?.whole === true, mark: options?.mark ?? null });
      return;
    }
    const all = steps(tree, options);
    for (let step = all.next();!step.done; ) {
      const what = step.value;
      if (what !== TABLE)
        block(what);
      step = all.next(what === TABLE ? readTable() : undefined);
    }
  } finally {
    tree.release?.();
  }
}

// ../../src/pipes.js
var VALID_HANDLE_RE = /^[0-9a-f]{1,16}$/;
var stepList = (step) => (Array.isArray(step) ? step : [step]).filter(Boolean);
function verifiedInheritedFds(shared) {
  if (!hasPipeSupport())
    return [];
  const raw = process.env[SPEC.FNET_RUN_FDS_ENV];
  if (!raw)
    return [];
  const ownHandles = new Set;
  if (shared.pipes) {
    for (const entry of shared.pipes)
      ownHandles.add(entry.handle);
  }
  const seenFds = new Set;
  const seenHandles = new Set;
  const out = [];
  for (const part of raw.split(SPEC.FNET_RUN_FDS_SEP)) {
    const eq = part.indexOf(SPEC.FNET_RUN_FD_KV);
    if (eq <= 0)
      continue;
    const fdStr = part.slice(0, eq);
    const handle = part.slice(eq + 1);
    if (!/^\d+$/.test(fdStr) || !VALID_HANDLE_RE.test(handle))
      continue;
    const fd = Number(fdStr);
    if (!Number.isInteger(fd) || fd < 3 || fd > 65535 || seenFds.has(fd))
      continue;
    if (ownHandles.has(handle) || seenHandles.has(handle))
      continue;
    if (!verifyPipeFd(fd, handle))
      continue;
    seenFds.add(fd);
    seenHandles.add(handle);
    out.push({ fd, handle });
  }
  return out;
}
function normalizeStdio(stdio) {
  if (Array.isArray(stdio))
    return [...stdio];
  if (stdio === "inherit" || stdio === "ignore" || stdio === "pipe")
    return [stdio, stdio, stdio];
  return ["pipe", "pipe", "pipe"];
}
function allocateChildFd(inherited, baseStdio) {
  const used = new Set(inherited.map((item) => item.fd));
  for (let i = 3;i < baseStdio.length; i++) {
    if (baseStdio[i] !== undefined)
      used.add(i);
  }
  let fd = 3;
  while (used.has(fd))
    fd++;
  return fd;
}
function prunePipes(shared) {
  if (!hasPipeSupport() || !shared.pipes || shared.pipes.size === 0)
    return;
  for (const entry of [...shared.pipes]) {
    if ((entry.held ?? 0) > 0)
      continue;
    if (!unitPipeHasReader(entry)) {
      closeUnitPipe(entry);
      shared.pipes.delete(entry);
    }
  }
}
function handlesFor(shared, step, whole = false) {
  const out = new Set;
  if (!hasPipeSupport() || !shared.pipes || shared.pipes.size === 0)
    return out;
  if (whole) {
    for (const entry of shared.pipes)
      out.add(entry.handle);
    return out;
  }
  if (!step)
    return out;
  for (const entry of shared.pipes) {
    if (entry.marks.has(step))
      out.add(entry.handle);
  }
  return out;
}
function holdHandlesFor(shared, step, whole = false) {
  const handles = new Set;
  const taken = [];
  if (hasPipeSupport() && shared.pipes && shared.pipes.size > 0 && (whole || step)) {
    for (const entry of shared.pipes) {
      if (whole || entry.marks.has(step)) {
        entry.held = (entry.held ?? 0) + 1;
        handles.add(entry.handle);
        taken.push(entry);
      }
    }
  }
  let released = false;
  const release = () => {
    if (released)
      return;
    released = true;
    if (taken.length === 0)
      return;
    for (const entry of taken) {
      entry.held = Math.max(0, (entry.held ?? 1) - 1);
    }
    prunePipes(shared);
  };
  return { handles, release };
}
function closeAllPipes(shared) {
  if (!shared.pipes || shared.pipes.size === 0)
    return;
  for (const entry of [...shared.pipes]) {
    if ((entry.held ?? 0) > 0)
      continue;
    closeUnitPipe(entry);
    shared.pipes.delete(entry);
  }
}
function startWithPipe(shared, { step, programMark, marksFn, options = {}, spawnFn }) {
  prunePipes(shared);
  const env = { ...options.env ?? process.env, [SPEC.FNET_RUNS_ENV]: marksFn(step) };
  if (!hasPipeSupport()) {
    return spawnFn({ ...options, env });
  }
  const inherited = verifiedInheritedFds(shared);
  const pipe = createUnitPipe();
  const stdio = normalizeStdio(options.stdio);
  for (const { fd } of inherited) {
    if (stdio[fd] === undefined)
      stdio[fd] = fd;
  }
  const pairs = inherited.map((item) => `${item.fd}${SPEC.FNET_RUN_FD_KV}${item.handle}`);
  if (pipe) {
    const nextFd = allocateChildFd(inherited, stdio);
    stdio[nextFd] = pipe.rfd;
    pairs.push(`${nextFd}${SPEC.FNET_RUN_FD_KV}${pipe.handle}`);
  }
  for (let i = 3;i < stdio.length; i++) {
    if (stdio[i] === undefined)
      stdio[i] = "ignore";
  }
  if (pairs.length > 0)
    env[SPEC.FNET_RUN_FDS_ENV] = pairs.join(SPEC.FNET_RUN_FDS_SEP);
  else
    delete env[SPEC.FNET_RUN_FDS_ENV];
  let child;
  let threw = false;
  try {
    child = spawnFn({ ...options, env, stdio });
    return child;
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    if (pipe) {
      closeUnitPipeRead(pipe);
      if (threw || !child || !child.pid) {
        closeUnitPipe(pipe);
      } else {
        const entry = {
          handle: pipe.handle,
          wfd: pipe.wfd,
          rfd: -1,
          marks: new Set([programMark, ...stepList(step)]),
          held: 0
        };
        shared.pipes.add(entry);
        if (typeof child.once === "function") {
          child.once("exit", () => prunePipes(shared));
        } else if (typeof child.exited?.then === "function") {
          child.exited.then(() => prunePipes(shared), () => prunePipes(shared));
        }
      }
    }
  }
}

// ../../src/tree.js
class Tree {
  #members = new Map;
  #above = new Map;
  #starts = new Set;
  #kept;
  #gone = new Set;
  #mark;
  #groups;
  #allGroups;
  #whole;
  #own;
  #handles;
  #releaseHandles;
  constructor({ roots, starts = [], mark = null, handles = null, releaseHandles = null, allGroups = new Set, whole = false, own = whole }) {
    this.roots = roots;
    this.#mark = mark;
    this.#handles = handles && handles.size > 0 ? handles : null;
    this.#releaseHandles = releaseHandles;
    this.#groups = new Set(roots.filter((root) => root.group).map((root) => root.pid));
    this.#allGroups = allGroups;
    this.#whole = whole;
    this.#own = own;
    for (const started of [...starts, ...roots.map((root) => root.started)])
      if (started)
        this.#starts.add(started);
    this.#kept = new Set(this.#starts);
  }
  #add(pid, one) {
    this.#members.set(pid, one.started);
    this.#starts.add(one.started);
    if (!this.#above.has(pid))
      this.#above.set(pid, one.parent);
  }
  update(table) {
    for (const [pid, started] of this.#members)
      if (table.get(pid)?.started !== started)
        this.#members.delete(pid);
    const ours = table.get(process.pid)?.group;
    const near = (one) => one.group === ours || this.#allGroups.has(one.group) || this.#groups.has(one.group);
    const others = new Map([...table].filter(([pid]) => pid > 1 && pid !== process.pid && !this.#members.has(pid)));
    const take = (pid) => {
      this.#add(pid, others.get(pid));
      others.delete(pid);
    };
    for (const { pid, started, group, ended } of this.roots) {
      const now = others.get(pid);
      if (!now)
        continue;
      if (started ? now.started === started : !ended)
        take(pid);
      else if (group)
        this.#groups.delete(pid);
    }
    if (this.#mark)
      carriers([...others.keys()].filter((pid) => near(others.get(pid))), this.#mark).forEach(take);
    const checkAlone = this.#whole && ours === process.pid && this.#kept.size > 0;
    const checkHandles = Boolean(this.#handles && hasPipeSupport());
    let allLiving = null;
    if (checkAlone || checkHandles) {
      allLiving = new Set([...table.values()].map((one) => one.started));
    }
    if (checkAlone) {
      const first = Math.min(...[...this.#kept].map(Number));
      const alone = Boolean(process.stdout?.isTTY);
      for (const [pid, one] of others) {
        const lost = one.origin === "1" || alone && !allLiving.has(one.origin);
        if (lost && one.parent === 1 && one.group === ours && Number(one.started) > first && hides(pid))
          take(pid);
      }
    }
    if (checkHandles) {
      for (const [pid, one] of others) {
        if (!near(one) || one.parent !== 1)
          continue;
        const lost = one.origin === "1" || !allLiving.has(one.origin);
        if (lost && hides(pid) && hasAnyPipeHandle(pid, this.#handles))
          take(pid);
      }
    }
    if (this.#own) {
      const me = table.get(process.pid);
      for (const [pid, one] of others)
        if (near(one) && (one.parent === process.pid || one.origin !== null && one.origin === me?.started))
          take(pid);
    }
    for (let grew = true;grew; ) {
      grew = false;
      for (const [pid, one] of others) {
        const comesFromUs = this.#members.has(one.parent) || this.#groups.has(one.group) || one.origin !== null && this.#starts.has(one.origin) && near(one);
        if (!comesFromUs)
          continue;
        take(pid);
        grew = true;
      }
    }
    const living = new Set(this.#members.values());
    const gone = new Set([...this.#starts].filter((one) => !living.has(one) && !this.#kept.has(one)));
    for (const one of gone)
      if (this.#gone.has(one))
        this.#starts.delete(one);
    const lines = new Set(this.pids.flatMap((pid) => this.#line(pid)));
    for (const pid of this.#above.keys())
      if (!lines.has(pid))
        this.#above.delete(pid);
    this.#gone = gone;
  }
  isBelow(pid, pids) {
    return this.#line(pid).some((one) => pids.has(one));
  }
  #line(pid) {
    const line = [];
    for (let at = pid;at !== undefined && line.length <= this.#above.size; at = this.#above.get(at))
      line.push(at);
    return line;
  }
  get starts() {
    return this.#starts;
  }
  get living() {
    return this.#members.values();
  }
  isRoot(pid) {
    return this.roots.some((root) => root.pid === pid);
  }
  has(pid) {
    return this.#members.has(pid);
  }
  release() {
    const fn = this.#releaseHandles;
    this.#releaseHandles = null;
    fn?.();
  }
  get pids() {
    return [...this.#members.keys()];
  }
}

// ../../src/program.js
var builtin3 = (name) => process.getBuiltinModule(`node:${name}`);
var SIGNALS = SPEC.SIGNALS;
var ERRORS = ["uncaughtException", "unhandledRejection"];
var isWin = () => process.platform === "win32";
var WIN_CTRL_EXIT = 3221225786;
var signalCodeOf = (name) => SIGNALS[name] ?? (name === "SIGBREAK" ? 130 : 1);
var isSignalExit = (code, sig) => sig in SIGNALS || sig === "SIGBREAK" || Object.values(SIGNALS).includes(code) || isWin() && code === WIN_CTRL_EXIT;
var allSignals = () => isWin() ? [...Object.keys(SIGNALS), "SIGBREAK"] : Object.keys(SIGNALS);
var TWICE = SPEC.TWICE;
var MAX_STARTS = 1e4;
var shared = globalThis[Symbol.for("@fnet/ending")] ??= { ending: new Set, listeners: new Set, id: null };
shared.told ??= new Set;
shared.groups ??= new Set;
shared.starts ??= new Set;
shared.hurry ??= { now: false };
shared.maxGrace ??= SPEC.GRACE;
shared.rootArmed ??= false;
shared.rootLeaves ??= false;
shared.exiting ??= false;
shared.pipes ??= new Set;
var managers = new Set;
var running = new Map;
var ownChildren = new Set;
var spawnMeta = new WeakMap;
var lastGrace = GRACE;
var struck = 0;
var first = null;
var leaving = false;
var over = null;
var ends = 0;
var last = null;
var pressed = 0;
var since = 0;
var asked2 = null;
var watchingSpawns = false;
var cleanups = new Set;
var recordGrace = (grace) => {
  const n = Number(grace);
  if (Number.isFinite(n) && n > shared.maxGrace)
    shared.maxGrace = n;
};
var report = (error) => {
  try {
    console.error(error instanceof Error ? error.stack || error.message : error);
  } catch {}
};
var newMark = () => builtin3("crypto").randomBytes(12).toString("hex");
var mark = () => shared.id ??= newMark();
function marks(step) {
  listen();
  if (running.size === 0 && ownChildren.size === 0)
    listenNoMore();
  return line(step);
}
var line = (step) => {
  const existing = (process.env[SPEC.FNET_RUNS_ENV] || "").split(SPEC.FNET_RUNS_SEP).filter(Boolean);
  const out = [...existing];
  const mine = mark();
  if (!out.includes(mine))
    out.push(mine);
  for (const one of Array.isArray(step) ? step : [step]) {
    if (one && !out.includes(one))
      out.push(one);
  }
  return out.join(SPEC.FNET_RUNS_SEP);
};
var childEnv = (env, step) => ({ ...process.env, ...env, [SPEC.FNET_RUNS_ENV]: marks(step) });
function startIn(step, options, spawnFn) {
  return startWithPipe(shared, {
    step,
    programMark: mark(),
    marksFn: marks,
    options: options || {},
    spawnFn
  });
}
function meeting() {
  const [topmost] = line().split(SPEC.FNET_RUNS_SEP);
  return { folder: builtin3("path").join(builtin3("os").tmpdir(), `${SPEC.MEETING_PREFIX}${topmost}`), ours: topmost === shared.id };
}
function speak() {
  const fs = builtin3("fs");
  const { folder, ours } = meeting();
  const file = builtin3("path").join(folder, String(process.pid));
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 448 });
    fs.writeFileSync(file, "");
  } catch {}
  return () => {
    try {
      if (ours)
        fs.rmSync(folder, { recursive: true, force: true });
      else {
        fs.unlinkSync(file);
        fs.rmdirSync(folder);
      }
    } catch {}
  };
}
function speakers() {
  try {
    return builtin3("fs").readdirSync(meeting().folder).map(Number).filter((pid) => pid !== process.pid);
  } catch {
    return [];
  }
}
var hasEnded = (child) => (child.exitCode ?? child.signalCode ?? null) !== null;
var rootOf = (child, group = false) => ({ pid: child.pid, started: hasEnded(child) ? null : startOf(child.pid), group, get ended() {
  return hasEnded(child);
} });
var treeOf = (children, { starts: before = [], mark: one = null, others = [], whole = false, own = whole, hold = false } = {}) => {
  const held = hold ? holdHandlesFor(shared, one, whole) : null;
  return new Tree({
    roots: [...children.map((child) => running.get(child)?.root ?? rootOf(child)), ...others],
    starts: [...before, ...children.flatMap((child) => [...running.get(child)?.seen?.starts ?? []])],
    mark: one,
    handles: held ? held.handles : handlesFor(shared, one, whole),
    releaseHandles: held ? held.release : null,
    allGroups: shared.groups,
    whole,
    own
  });
};
var graceOf = (children) => children.length > 0 ? Math.max(...children.map((child) => running.get(child).grace)) : lastGrace;
var blind = (children) => () => children.forEach((child) => running.get(child)?.blind?.());
async function endAll({ heard, signalled, signalName = null }) {
  const children = [...running.keys()];
  for (const child of children)
    if (!child[OURS])
      child.removeAllListeners();
  const endedBySignal = (pid) => {
    const { exitCode, signalCode } = children.find((child) => child.pid === pid);
    return isSignalExit(exitCode, signalCode);
  };
  const whole = leaving && isProgram();
  await endTree(treeOf(children, { starts: shared.starts, mark: mark(), whole, hold: true }), { grace: graceOf(children), heard, told: shared.told, signalled, signalName, endedBySignal, speakers, hurry: shared.hurry, blind: blind(children), whole });
  for (const child of children) {
    const entry = running.get(child);
    if (entry?.seen) {
      remember(entry.seen.living);
      if (entry.starts)
        rememberInto(entry.starts, entry.seen.starts);
    }
    running.delete(child);
    ownChildren.delete(child);
    if (child.pid)
      releaseOnWindows(child.pid);
  }
  prunePipes(shared);
  if (leaving && running.size === 0 && ownChildren.size === 0)
    closeAllPipes(shared);
}
var OURS = Symbol("a command that asks whether it may go on");
var isPipeline = (listener) => listener.name === "onSigInt" || listener.name === "onSigTerm";
var pipelinesEnd = async () => {
  while (Object.keys(SIGNALS).some((name) => process.listeners(name).some(isPipeline)))
    await new Promise((resolve) => setTimeout(resolve, 25));
};
function othersListen(name) {
  const others = process.listeners(name).filter((one) => !shared.listeners.has(one) && !isPipeline(one)).length;
  const signalExit = globalThis[Symbol.for("signal-exit emitter")] ?? process.__signal_exit_emitter__;
  return others > (signalExit && name in SIGNALS ? signalExit.count ?? 1 : 0);
}
function begin(name, { heard = false, signalled = name in SIGNALS || name === "SIGBREAK", leaves, end }) {
  first = name;
  last = name;
  since = Date.now();
  leaving = leaves;
  if (name !== "end")
    ends += 1;
  shared.hurry.now = false;
  const silent = speak();
  const ended = endAll({ heard, signalled, signalName: signalled ? name : null }).catch(() => {});
  shared.ending.add(ended);
  over = settle(ended).then(() => {
    silent();
    if (leaving) {
      for (const clean of cleanups)
        clean();
      end();
      return;
    }
    first = null;
    pressed = 0;
    listenNoMore({ at: "once" });
  });
}
async function settle(ours) {
  await ours;
  if (leaving) {
    let late;
    const enough = new Promise((resolve) => {
      late = setTimeout(resolve, Math.max(SPEC.GRACE, shared.maxGrace) + 2000, true);
    });
    if (first in SIGNALS || first === "SIGBREAK")
      await Promise.race([pipelinesEnd(), enough]);
    while (shared.ending.size > 0) {
      const all = [...shared.ending];
      if (await Promise.race([Promise.all(all), enough]) === true)
        break;
      for (const one of all)
        shared.ending.delete(one);
    }
    clearTimeout(late);
  }
  shared.ending.delete(ours);
  await new Promise((resolve) => setTimeout(resolve, SPEC.SETTLE_WAIT));
}
function onSignal(name) {
  if (first !== null) {
    if (first === "end" || first === "exit")
      asked2 ??= name;
    if (isWin() && name === "SIGBREAK") {
      const now = Date.now();
      if (first !== "SIGBREAK" || pressed > 0 && now - pressed >= TWICE) {
        shared.hurry.now = true;
      }
      pressed ||= now;
      return;
    }
    if (name !== "SIGINT")
      return;
    const now = Date.now();
    if (pressed > 0 && now - pressed >= TWICE)
      shared.hurry.now = true;
    pressed ||= now;
    return;
  }
  if (name === "SIGHUP" && othersListen(name))
    return;
  if (name === "SIGINT" || isWin() && name === "SIGBREAK")
    pressed = Date.now();
  const fg = name === "SIGINT" ? isForeground() : null;
  const winConsoleSig = isWin() && (name === "SIGBREAK" || name === "SIGHUP");
  begin(name, {
    heard: name === "SIGINT" && fg !== false || winConsoleSig || Date.now() - struck < SPEC.HEARD_WINDOW ? name : false,
    leaves: shared.rootLeaves || [...managers].some((manager) => manager.leaves) || !othersListen(name),
    end: () => leaveBy(name)
  });
}
function leaveBy(name) {
  done = true;
  for (const one of allSignals())
    process.off(one, listeners[one]);
  if (isWin()) {
    process.exit(signalCodeOf(name));
  }
  setTimeout(() => process.exit(SIGNALS[name]), 500);
  process.kill(process.pid, name);
}
function onError(kind, error) {
  if (othersListen(kind))
    return;
  report(error);
  if (first !== null)
    return;
  begin("error", { leaves: true, end: () => process.exit(1) });
}
var listeners = Object.fromEntries([...Object.keys(SIGNALS), "SIGBREAK"].map((name) => [name, () => onSignal(name)]));
var errorListeners = Object.fromEntries(ERRORS.map((kind) => [kind, (error) => onError(kind, error)]));
for (const one of Object.values({ ...listeners, ...errorListeners }))
  shared.listeners.add(one);
var listening = false;
var notYet = null;
var AGAIN = 2000;
var heardHere = () => isWin() ? allSignals() : Object.keys(SIGNALS).filter((name) => name !== "SIGHUP" || ignores(process.pid, 1) === false);
function listen() {
  clearTimeout(notYet);
  if (listening)
    return;
  listening = true;
  for (const name of heardHere())
    process.on(name, listeners[name]);
}
function listenNoMore({ at } = {}) {
  clearTimeout(notYet);
  const stop = () => {
    if (running.size > 0 || ownChildren.size > 0 || endings.size > 0 || first !== null || !listening)
      return;
    if (!nobodyIsLeft({ own: shared.rootArmed })) {
      stopIn(AGAIN);
      return;
    }
    listening = false;
    for (const name of allSignals())
      process.off(name, listeners[name]);
  };
  const stopIn = (ms) => {
    notYet = setTimeout(stop, ms);
    notYet.unref?.();
  };
  if (at === "once")
    return stop();
  return stopIn(150);
}
var look2 = null;
var wait = 0;
function lookIn(ms) {
  const at = Date.now() + ms;
  if (look2 && look2.at <= at)
    return;
  clearTimeout(look2?.timer);
  look2 = { at, timer: setTimeout(lookAround, ms) };
  look2.timer.unref?.();
}
function lookAround() {
  look2 = null;
  prunePipes(shared);
  const table = readTable();
  for (const { seen } of running.values())
    if (table)
      seen?.update(table);
  if (running.size === 0)
    return;
  wait = Math.min(wait * 2, 1000);
  lookIn(wait);
}
function rememberInto(set, some) {
  for (const started of some)
    set.add(started);
  for (const oldest of set) {
    if (set.size <= MAX_STARTS)
      return;
    set.delete(oldest);
  }
}
function remember(some) {
  rememberInto(shared.starts, some);
}
var watchingExit = false;
var isProgram = () => builtin3("worker_threads").isMainThread;
function watchSpawns() {
  if (watchingSpawns)
    return;
  watchingSpawns = true;
  try {
    const dc = builtin3("diagnostics_channel");
    if (typeof dc?.tracingChannel !== "function")
      return;
    const errorMonitor = builtin3("events")?.errorMonitor;
    dc.tracingChannel("child_process.spawn").subscribe({
      start(message) {
        if (message?.process) {
          const rawEnv = message.options?.env;
          const envRuns = rawEnv?.[SPEC.FNET_RUNS_ENV] ?? process.env[SPEC.FNET_RUNS_ENV] ?? "";
          const envMarks = envRuns ? String(envRuns).split(SPEC.FNET_RUNS_SEP).filter(Boolean) : [];
          spawnMeta.set(message.process, {
            detached: message.options?.detached === true,
            marks: envMarks,
            spawnedAt: isWin() ? currentWindowsFiletime() : null
          });
        }
      },
      end(message) {
        const child = message?.process;
        const meta = child ? spawnMeta.get(child) : null;
        if (!child || meta?.detached === true)
          return;
        ownChildren.add(child);
        done = false;
        if (child.pid)
          followOnWindows(child.pid, meta?.marks, meta?.spawnedAt ?? null);
        listen();
        const doneOne = () => {
          child.off?.("exit", doneOne);
          if (errorMonitor)
            child.off?.(errorMonitor, doneOne);
          ownChildren.delete(child);
          if (!running.has(child) && child.pid)
            releaseOnWindows(child.pid);
          if (ownChildren.size === 0)
            listenNoMore();
        };
        child.once("exit", doneOne);
        if (errorMonitor)
          child.once(errorMonitor, doneOne);
      }
    });
  } catch {}
}
function armRoot({ leaves = false } = {}) {
  process.env[SPEC.FNET_RUNS_ENV] = line();
  shared.rootArmed = true;
  if (leaves)
    shared.rootLeaves = true;
  watchExit();
  watchSpawns();
}
var done = false;
function onNothingLeft() {
  if (first !== null || done)
    return;
  if (running.size > 0 || ownChildren.size > 0)
    return;
  if (nobodyIsLeft()) {
    done = true;
    return;
  }
  listen();
  begin("end", {
    leaves: true,
    end() {
      if (asked2)
        return leaveBy(asked2);
      done = true;
      first = null;
      listenNoMore({ at: "once" });
      return;
    }
  });
}
function nobodyIsLeft({ own = isProgram() } = {}) {
  const tree = wholeTree([], own);
  for (let looks = 0;looks < 2; looks++) {
    const table = readTable();
    if (!table)
      return running.size === 0 && (!isWin() || !hasLiveWindowsJobs());
    tree.update(table);
    if (tree.pids.length > 0)
      return false;
  }
  return true;
}
var wholeTree = (others = [], own = isProgram(), hold = false) => treeOf([...running.keys()], { starts: shared.starts, mark: mark(), others, whole: isProgram(), own, hold });
function onExit() {
  if (done)
    return;
  try {
    const children = [...running.keys()];
    const tree = wholeTree([...endings].flatMap((one) => one.roots), isProgram(), true);
    const grace = first === null ? graceOf(children) : Math.max(0, graceOf(children) - (Date.now() - since));
    endTreeNow(tree, { grace, told: shared.told, speakers, blind: blind(children), whole: isProgram() });
  } catch (error) {
    report(error);
  }
}
function watchExit() {
  if (watchingExit)
    return;
  watchingExit = true;
  process.on("exit", onExit);
  process.on("beforeExit", onNothingLeft);
}
function atEnd(clean) {
  cleanups.add(clean);
  return () => cleanups.delete(clean);
}
function follow(child, { grace = GRACE, mark: step = null, marks: extraMarks = null, group = false, ours = false, hold = false, blind: onBlind, starts = null } = {}) {
  const release = () => forget(child);
  if (!child.pid)
    return release;
  child[OURS] = ours;
  lastGrace = grace;
  recordGrace(grace);
  done = false;
  const meta = spawnMeta.get(child);
  const mergedMarks = new Set;
  if (step)
    mergedMarks.add(step);
  if (extraMarks) {
    for (const m of extraMarks)
      if (m)
        mergedMarks.add(m);
  }
  if (meta?.marks) {
    for (const m of meta.marks)
      if (m)
        mergedMarks.add(m);
  }
  followOnWindows(child.pid, mergedMarks, meta?.spawnedAt ?? null);
  const root = rootOf(child, group);
  running.set(child, { grace, mark: step, blind: onBlind, root, starts, seen: knowsOrigins() ? new Tree({ roots: [root], allGroups: shared.groups }) : null });
  if (group)
    shared.groups.add(child.pid);
  if (root.started) {
    remember([root.started]);
    if (starts)
      rememberInto(starts, [root.started]);
  }
  if (knowsOrigins()) {
    wait = 20;
    lookIn(wait);
  }
  watchExit();
  listen();
  child.once("exit", (code, signal) => {
    if (isSignalExit(code, signal)) {
      struck = Date.now();
      setTimeout(() => {}, SPEC.SETTLE_WAIT);
    }
    if (!hold)
      release();
  });
  return release;
}
function forget(child) {
  const entry = running.get(child);
  if (entry?.seen) {
    remember(entry.seen.living);
    if (entry.starts)
      rememberInto(entry.starts, entry.seen.starts);
  }
  ownChildren.delete(child);
  const removed = running.delete(child);
  if (child.pid)
    releaseOnWindows(child.pid);
  prunePipes(shared);
  if (removed)
    listenNoMore();
}
async function endChildren(children, { grace = GRACE, mark: step = null, starts = [], silent = true } = {}) {
  recordGrace(grace);
  if (silent)
    for (const child of children)
      child.removeAllListeners();
  watchExit();
  listen();
  const ended = endTree(treeOf(children, { mark: step, starts: [...starts], hold: true }), { grace, mark: step, told: shared.told, speakers, hurry: shared.hurry, blind: blind(children) });
  const kept = ended.catch(() => {});
  shared.ending.add(kept);
  await ended.finally(() => {
    shared.ending.delete(kept);
    for (const child of children) {
      const entry = running.get(child);
      if (entry?.seen) {
        remember(entry.seen.living);
        if (entry.starts)
          rememberInto(entry.starts, entry.seen.starts);
      }
      running.delete(child);
      ownChildren.delete(child);
      if (child.pid)
        releaseOnWindows(child.pid);
    }
    prunePipes(shared);
    listenNoMore();
  });
}
function guard(manager) {
  if (managers.size === 0)
    for (const kind of ERRORS)
      process.on(kind, errorListeners[kind]);
  managers.add(manager);
}
function guardNoMore(manager) {
  if (!managers.delete(manager) || managers.size > 0)
    return;
  for (const kind of ERRORS)
    process.off(kind, errorListeners[kind]);
}
async function leave(code = 0) {
  if (shared.exiting) {
    return new Promise(() => {});
  }
  if (first !== null) {
    if (leaving && first !== "end")
      return new Promise(() => {});
    await over;
    if (shared.exiting)
      return new Promise(() => {});
    throw Object.assign(new Error(`The run was ended by ${last}.`), { code: signalCodeOf(last) });
  }
  listen();
  shared.exiting = true;
  process.exitCode = code;
  begin("exit", {
    heard: false,
    signalled: false,
    leaves: true,
    end: () => {
      setTimeout(() => {
        if (asked2)
          leaveBy(asked2);
        else
          process.exit(code);
      }, 200);
    }
  });
  return new Promise(() => {});
}

class Run {
  #began = ends;
  #fail;
  constructor(fail = (message, code) => Object.assign(new Error(message), { code })) {
    this.#fail = fail;
  }
  get isOver() {
    return this.#began < ends;
  }
  get isHeld() {
    return first !== null || this.isOver || shared.exiting;
  }
  async mayGoOn(how) {
    if (shared.exiting)
      await new Promise(() => {});
    const bySignal = how && isSignalExit(how.code, how.signal);
    if (bySignal && first === null)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (shared.exiting)
      await new Promise(() => {});
    if (first !== null) {
      if (leaving && first !== "end")
        await new Promise(() => {});
      await over;
    }
    if (shared.exiting)
      await new Promise(() => {});
    if (this.isOver)
      throw this.#fail(`The run was ended by ${last}.`, signalCodeOf(last));
  }
}

// ../../src/index.js
async function endTree2(child, { grace = GRACE } = {}) {
  await endChildren([child].flat().filter((one) => one.pid), { grace, silent: false });
}
export {
  GRACE,
  Run,
  SPEC,
  armRoot,
  atEnd,
  backend,
  childEnv,
  endTree2 as default,
  endChildren,
  follow,
  guard,
  guardNoMore,
  hasWindowsConsole,
  leave,
  marks,
  newMark,
  selectDescendants,
  startIn,
  windowsJobStats
};

//# debugId=5D437688DD7B6ADD64756E2164756E21
