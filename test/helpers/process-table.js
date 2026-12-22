// Preload (`bun --preload`) for a built flow: changes what it is told about the machine's processes, to make
// a moment that is rare on a quiet machine happen every time.
//   FNET_TEST_TABLE_LATE_MS    a list is handed over so much later than it was read
//   FNET_TEST_TABLE_NO_ORPHANS an async list does not show processes whose parent is 1 (the last, sync look does)
//   FNET_TEST_TABLE_NONE       there is no list at all
//   FNET_TEST_TABLE_LOG        a file that gets one line for each async list
const LATE_MS = Number(process.env.FNET_TEST_TABLE_LATE_MS || 0);
const NO_ORPHANS = Boolean(process.env.FNET_TEST_TABLE_NO_ORPHANS);
const NONE = Boolean(process.env.FNET_TEST_TABLE_NONE);
const LOG = process.env.FNET_TEST_TABLE_LOG;

const fs = process.getBuiltinModule('node:fs');
const cp = process.getBuiltinModule('node:child_process');
const late = () => new Promise((resolve) => setTimeout(resolve, LATE_MS));
const read = () => LOG && fs.appendFileSync(LOG, 'read\n');

// Linux: every `/proc/<pid>/stat` is read when `/proc` is listed, and given out after the wait.
const { readdir, readFile } = fs.promises;
const { readdirSync } = fs;
const stats = new Map();
fs.promises.readdir = async function (dir, ...rest) {
  if (dir === '/proc' && NONE) throw new Error('no /proc');
  const names = await readdir.call(this, dir, ...rest);
  if (dir !== '/proc') return names;
  read();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat = '';
    try {
      stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
    } catch {}
    const parent = stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[1];
    stats.set(`/proc/${name}/stat`, NO_ORPHANS && parent === '1' ? '' : stat);
  }
  await late();
  return names;
};
fs.promises.readFile = function (file, ...rest) {
  return stats.has(file) ? Promise.resolve(stats.get(file)) : readFile.call(this, file, ...rest);
};
fs.readdirSync = function (dir, ...rest) {
  if (dir === '/proc' && NONE) throw new Error('no /proc');
  return readdirSync.call(this, dir, ...rest);
};

// Elsewhere: `ps`.
const { spawn, spawnSync } = cp;
cp.spawnSync = function (command, ...rest) {
  return spawnSync.call(this, command === 'ps' && NONE ? 'ps-is-not-there' : command, ...rest);
};
cp.spawn = function (command, args, options) {
  if (command !== 'ps') return spawn.call(this, command, args, options);
  if (NONE) return spawn.call(this, 'ps-is-not-there', args, options);
  read();
  const child = NO_ORPHANS
    ? spawn.call(this, 'sh', ['-c', 'ps "$@" | awk \'$2 != 1\'', 'sh', ...args], options)
    : spawn.call(this, command, args, options);
  const { on } = child;
  child.on = function (event, listener) {
    return on.call(this, event, event === 'close' ? (...said) => void late().then(() => listener(...said)) : listener);
  };
  return child;
};
