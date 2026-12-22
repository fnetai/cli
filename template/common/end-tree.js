// ../src/machine.js
var builtin = (name) => process.getBuiltinModule(name);
function readTable() {
  if (process.platform === "win32")
    return null;
  if (process.platform === "linux")
    return fromProc() ?? fromPs();
  return mac() ? fromKernel() : fromPs();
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
        return builtin("node:fs").readFileSync(`/proc/${pid}/environ`, "latin1").includes(mark);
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
function isDeaf(pid) {
  if (process.platform === "darwin")
    return mac()?.ignores(pid, 2) ?? null;
  try {
    const ignored = /^SigIgn:\s*([0-9a-f]+)$/m.exec(builtin("node:fs").readFileSync(`/proc/${pid}/status`, "utf8"));
    return ignored ? (Number.parseInt(ignored[1].at(-1), 16) & 2) !== 0 : null;
  } catch {
    return null;
  }
}
function signal(pid, name) {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function endOnWindows(pid) {
  return new Promise((resolve) => {
    const killer = builtin("node:child_process").spawn("taskkill", TASKKILL(pid), { stdio: "ignore", windowsHide: true });
    killer.once("close", resolve);
    killer.once("error", resolve);
  });
}
function endOnWindowsNow(pid) {
  builtin("node:child_process").spawnSync("taskkill", TASKKILL(pid), { stdio: "ignore", windowsHide: true });
}
var TASKKILL = (pid) => ["/PID", String(pid), "/T", "/F"];
function statOf(pid) {
  let stat;
  try {
    stat = builtin("node:fs").readFileSync(`/proc/${pid}/stat`, "utf8");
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
    for (const name of builtin("node:fs").readdirSync("/proc")) {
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
    kernel = openKernel(builtin("bun:ffi").dlopen);
  } catch {
    kernel = null;
  }
  return kernel;
}
function openKernel(dlopen) {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    proc_listallpids: { args: ["ptr", "i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "usize"], returns: "i32" }
  });
  const short = new Uint32Array(16);
  const unique = new BigUint64Array(7);
  const about = new DataView(new ArrayBuffer(648));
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
  const { status, stdout } = builtin("node:child_process").spawnSync("ps", args, options);
  return status === 0 ? stdout : "";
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

// ../src/tree.js
class Tree {
  #members = new Map;
  #above = new Map;
  #starts = new Set;
  #mark;
  #groups;
  #allGroups;
  constructor({ roots, starts = [], mark = null, allGroups = new Set }) {
    this.roots = roots;
    this.#mark = mark;
    this.#groups = new Set(roots.filter((root) => root.group).map((root) => root.pid));
    this.#allGroups = allGroups;
    for (const started of [...starts, ...roots.map((root) => root.started)])
      if (started)
        this.#starts.add(started);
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
  }
  isBelow(pid, pids) {
    for (let at = pid;at !== undefined; at = this.#above.get(at))
      if (pids.has(at))
        return true;
    return false;
  }
  isRoot(pid) {
    return this.roots.some((root) => root.pid === pid);
  }
  has(pid) {
    return this.#members.has(pid);
  }
  get pids() {
    return [...this.#members.keys()];
  }
}

// ../src/end-trees.js
var GRACE = 5000;
var LOOK = 100;
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var asked = null;
var nextTable = () => asked ??= new Promise((resolve) => {
  setImmediate(() => {
    asked = null;
    resolve(readTable());
  });
});
var endings = new Set;
async function endTree(tree, options) {
  endings.add(tree);
  try {
    await end(tree, options);
  } finally {
    endings.delete(tree);
  }
}
async function end(tree, { grace = GRACE, heard = false, told, program = false, endedBySignal = () => false, speakers = () => [], hurry = {}, blind = () => {} }) {
  const { roots } = tree;
  if (process.platform === "win32")
    return Promise.all(roots.filter((root) => !root.ended).map((root) => endOnWindows(root.pid)));
  const began = Date.now();
  const over = () => hurry.now === true || Date.now() - began >= grace;
  const running = roots.filter((root) => !root.ended);
  for (let look = 0;look < 8 && program && !heard; look++) {
    await sleep(10);
    if (running.some(({ pid, group }) => !group && endedBySignal(pid)))
      heard = "SIGTERM";
  }
  let table = await nextTable();
  if (table === null) {
    blind();
    return endWithoutTable(roots, { over, heard });
  }
  const tell = (pid) => {
    const who = `${pid} ${table.get(pid).started}`;
    if (!told.has(who))
      signal(pid, "SIGTERM");
    told.add(who);
  };
  tree.update(table);
  const original = new Set(tree.pids);
  const ours = table.get(process.pid)?.group;
  const heardIt = (pid) => Boolean(heard) && table.get(pid).group === ours;
  for (const { pid } of roots)
    if (tree.has(pid) && !heardIt(pid))
      tell(pid);
  if (heard === "SIGINT") {
    for (const pid of tree.pids)
      if (isDeaf(pid))
        tell(pid);
  }
  let everybody = false;
  while (tree.pids.length > 0) {
    if (over())
      return kill(tree);
    everybody ||= Date.now() - began >= grace / 2;
    const speaking = new Set(speakers());
    for (const pid of tree.pids) {
      if (heardIt(pid) && !everybody)
        continue;
      const parentGone = !tree.has(table.get(pid).parent) && !tree.isRoot(pid);
      const knows = heardIt(pid) && heard === "SIGINT" && isDeaf(pid) === false;
      if ((parentGone || everybody && original.has(pid)) && !knows && !tree.isBelow(pid, speaking))
        tell(pid);
    }
    await sleep(LOOK);
    const next = await nextTable();
    if (next === null)
      continue;
    table = next;
    tree.update(table);
  }
  return;
}
async function kill(tree) {
  for (let look = 0;look < 50; look++) {
    if (!killWhatIsThere(tree, await nextTable()))
      return;
    await sleep(5);
  }
}
function killWhatIsThere(tree, table) {
  if (!table) {
    for (const { pid, group, ended } of tree.roots)
      if (group || !ended)
        signal(group ? -pid : pid, "SIGKILL");
    return false;
  }
  tree.update(table);
  tree.pids.forEach((pid) => signal(pid, "SIGKILL"));
  return tree.pids.length > 0;
}
async function endWithoutTable(roots, { over, heard }) {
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
    await sleep(LOOK);
  }
}
function killNow(more) {
  const trees = [...endings, ...more];
  if (process.platform === "win32") {
    for (const { roots } of trees)
      for (const { pid, ended } of roots)
        if (!ended)
          endOnWindowsNow(pid);
    return;
  }
  for (let look = 0, left = trees;look < 3 && left.length > 0; look++) {
    const table = readTable();
    left = left.filter((tree) => killWhatIsThere(tree, table));
  }
}

// ../src/program.js
var builtin2 = (name) => process.getBuiltinModule(`node:${name}`);
var SIGNALS = { SIGINT: 130, SIGTERM: 143 };
var ERRORS = ["uncaughtException", "unhandledRejection"];
var TWICE = 500;
var shared = globalThis[Symbol.for("@fnet/ending")] ??= { ending: new Set, listeners: new Set, id: null };
shared.told ??= new Set;
var managers = new Set;
var running = new Map;
var groups = new Set;
var starts = new Set;
var lastGrace = GRACE;
var struck = 0;
var first = null;
var leaving = false;
var over = null;
var ends = 0;
var last = null;
var pressed = 0;
var hurry = { now: false };
var cleanups = new Set;
var report = (error) => {
  try {
    console.error(error instanceof Error ? error.stack || error.message : error);
  } catch {}
};
var newMark = () => builtin2("crypto").randomBytes(12).toString("hex");
var mark = () => shared.id ??= newMark();
var marks = (step) => [process.env.FNET_RUNS, mark(), step].filter(Boolean).join(":");
var childEnv = (env, step) => ({ ...process.env, ...env, FNET_RUNS: marks(step) });
function meeting() {
  const [topmost] = marks().split(":");
  return { folder: builtin2("path").join(builtin2("os").tmpdir(), `fnet-ending-${topmost}`), ours: topmost === shared.id };
}
function speak() {
  const fs = builtin2("fs");
  const { folder, ours } = meeting();
  const file = builtin2("path").join(folder, String(process.pid));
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
    return builtin2("fs").readdirSync(meeting().folder).map(Number).filter((pid) => pid !== process.pid);
  } catch {
    return [];
  }
}
var hasEnded = (child) => (child.exitCode ?? child.signalCode ?? null) !== null;
var rootOf = (child, group = false) => ({ pid: child.pid, started: hasEnded(child) ? null : startOf(child.pid), group, get ended() {
  return hasEnded(child);
} });
var treeOf = (children, more) => new Tree({ roots: children.map((child) => running.get(child)?.root ?? rootOf(child)), allGroups: groups, ...more });
var blind = (children) => () => children.forEach((child) => running.get(child)?.blind?.());
async function endAll({ heard }) {
  const children = [...running.keys()];
  const grace = children.length > 0 ? Math.max(...children.map((child) => running.get(child).grace)) : lastGrace;
  for (const child of children)
    if (!child[OURS])
      child.removeAllListeners();
  const endedBySignal = (pid) => {
    const { exitCode, signalCode } = children.find((child) => child.pid === pid);
    return signalCode in SIGNALS || Object.values(SIGNALS).includes(exitCode);
  };
  await endTree(treeOf(children, { starts, mark: mark() }), { grace, heard, told: shared.told, program: true, endedBySignal, speakers, hurry, blind: blind(children) });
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
function begin(name, { heard = false, leaves, end }) {
  first = name;
  last = name;
  leaving = leaves;
  ends += 1;
  hurry = { now: false };
  const silent = speak();
  const ended = endAll({ heard }).catch(() => {});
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
      late = setTimeout(resolve, GRACE + 2000, true);
    });
    if (first in SIGNALS)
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
  await new Promise((resolve) => setTimeout(resolve, 50));
}
function onSignal(name) {
  if (first !== null) {
    if (name !== "SIGINT")
      return;
    const now = Date.now();
    if (pressed > 0 && now - pressed >= TWICE)
      hurry.now = true;
    pressed ||= now;
    return;
  }
  if (name === "SIGINT")
    pressed = Date.now();
  begin(name, {
    heard: name === "SIGINT" || Date.now() - struck < 200 ? name : false,
    leaves: [...managers].some((manager) => manager.leaves) || !othersListen(name),
    end() {
      for (const one of Object.keys(SIGNALS))
        process.off(one, listeners[one]);
      setTimeout(() => process.exit(SIGNALS[name]), 500);
      process.kill(process.pid, name);
    }
  });
}
function onError(kind, error) {
  if (othersListen(kind))
    return;
  report(error);
  if (first !== null)
    return;
  begin("error", { leaves: true, end: () => process.exit(1) });
}
var listeners = Object.fromEntries(Object.keys(SIGNALS).map((name) => [name, () => onSignal(name)]));
var errorListeners = Object.fromEntries(ERRORS.map((kind) => [kind, (error) => onError(kind, error)]));
for (const one of Object.values({ ...listeners, ...errorListeners }))
  shared.listeners.add(one);
var listening = false;
var notYet = null;
function listen() {
  clearTimeout(notYet);
  if (listening)
    return;
  listening = true;
  for (const name of Object.keys(SIGNALS))
    process.on(name, listeners[name]);
}
function listenNoMore({ at } = {}) {
  clearTimeout(notYet);
  const stop = () => {
    if (running.size > 0 || endings.size > 0 || first !== null || !listening)
      return;
    listening = false;
    for (const name of Object.keys(SIGNALS))
      process.off(name, listeners[name]);
  };
  if (at === "once")
    return stop();
  notYet = setTimeout(stop, 150);
  notYet.unref?.();
  return;
}
var watchingExit = false;
var onExit = () => killNow([...running].map(([child, { mark: step }]) => treeOf([child], { mark: step })));
function watchExit() {
  if (watchingExit)
    return;
  watchingExit = true;
  process.on("exit", onExit);
}
function atEnd(clean) {
  cleanups.add(clean);
  return () => cleanups.delete(clean);
}
function follow(child, { grace = GRACE, mark: step = null, group = false, ours = false, hold = false, blind: onBlind } = {}) {
  const release = () => forget(child);
  if (!child.pid)
    return release;
  child[OURS] = ours;
  lastGrace = grace;
  const root = rootOf(child, group);
  running.set(child, { grace, mark: step, blind: onBlind, root });
  if (group)
    groups.add(child.pid);
  if (root.started) {
    starts.add(root.started);
    if (starts.size > 1e4)
      starts.delete(starts.values().next().value);
  }
  watchExit();
  listen();
  child.once("exit", (code, signal) => {
    if (signal in SIGNALS || Object.values(SIGNALS).includes(code)) {
      struck = Date.now();
      setTimeout(() => {}, 50);
    }
    if (!hold)
      release();
  });
  return release;
}
function forget(child) {
  if (running.delete(child))
    listenNoMore();
}
async function endChildren(children, { grace = GRACE, mark: step = null, silent = true } = {}) {
  if (silent)
    for (const child of children)
      child.removeAllListeners();
  watchExit();
  listen();
  const ended = endTree(treeOf(children, { mark: step }), { grace, told: shared.told, speakers, hurry, blind: blind(children) });
  const kept = ended.catch(() => {});
  shared.ending.add(kept);
  await ended.finally(() => {
    shared.ending.delete(kept);
    for (const child of children)
      running.delete(child);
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

class Run {
  #began = ends;
  #fail;
  constructor(fail = (message, code) => Object.assign(new Error(message), { code })) {
    this.#fail = fail;
  }
  get isOver() {
    return this.#began < ends;
  }
  async mayGoOn(how) {
    const bySignal = how && ((how.signal in SIGNALS) || Object.values(SIGNALS).includes(how.code));
    if (bySignal && first === null)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (first !== null) {
      if (leaving)
        await new Promise(() => {});
      await over;
    }
    if (this.isOver)
      throw this.#fail(`The run was ended by ${last}.`, SIGNALS[last] ?? 1);
  }
}

// ../src/index.js
async function endTree2(child, { grace = GRACE } = {}) {
  await endChildren([child].flat().filter((one) => one.pid), { grace, silent: false });
}
export {
  GRACE,
  Run,
  atEnd,
  childEnv,
  endTree2 as default,
  endChildren,
  follow,
  guard,
  guardNoMore,
  marks,
  newMark
};

//# debugId=2A7AC86942361B7A64756E2164756E21
