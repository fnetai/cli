// fbin from end to end, in a home of its own: compile → run → install → install over a running
// copy → list → uninstall, and the PATH.
//
//   bun .github/scripts/fbin-lifecycle.mjs         (after `bun run build`)
//
// Everything happens under a temporary folder used as HOME (USERPROFILE on Windows): the
// ~/.fnet of whoever runs it is never read or written. Only on a Windows CI runner
// (CI=true) is the user's PATH changed, as fbin path does.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');  // .github/scripts → the repository
const fbin = path.join(repo, 'bin', 'fbin');
const windows = process.platform === 'win32';
const exe = windows ? '.exe' : '';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fbin-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, SHELL: windows ? process.env.SHELL : '/bin/bash' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const check = (what, ok, seen) => {
  if (ok) console.log(`ok    ${what}`);
  else {
    failures += 1;
    console.log(`FAIL  ${what}${seen !== undefined ? `\n      saw: ${typeof seen === 'string' ? seen.slice(0, 1500) : JSON.stringify(seen).slice(0, 1500)}` : ''}`);
  }
};

const run = (file, args, options = {}) => {
  const result = spawnSync(file, args, { env, encoding: 'utf8', ...options });
  return { code: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}`, stdout: result.stdout ?? '' };
};
const fbinRun = (args, cwd) => run(process.execPath, [fbin, ...args], { cwd });

/** A project as a Flownet build leaves it: package.json and dist/cli/esm/index.js. */
const makeProject = (version) => {
  const dir = path.join(home, 'projects', 'fixture', '.workspace', 'bun');
  fs.mkdirSync(path.join(dir, 'dist/cli/esm'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fbin-fixture', version }));
  fs.writeFileSync(path.join(dir, 'dist/cli/esm/index.js'), [
    `const version = ${JSON.stringify(version)};`,
    "const crash = () => { throw new Error('boom'); };",
    "if (process.argv.includes('--version')) { console.log(version); process.exit(0); }",
    "if (process.argv.includes('--crash')) crash();",
    "console.log(JSON.stringify({ version, dotenv: process.env.FROM_DOTENV ?? null }));",
    "if (process.argv.includes('--sleep')) setInterval(() => {}, 1000);",
    ''
  ].join('\n'));
  return dir;
};

const json = (text) => {
  try {
    return JSON.parse(text.trim().split('\n').filter((line) => line.startsWith('{')).pop());
  } catch {
    return null;
  }
};

async function main() {
  console.log(`# ${process.platform}-${process.arch}, bun ${process.versions.bun ?? process.version}, home ${home}`);
  let project = makeProject('1.2.3');
  const binary = path.join(project, '.bin', `fixture${exe}`);

  // 1. Compile
  let result = fbinRun(['compile', '--name', 'fixture', '--yes'], project);
  check('fbin compile builds the program', result.code === 0 && fs.existsSync(binary), result.out);
  const record = fs.existsSync(`${binary}.fbin.json`) ? JSON.parse(fs.readFileSync(`${binary}.fbin.json`, 'utf8')) : null;
  check('…and writes its record: project, version, sha256', record?.project === 'fbin-fixture' && record?.version === '1.2.3' && /^[0-9a-f]{64}$/.test(record?.sha256 ?? ''), record);
  check('…with no .map file beside it (the map is inside)', !fs.existsSync(`${binary}.map`));
  if (process.platform === 'darwin') check('…and a macOS signature that matches it', ['verified', 'signed-again'].includes(record?.signature), record?.signature);

  result = run(binary, []);
  check('the binary runs', json(result.stdout)?.version === '1.2.3', result.out);
  result = run(binary, ['--crash']);
  check('a crash points at the source (embedded source map)', /index\.js:\d+:\d+/.test(result.out) && !result.out.includes('$bunfs'), result.out);

  const runDir = path.join(home, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, '.env'), 'FROM_DOTENV=read\n');
  check("by Bun's default the binary loads .env where it runs", json(run(binary, [], { cwd: runDir }).stdout)?.dotenv === 'read');
  result = fbinRun(['compile', '--name', 'fixture', '--yes', '--no-autoload-dotenv'], project);
  check('…and --no-autoload-dotenv stops it', result.code === 0 && json(run(binary, [], { cwd: runDir }).stdout)?.dotenv === null, result.out);

  // 2. Targets
  const legacy = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
  result = fbinRun(['compile', '--name', 'fixture', '--yes', '--target', legacy], project);
  check(`the old target name '${legacy}' compiles (it failed before: Invalid Argument)`, result.code === 0, result.out);
  const other = process.platform === 'linux' ? 'darwin-arm64' : 'linux-x64';
  result = fbinRun(['compile', '--name', 'cross', '--yes', '--target', `auto,${other}`], project);
  const crossFile = path.join(project, '.bin', `cross-${other}`);
  check(`cross-compiling for ${other} and this machine at once`, result.code === 0 && fs.existsSync(crossFile) && fs.statSync(crossFile).size > 1_000_000, result.out);
  check('…the cross-compiled record names its target', JSON.parse(fs.readFileSync(`${crossFile}.fbin.json`, 'utf8')).target === `bun-${other}`);
  result = fbinRun(['compile', '--name', 'x', '--yes', '--target', 'plan9-x64'], project);
  check('an unknown target is refused with what to write', result.code !== 0 && /not a target/.test(result.out), result.out);

  // 3. Install
  result = fbinRun(['compile', '--name', 'fixture', '--yes'], project);
  result = fbinRun(['install', binary, '--yes'], project);
  const installed = path.join(home, '.fnet', 'bin', `fixture${exe}`);
  check('fbin install puts it in ~/.fnet/bin', result.code === 0 && fs.existsSync(installed), result.out);
  let list = JSON.parse(fbinRun(['list', '--json'], project).stdout);
  const entry = list[`fixture${exe}`];
  check('…recorded with the version and project it was compiled from (not 0.0.0 / .workspace)', entry?.version === '1.2.3' && entry?.project === 'fbin-fixture', entry);
  check('…and the state ok', entry?.state === 'ok', entry);

  // 4. Install over a running copy
  const running = spawn(installed, ['--sleep'], { env, stdio: 'ignore' });
  await sleep(1500);
  project = makeProject('1.2.4');
  fbinRun(['compile', '--name', 'fixture', '--yes'], project);
  result = fbinRun(['install', binary, '--force'], project);
  await sleep(1000);
  check('installing over a running copy succeeds', result.code === 0, result.out);
  check('…and the running copy is not killed', running.exitCode === null && running.signalCode === null, { exitCode: running.exitCode, signal: running.signalCode });
  check('…and the installed one is the new version', json(run(installed, []).stdout)?.version === '1.2.4');
  running.kill();
  await sleep(500);
  // macOS kills a file written in place while it ran, at its next start (exit 137).
  const again = run(installed, []);
  check('…and starts again after the old copy ended (not killed)', again.code === 0 && json(again.stdout)?.version === '1.2.4', again);
  await sleep(500);

  // 4b. Uninstall while it runs (Windows sets a running .exe aside)
  {
    const busy = spawn(installed, ['--sleep'], { env, stdio: 'ignore' });
    await sleep(1500);
    fbinRun(['install', binary, '--force', '--name', `busy${exe}`], project);
    const busyFile = path.join(home, '.fnet', 'bin', `busy${exe}`);
    const busyRun = spawn(busyFile, ['--sleep'], { env, stdio: 'ignore' });
    await sleep(1500);
    result = fbinRun(['uninstall', `busy${exe}`, '--yes', '--force'], project);
    check('uninstalling a running binary removes it and its record', result.code === 0 && !fs.existsSync(busyFile) && !JSON.parse(fbinRun(['list', '--json'], project).stdout)[`busy${exe}`], result.out);
    busyRun.kill();
    busy.kill();
    await sleep(500);
  }

  // 4c. Installs at the same time each keep their binary and their record (multiple rounds)
  for (let round = 1; round <= 4; round += 1) {
    const runs = Array.from({ length: 8 }, (_, i) => new Promise((resolve) => {
      const child = spawn(process.execPath, [fbin, 'install', binary, '--force', '--name', `par${i}${exe}`], {
        cwd: project,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk.toString(); });
      child.stderr.on('data', (chunk) => { out += chunk.toString(); });
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ i, code, out: out.trim() });
      });
    }));
    const results = await Promise.all(runs);
    const codes = results.map((entry) => entry.code);
    const failed = results.filter((entry) => entry.code !== 0);
    const listed = JSON.parse(fbinRun(['list', '--json'], project).stdout);
    const all = codes.every((code) => code === 0) && Array.from({ length: 8 }, (_, i) => `par${i}${exe}`).every((name) => listed[name]?.state === 'ok');
    check(`8 installs at the same time (round ${round}/4): each binary in place and recorded`, all, { codes, names: Object.keys(listed), ...(failed.length > 0 ? { failed } : {}) });
    for (let i = 0; i < 8; i += 1) fbinRun(['uninstall', `par${i}${exe}`, '--yes', '--force'], project);
  }

  // 4d. A lock held by a run that is killed is released by the OS and taken over at once
  {
    const lock = path.join(home, '.fnet', 'metadata', 'binaries.json.lockdb');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const holderScript = [
      "import { Database } from 'bun:sqlite';",
      `globalThis.__db = new Database(${JSON.stringify(lock)}, { create: true });`,
      "globalThis.__db.exec('BEGIN EXCLUSIVE');",
      "console.log('LOCKED');",
      "setInterval(() => { if (!globalThis.__db.inTransaction) process.exit(2); }, 1000);",
    ].join(' ');
    const holder = spawn(process.execPath, ['-e', holderScript], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let holderErr = '';
    holder.stderr.on('data', (chunk) => { holderErr += chunk.toString(); });
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => {
        holder.kill('SIGKILL');
        reject(new Error(`lock holder did not report LOCKED within 15s: ${holderErr}`));
      }, 15_000);
      holder.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.on('close', (code) => {
        clearTimeout(timer);
        if (!buf.includes('LOCKED')) reject(new Error(`lock holder exited ${code}: ${holderErr}`));
      });
    });
    const exited = new Promise((resolve) => holder.once('close', resolve));
    holder.kill('SIGKILL');
    await exited;
    const started = Date.now();
    result = fbinRun(['install', binary, '--force', '--name', `afterlock${exe}`], project);
    check("a killed run's lock is taken over at once", result.code === 0 && Date.now() - started < 10_000, { code: result.code, ms: Date.now() - started, out: result.out });
    fbinRun(['uninstall', `afterlock${exe}`, '--yes', '--force'], project);
  }

  // 5. What list says when the file and the record disagree
  fs.appendFileSync(installed, Buffer.from([0]));
  list = JSON.parse(fbinRun(['list', '--json'], project).stdout);
  check('a changed file is listed as changed', list[`fixture${exe}`]?.state === 'changed', list[`fixture${exe}`]?.state);
  const registryFile = path.join(home, '.fnet', 'metadata', 'binaries.json');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  registry.binaries['old-tool'] = { path: path.join(home, '.fnet', 'bin', 'old-tool'), source: '/x', created: '2025-01-01T00:00:00.000Z', platform: process.platform, version: '0.0.0', project: '.workspace' };
  fs.writeFileSync(registryFile, JSON.stringify(registry));
  list = JSON.parse(fbinRun(['list', '--json'], project).stdout);
  check('a record of 0.x whose file is gone is listed as missing', list['old-tool']?.state === 'missing', list['old-tool']);

  // 5b. A registry that cannot be read is kept aside, and a new one begins
  {
    const kept = fs.readFileSync(registryFile, 'utf8');
    fs.writeFileSync(registryFile, '{ not json');
    result = fbinRun(['list', '--json'], project);
    const corrupt = fs.readdirSync(path.dirname(registryFile)).filter((file) => file.startsWith('binaries.json.corrupt-'));
    check('an unreadable registry is kept as binaries.json.corrupt-<time>', result.code === 0 && corrupt.length === 1, result.out);
    fs.writeFileSync(registryFile, kept);
  }

  // 6. Uninstall
  result = fbinRun(['uninstall', `fixture${exe}`, '--yes', '--force'], project);
  check('fbin uninstall removes the binary and its record', result.code === 0 && !fs.existsSync(installed) && !JSON.parse(fbinRun(['list', '--json'], project).stdout)[`fixture${exe}`], result.out);

  // 6b. A name is checked before anything is written
  result = fbinRun(['compile', '--name', '../escaped', '--yes'], project);
  check('a name with a folder in it is refused before compiling', result.code !== 0 && !fs.existsSync(path.join(project, 'escaped')) && !fs.existsSync(path.join(project, 'escaped.exe')), result.out);

  // 6c. A compiled fbin (as Homebrew installs it) compiles with the bun on the PATH, and says
  //     so when there is none, instead of running itself and passing an earlier output off as
  //     a new one.
  {
    const compiledFbin = path.join(home, `fbin-compiled${exe}`);
    const built = run('bun', ['build', path.join(repo, 'dist', 'fbin', 'index.js'), '--compile', `--outfile=${compiledFbin}`], { cwd: repo });
    check('the fbin CLI compiles into one executable', built.code === 0 && fs.existsSync(compiledFbin), built.out);
    const stale = path.join(project, '.bin', `selfcheck${exe}`);
    fs.writeFileSync(stale, 'an earlier binary');
    const noBunPath = windows ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` : '/usr/bin:/bin';
    let self = run(compiledFbin, ['compile', '--name', 'selfcheck', '--yes'], { cwd: project, env: { ...env, PATH: noBunPath } });
    check('…a compiled fbin with no bun on the PATH says Bun is needed, and claims nothing', self.code !== 0 && /Bun is not on the PATH/.test(self.out) && !fs.existsSync(`${stale}.fbin.json`), self.out);
    self = run(compiledFbin, ['compile', '--name', 'selfcheck', '--yes'], { cwd: project });
    const selfRecord = fs.existsSync(`${stale}.fbin.json`) ? JSON.parse(fs.readFileSync(`${stale}.fbin.json`, 'utf8')) : null;
    const bunVersion = run('bun', ['--version']).stdout.trim();
    check("…with bun on the PATH it compiles with that bun (the record names Bun's version, not the CLI's)", self.code === 0 && selfRecord?.bun === bunVersion, { out: self.out, record: selfRecord?.bun, bunVersion });
    check('…and the earlier output was replaced', fs.statSync(stale).size > 1_000_000 && json(run(stale, []).stdout)?.version === '1.2.4');
    const compiledName = `compiledcheck${exe}`;
    self = run(compiledFbin, ['install', stale, '--force', '--name', compiledName, '--yes'], { cwd: project, env });
    const compiledListRes = run(compiledFbin, ['list', '--json'], { cwd: project, env });
    const compiledList = compiledListRes.code === 0 ? JSON.parse(compiledListRes.stdout) : null;
    check('…a compiled fbin installs and lists via bun:sqlite', self.code === 0 && compiledList?.[compiledName]?.state === 'ok', { install: self.out, list: compiledListRes.out });
    self = run(compiledFbin, ['uninstall', compiledName, '--yes', '--force'], { cwd: project, env });
    check('…and uninstalls via bun:sqlite', self.code === 0, self.out);
  }

  // 7. PATH
  if (!windows) {
    result = fbinRun(['path', '--yes'], project);
    const bashrc = path.join(home, '.bashrc');
    check('fbin path writes one line to the shell file', result.code === 0 && fs.existsSync(bashrc) && fs.readFileSync(bashrc, 'utf8').includes(path.join(home, '.fnet', 'bin')), result.out);
    fbinRun(['path', '--yes'], project);
    check('…once, also when asked twice', (fs.readFileSync(bashrc, 'utf8').match(/\.fnet\/bin/g) || []).length === 1);
  } else if (process.env.CI === 'true') {
    const read = () => run('powershell.exe', ['-NoProfile', '-Command', "(Get-Item 'HKCU:\\Environment').GetValue('Path','','DoNotExpandEnvironmentNames')"]).stdout.trim();
    const before = read();
    result = fbinRun(['path', '--yes'], project);
    const after = read();
    check("fbin path adds the bin folder to the user's PATH", result.code === 0 && after.toLowerCase().includes(path.join(home, '.fnet', 'bin').toLowerCase()), { out: result.out, after });
    check('…keeping what was there, unexpanded', after.startsWith(before.replace(/;$/, '')), { before, after });
    fbinRun(['path', '--yes'], project);
    check('…once, also when asked twice', read() === after);
  }
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`FAIL  unexpected error: ${error?.stack ?? error}`);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures === 0 ? '# all passed' : `# ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
