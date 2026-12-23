import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { fromWorkspace, resolvePlayWritePaths, resolveProjectPaths, resolveValue } from '../src/utils/project-paths.js';
import { formatMigrationHints, migratePaths, scanMigrationHints } from '../src/utils/migrate-paths.js';
import { workspaceOf, workspaceUmbrellaOf, writeWorkspaceMarker } from '../src/utils/workspace.js';

const REPO = path.resolve(import.meta.dir, '..');
const dirs = [];
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// outer/sibling is a neighbour of the project; outer/project holds assets, src and a file in the workspace.
function project(files = {}) {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-484-paths-')));
  dirs.push(outer);
  const all = {
    'sibling/a.txt': 'sibling',
    'project/assets/a.txt': 'a',
    'project/assets/b.md': 'b',
    'project/node_modules/lib/x.wasm': 'of the project',
    'project/.workspace/src/app/index.html': 'written by the build',
    ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`project/${name}`, text])),
  };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(outer, name)), { recursive: true });
    fs.writeFileSync(path.join(outer, name), text);
  }
  const projectRoot = path.join(outer, 'project');
  const umbrella = workspaceUmbrellaOf(projectRoot);
  return { projectRoot, workspaceDir: umbrella, legacyWorkspaceDir: umbrella };
}

describe('the paths a project file writes (fnetai/cli#484)', () => {
  test('are read from the project root, and written from the workspace', () => {
    const places = project();
    const cases = {
      'assets': '../assets',
      './assets/a.txt': '../assets/a.txt',
      'assets/*.md': '../assets/*.md',
      'assets/**': '../assets/**',
      '../sibling': '../../sibling',
      '../sibling/*.txt': '../../sibling/*.txt',
      // What the build installs and writes is in the workspace.
      'node_modules/lib/x.wasm': 'node_modules/lib/x.wasm',
      'dist/default': 'dist/default',
      './src/app/index.html': './src/app/index.html',
      // Nothing is there: as written, and the build says so.
      'nowhere/x': 'nowhere/x',
      '../nowhere': '../nowhere',
      '/etc/hosts': '/etc/hosts',
      'C:\\x': 'C:\\x',
    };
    for (const [written, expected] of Object.entries(cases)) {
      expect([written, fromWorkspace(written, places)]).toEqual([written, { path: expected }]);
    }
  });

  test('of the old form are hard errors naming the new form and migrate', () => {
    const places = project();
    expect(fromWorkspace('../assets', places)).toEqual({ path: '../assets', now: 'assets', oldError: true });
    expect(fromWorkspace('../assets/*.md', places)).toEqual({ path: '../assets/*.md', now: 'assets/*.md', oldError: true });
    expect(fromWorkspace('../../sibling', places)).toEqual({ path: '../../sibling', now: '../sibling', oldError: true });
    expect(fromWorkspace('../**/*.md', places)).toEqual({ path: '../**/*.md', now: '**/*.md', oldError: true });
  });

  test('of the old form that exist both beside and inside take the one beside with a notice, and migrate leaves them', () => {
    const places = project({ 'sibling/inside.txt': 'inside', 'fnode.yml': 'name: both\nfeatures:\n  copy:\n    options:\n      targets:\n        - src: ../sibling\n          dest: dist\n' });
    const found = fromWorkspace('../sibling', places);
    expect(found).toEqual({
      path: '../../sibling',
      both: { beside: '../sibling', inside: 'sibling' },
    });
    const deeper = { ...places, workspaceDir: path.join(places.workspaceDir, 'bun') };
    fs.mkdirSync(deeper.workspaceDir, { recursive: true });
    const doc = { features: { copy: { options: { targets: [{ src: '../sibling', dest: 'dist' }] } } } };
    const notices = [];
    resolveProjectPaths(doc, { ...deeper, kind: 'fnode', warn: (line) => notices.push(line) });
    expect(doc.features.copy.options.targets[0].src).toBe('../../../sibling');
    expect(notices).toEqual([
      'Note: copy: "../sibling" exists both beside the project ("../sibling") and inside it ("sibling"). Using the one beside the project; run \'fnode migrate\' to review.',
    ]);
    const mig = migratePaths({ projectDir: places.projectRoot, kind: 'fnode', dryRun: true });
    expect(mig.changed).toEqual([]);
    expect(mig.left).toEqual([{ line: 6, from: '../sibling', reason: 'both' }]);
  });

  test('of the old form that would name something else in the new one are hard errors with notYet', () => {
    const places = project({ 'sibling/of-the-project.txt': 'x', 'dist/two/package.json': '{}' });
    expect(fromWorkspace('../../sibling', places)).toEqual({ path: '../../sibling', notYet: '../sibling', oldError: true });
    expect(fromWorkspace('../node_modules/lib/x.wasm', places)).toEqual({ path: '../node_modules/lib/x.wasm', notYet: 'node_modules/lib/x.wasm', oldError: true });
    expect(fromWorkspace('../dist', places)).toEqual({ path: '../dist', notYet: 'dist', oldError: true });
    // A package is never in the folders of the build.
    expect(resolveValue('file:../dist/two', 'version', places)).toMatchObject({ value: 'file:../dist/two', now: 'file:dist/two', oldError: true });
    expect(resolveValue('file:dist/two', 'version', places)).toMatchObject({ value: 'file:../dist/two', now: undefined, oldError: false });
  });

  test('file:, link:, and Cargo path: to another project .workspace umbrella without manifest stop and name workspaces', () => {
    const places = project();
    const other = path.join(path.dirname(places.projectRoot), 'other-proj');
    const otherBun = workspaceOf(other, 'bun');
    const otherRust = workspaceOf(other, 'rust');
    fs.mkdirSync(otherBun, { recursive: true });
    fs.mkdirSync(otherRust, { recursive: true });
    fs.writeFileSync(path.join(other, 'fnode.yml'), 'name: other\n');
    writeWorkspaceMarker(otherBun, { name: 'bun', kind: 'fnode', runtime: 'bun', projectRoot: other });
    writeWorkspaceMarker(otherRust, { name: 'rust', kind: 'fnode', runtime: 'rust', projectRoot: other });

    const deeper = { ...places, workspaceDir: workspaceOf(places.projectRoot, 'bun') };
    fs.mkdirSync(deeper.workspaceDir, { recursive: true });

    for (const dep of [
      { package: 'a', version: 'file:../other-proj/.workspace' },
      { package: 'b', version: 'link:../other-proj/.workspace' },
      { package: 'c', path: '../other-proj/.workspace' },
    ]) {
      expect(() => resolveProjectPaths({ dependencies: [dep] }, { ...deeper, kind: 'fnode', warn: () => {} }))
        .toThrow(/umbrella folder.*bun \(bun\), rust \(rust\)/);
    }

    // Legacy flat .workspace with package.json / Cargo.toml is allowed
    fs.writeFileSync(path.join(other, '.workspace', 'package.json'), '{}');
    fs.writeFileSync(path.join(other, '.workspace', 'Cargo.toml'), '[package]\nname="x"\n');
    expect(() => resolveProjectPaths({
      dependencies: [
        { package: 'a', version: 'file:../other-proj/.workspace' },
        { package: 'c', path: '../other-proj/.workspace' },
      ],
    }, { ...deeper, kind: 'fnode', warn: () => {} })).not.toThrow();
  });

  test('play write.file always counts from project root (new and existing files) and survives rebuild; watch: warns on ../', () => {
    const places = project({ 'notes/existing.md': 'old' });
    const deeper = { ...places, workspaceDir: workspaceOf(places.projectRoot, 'bun') };
    fs.mkdirSync(deeper.workspaceDir, { recursive: true });
    const lists = {
      play: {
        steps: [
          { write: { file: 'notes/new.md', text: 'hi' } },
          { write: { file: 'notes/existing.md', text: 'hi' } },
        ],
      },
    };
    resolvePlayWritePaths(lists, deeper);
    expect(lists.play.steps[0].write.file).toBe('../../notes/new.md');
    expect(lists.play.steps[1].write.file).toBe('../../notes/existing.md');

    const oldLists = { play: { steps: [{ write: { file: '../notes/new.md', text: 'hi' } }] } };
    expect(() => resolvePlayWritePaths(oldLists, deeper)).toThrow(/counts from the old flat workspace folder.*notes\/new\.md/);
    // Point 1 (4c): missing folder/file above the project MUST NOT write outside the project silently
    const missingDirLists = { play: { steps: [{ write: { file: '../notes/today.md', text: 'hi' } }] } };
    expect(() => resolvePlayWritePaths(missingDirLists, deeper)).toThrow(/counts from the old flat workspace folder.*notes\/today\.md.*fnet migrate/);
    const missingTopLists = { play: { steps: [{ write: { file: '../top.md', text: 'hi' } }] } };
    expect(() => resolvePlayWritePaths(missingTopLists, deeper)).toThrow(/counts from the old flat workspace folder.*top\.md.*fnet migrate/);

    // Real fnet build + play/lists.json check (without AND with notes/new.md in project root), survives rebuild
    const playProj = path.join(path.dirname(places.projectRoot), 'play-write-proj');
    fs.mkdirSync(path.join(playProj, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(playProj, 'fnet.yml'), 'name: play-write-proj\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n');
    fs.writeFileSync(path.join(playProj, 'fnet', 'flows.yaml'), [
      '$play:',
      '  entry: mcp',
      '  steps:',
      '    - write: { file: notes/new.md, text: "hello-4b" }',
      'main:',
      '  steps:',
      '    - hi: { return: ok }',
      '',
    ].join('\n'));
    const fnetCli = path.join(REPO, 'src', 'fnet-cli', 'index.js');
    const b1 = spawnSync(process.execPath, [fnetCli, 'build', '--mode', 'file'], { cwd: playProj, encoding: 'utf8', timeout: 60_000 });
    expect(b1.status).toBe(0);
    const listsJson1 = JSON.parse(fs.readFileSync(path.join(workspaceOf(playProj, 'bun'), 'play', 'lists.json'), 'utf8'));
    expect(listsJson1.play.steps[0].write.file).toBe('../../notes/new.md');
    const targetNew = path.resolve(workspaceOf(playProj, 'bun'), listsJson1.play.steps[0].write.file);
    expect(targetNew).toBe(path.join(playProj, 'notes', 'new.md'));
    fs.mkdirSync(path.dirname(targetNew), { recursive: true });
    fs.writeFileSync(targetNew, 'hello-4b', 'utf8');

    // Rebuild with notes/new.md now existing: same lists.json path and file still present
    const b2 = spawnSync(process.execPath, [fnetCli, 'build', '--mode', 'file'], { cwd: playProj, encoding: 'utf8', timeout: 60_000 });
    expect(b2.status).toBe(0);
    const listsJson2 = JSON.parse(fs.readFileSync(path.join(workspaceOf(playProj, 'bun'), 'play', 'lists.json'), 'utf8'));
    expect(listsJson2.play.steps[0].write.file).toBe('../../notes/new.md');
    expect(fs.readFileSync(targetNew, 'utf8')).toBe('hello-4b');

    // watch: warning on leading ../
    const warnProj = path.join(path.dirname(places.projectRoot), 'watch-warn');
    fs.mkdirSync(path.join(warnProj, 'fnet'), { recursive: true });
    fs.writeFileSync(path.join(warnProj, 'fnet.yml'), 'name: watch-warn\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n');
    fs.writeFileSync(path.join(warnProj, 'fnet', 'flows.yaml'), [
      'main:',
      '  steps:',
      '    - hi: { return: ok }',
      'notes:',
      '  resource:',
      '    uri: notes://today',
      '    updates:',
      '      watch: ../notes.md',
      '  steps:',
      '    - read: { return: ok }',
      '',
    ].join('\n'));
    const r = spawnSync(process.execPath, [fnetCli, 'build', '--mode', 'file'], {
      cwd: warnProj,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("watch: '../notes.md' with a leading '../'");
  }, 120_000);

  test('scanMigrationHints (4b): ../../ for source & workspace commands, JSON filter, grouped output, and .out target runtime', () => {
    const { projectRoot } = project({
      'package.json': '{"scripts":{"check":"bun .workspace/dist/index.js","ok":"bun .workspace/bun/dist/index.js"}}\n',
      'tsconfig.json': '{"include":[".workspace/src"]}\n',
      '.vscode/tasks.json': '{"command":"ls .workspace/dist"}\n',
      'dataset/reports/out.json': '{"note":".workspace/dist"}\n',
      '.github/workflows/ci.yml': 'run: ls .workspace/target/release && ls .workspace/.out\n',
      'Dockerfile': 'COPY .workspace/dist /app\nCOPY .workspace/dist /other\n',
      'src/index.js': [
        "import helper from '../sibling/mod.js';",
        "const req = require('../other.cjs');",
        "const meta = fs.readFileSync(path.join(import.meta.dir, '../assets/a.txt'), 'utf8');",
        "const d = fs.readFileSync(path.join(__dirname, '../assets/a.txt'), 'utf8');",
        "const FILE = '../assets/a.txt';",
        "const ALREADY = '../../assets/a.txt';",
        "const rs = include_str!(\"../assets/a.txt\");",
        '',
      ].join('\n'),
      'fnode.yml': [
        'name: scan-demo',
        'targets:',
        '  cr:',
        '    type: crates',
        'commands:',
        '  test: fnode bun test ../tests/*.test.mjs',
        '  shared: node ../shared/x.mjs',
        '  already: fnode bun test ../../tests/*.test.mjs',
        '',
      ].join('\n'),
    });
    const hints = scanMigrationHints(projectRoot, { defaultRuntime: 'bun' });
    expect(hints.workspaceRefs.map((h) => `${h.file}:${h.line}:${h.from}->${h.to}`)).toEqual([
      '.github/workflows/ci.yml:1:.workspace/target->.workspace/rust/target',
      '.github/workflows/ci.yml:1:.workspace/.out->.workspace/<name>/.out',
      '.vscode/tasks.json:1:.workspace/dist->.workspace/bun/dist',
      'Dockerfile:1:.workspace/dist->.workspace/bun/dist',
      'Dockerfile:2:.workspace/dist->.workspace/bun/dist',
      'package.json:1:.workspace/dist->.workspace/bun/dist',
      'tsconfig.json:1:.workspace/src->.workspace/bun/src',
    ]);
    // Line 5 (`const FILE = '../assets/a.txt'`) IS caught and points to ../../assets/a.txt; line 6 (`../../`) is ignored
    expect(hints.sourcePaths).toEqual([
      { file: 'src/index.js', line: 5, from: '../assets/a.txt', to: '../../assets/a.txt' },
    ]);
    // Glob stripped to folder for bun test (both ../ and ../../ forms); `node ../shared/x.mjs` is NOT listed
    expect(hints.commandPaths).toEqual([
      { file: 'fnode.yml', line: 6, from: '../tests/*.test.mjs', to: '../../tests' },
      { file: 'fnode.yml', line: 8, from: '../../tests/*.test.mjs', to: '../../tests' },
    ]);
    const formatted = formatMigrationHints(hints);
    expect(formatted).toContain('Dockerfile:1,2  .workspace/dist -> .workspace/bun/dist');
    expect(formatted[formatted.length - 1]).toBe('None of the files above were edited; update them by hand.');
  });

  test('4c point 2: fnet migrate rewrites write.file inline and in standalone flows files', () => {
    const fnetCli = path.join(REPO, 'src', 'fnet-cli', 'index.js');
    // (a) inline flows.$play in fnet.yml
    const pInline = project({
      'fnet.yml': [
        'name: mig-play-inline',
        'features:',
        '  runtime:',
        '    type: bun',
        '  app: false',
        '  cli: true',
        'flows:',
        '  $play:',
        '    entry: mcp',
        '    steps:',
        '      - write: { file: ../docs/x.md, text: "hi" }',
        '  main:',
        '    steps:',
        '      - ok: { return: true }',
        '',
      ].join('\n'),
    }).projectRoot;
    const rInline = spawnSync(process.execPath, [fnetCli, 'migrate'], { cwd: pInline, encoding: 'utf8', timeout: 60_000 });
    expect(rInline.status).toBe(0);
    expect(fs.readFileSync(path.join(pInline, 'fnet.yml'), 'utf8')).toContain('file: docs/x.md');
    const bInline = spawnSync(process.execPath, [fnetCli, 'build', '--mode', 'file'], { cwd: pInline, encoding: 'utf8', timeout: 60_000 });
    expect({ status: bInline.status, err: bInline.stderr }).toMatchObject({ status: 0 });

    // (b) standalone fnet/flows.yaml + $meta.play
    const pFile = project({
      'fnet.yml': 'name: mig-play-file\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n',
      'fnet/flows.yaml': [
        '$meta:',
        '  play:',
        '    entry: mcp',
        '    steps:',
        '      - write: { file: ../docs/meta.md, text: "m" }',
        '$play:',
        '  entry: mcp',
        '  steps:',
        '    - write: { file: ../docs/y.md, text: "y" }',
        'main:',
        '  steps:',
        '    - ok: { return: true }',
        '',
      ].join('\n'),
    }).projectRoot;
    const rFile = spawnSync(process.execPath, [fnetCli, 'migrate'], { cwd: pFile, encoding: 'utf8', timeout: 60_000 });
    expect(rFile.status).toBe(0);
    const updatedFlows = fs.readFileSync(path.join(pFile, 'fnet', 'flows.yaml'), 'utf8');
    expect(updatedFlows).toContain('file: docs/meta.md');
    expect(updatedFlows).toContain('file: docs/y.md');
    expect(rFile.stdout).toContain('fnet/flows.yaml:5 says docs/meta.md');
    expect(rFile.stdout).toContain('fnet/flows.yaml:9 says docs/y.md');
    const bFile = spawnSync(process.execPath, [fnetCli, 'build', '--mode', 'file'], { cwd: pFile, encoding: 'utf8', timeout: 60_000 });
    expect({ status: bFile.status, err: bFile.stderr }).toMatchObject({ status: 0 });
  }, 180_000);

  test('4c point 3: removed fnode node --test / fnode npm hints and frun test with advised command', () => {
    const { projectRoot } = project({
      'src/index.js': 'export default () => 42;\n',
      'tests/basic.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fn from '../.workspace/bun/dist/default/esm/index.js';\ntest('ok', () => assert.equal(fn(), 42));\n",
      'fnode.yml': [
        'name: form-hint-demo',
        'features:',
        '  runtime:',
        '    type: bun',
        '  app: false',
        '  cli: false',
        'commands:',
        '  test:',
        '    steps:',
        '      - fnode node --test ../tests/*.test.mjs',
        '  deps:',
        '    steps:',
        '      - fnode npm ls',
        '  oldbun:',
        '    steps:',
        '      - fnode bun test ../tests/*.test.mjs',
        '',
      ].join('\n'),
    });
    const hints = scanMigrationHints(projectRoot, { defaultRuntime: 'bun' });
    expect(hints.commandPaths).toEqual([
      { file: 'fnode.yml', line: 10, from: 'fnode node --test ../tests/*.test.mjs', to: 'fnode bun test ../../tests' },
      { file: 'fnode.yml', line: 13, from: 'fnode npm ls', to: 'removed command (fnode npm); see run-npm-node-or-bun-inside-a-project.md' },
      { file: 'fnode.yml', line: 16, from: '../tests/*.test.mjs', to: '../../tests' },
    ]);

    // Write the advised command into fnode.yml and run `frun test` with branch CLI first on PATH
    const ymlPath = path.join(projectRoot, 'fnode.yml');
    fs.writeFileSync(
      ymlPath,
      fs.readFileSync(ymlPath, 'utf8').replace('fnode node --test ../tests/*.test.mjs', 'fnode bun test ../../tests'),
      'utf8'
    );
    const fnodeCli = path.join(REPO, 'src', 'fnode-cli', 'index.js');
    const frunCli = path.join(REPO, 'src', 'frun-cli', 'index.js');
    const shimDir = path.join(path.dirname(projectRoot), 'branch-bin');
    fs.mkdirSync(shimDir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(shimDir, 'fnode.cmd'), `@echo off\r\n"${process.execPath}" "${fnodeCli}" %*\r\n`);
    } else {
      const sh = path.join(shimDir, 'fnode');
      fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${fnodeCli}" "$@"\n`);
      fs.chmodSync(sh, 0o755);
    }
    const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH}` };
    const b = spawnSync(process.execPath, [fnodeCli, 'build'], { cwd: projectRoot, env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: b.status, err: b.stderr }).toMatchObject({ status: 0 });
    const rTest = spawnSync(process.execPath, [frunCli, 'test'], { cwd: projectRoot, env, encoding: 'utf8', timeout: 60_000 });
    expect({ status: rTest.status, out: rTest.stdout, err: rTest.stderr }).toMatchObject({ status: 0 });
  }, 180_000);

  test('A1: fnode migrate moves runtime: node + copy: src: ../assets/** in one pass', () => {
    const fnodeCli = path.join(REPO, 'src', 'fnode-cli', 'index.js');
    const yml = [
      'name: old-node-copy',
      'features:',
      '  runtime:',
      '    type: node',
      '  app: false',
      '  cli: false',
      '  copy:',
      '    options:',
      '      targets:',
      '        - src: ../assets/**',
      '          dest: dist/default',
      '',
    ].join('\n');
    const { projectRoot } = project({
      'src/index.js': 'export default () => 1;\n',
      'fnode.yml': yml,
    });
    const dry = spawnSync(process.execPath, [fnodeCli, 'migrate', '--dry-run'], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
    expect({ status: dry.status, err: dry.stderr }).toMatchObject({ status: 0 });
    expect(fs.readFileSync(path.join(projectRoot, 'fnode.yml'), 'utf8')).toBe(yml);

    const mig = spawnSync(process.execPath, [fnodeCli, 'migrate'], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
    expect({ status: mig.status, err: mig.stderr }).toMatchObject({ status: 0 });
    const after = fs.readFileSync(path.join(projectRoot, 'fnode.yml'), 'utf8');
    expect(after).toContain('type: bun');
    expect(after).toContain('src: assets/**');
    const rebuilt = spawnSync(process.execPath, [fnodeCli, 'build'], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rebuilt.status, err: rebuilt.stderr }).toMatchObject({ status: 0 });
  }, 240_000);

  test('A2: running built fnode cli verifies ../settings.json -> ../../settings.json advice', () => {
    const fnodeCli = path.join(REPO, 'src', 'fnode-cli', 'index.js');
    const { projectRoot } = project({
      'settings.json': '{"ok":true}\n',
      'src/index.js': "import fs from 'node:fs';\nconst FILE = '../settings.json';\nexport default () => fs.existsSync(FILE);\n",
      'fnode.yml': 'name: src-hint-run\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: true\n',
    });
    const hints = scanMigrationHints(projectRoot, { defaultRuntime: 'bun' });
    expect(hints.sourcePaths).toEqual([
      { file: 'src/index.js', line: 2, from: '../settings.json', to: '../../settings.json' },
    ]);
    const checkVal = (lit) => {
      fs.writeFileSync(
        path.join(projectRoot, 'src', 'index.js'),
        `import fs from 'node:fs';\nconst FILE = '${lit}';\nexport default () => fs.existsSync(FILE);\n`,
        'utf8'
      );
      const b = spawnSync(process.execPath, [fnodeCli, 'build'], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
      expect({ status: b.status, err: b.stderr }).toMatchObject({ status: 0 });
      const run = spawnSync(process.execPath, [fnodeCli, 'cli'], { cwd: projectRoot, encoding: 'utf8', timeout: 60_000 });
      expect(run.status).toBe(0);
      return run.stdout.trim();
    };
    expect(checkVal('../settings.json')).toBe('false');
    expect(checkVal('settings.json')).toBe('false');
    expect(checkVal('../../settings.json')).toBe('true');
    expect(scanMigrationHints(projectRoot, { defaultRuntime: 'bun' }).sourcePaths).toEqual([]);
  }, 240_000);

  test('that take matches out again count from the same folder as what they take them out of', () => {
    const places = project();
    const values = ['!draft*.md', '!../draft*.md', '!assets/b.md', '!**/*.map', '*.md'];
    expect(values.map((value) => resolveValue(value, 'src', places)?.value ?? value))
      .toEqual(['!../draft*.md', '!../draft*.md', '!../assets/b.md', '!**/*.map', '../*.md']);
    expect(resolveValue('!../draft*.md', 'src', places).now).toBe('!draft*.md');
  });

  test('that were files of the build and are now files of the project say so', () => {
    const places = project({ 'package.json': '{}', 'src/app/index.html': 'of the project', 'src/data.json': '{}' });
    const said = [];
    const doc = { features: { copy: { options: { targets: ['package.json', 'src/app/index.html', 'src/data.json', 'assets'].map((src) => ({ src, dest: 'dist' })) } } } };
    resolveProjectPaths(doc, { ...places, kind: 'fnode', warn: (line) => said.push(line) });
    expect(doc.features.copy.options.targets.map(({ src }) => src)).toEqual(['../package.json', '../src/app/index.html', '../src/data.json', '../assets']);
    expect(said).toEqual(['package.json', 'src/app/index.html'].map((src) => `Warning: copy: "${src}" is read from the project root. Up to 1.71.0 it was the file of that name the build writes.`));
  });

  test('that YAML gives twice, by an alias, are turned once', () => {
    const target = { src: '../../sibling', dest: 'dist' };
    const places = project({ 'sibling/x': '' });
    expect(() => resolveProjectPaths({ features: { copy: { options: { targets: [target, target] } } } }, { ...places, kind: 'fnode', warn: () => {} }))
      .toThrow(/counts from the old flat workspace folder/);
    const once = { src: 'assets', dest: 'dist' };
    resolveProjectPaths({ features: { copy: { options: { targets: [once, once] } } } }, { ...places, kind: 'fnode', warn: () => { throw new Error('nothing to say'); } });
    expect(once.src).toBe('../assets');
  });

  test('are right for a workspace that lies one folder deeper', () => {
    const { projectRoot, workspaceDir } = project();
    const deeper = { projectRoot, workspaceDir: path.join(workspaceDir, 'bun'), legacyWorkspaceDir: workspaceDir };
    fs.mkdirSync(deeper.workspaceDir);
    expect(fromWorkspace('assets', deeper)).toEqual({ path: '../../assets' });
    expect(fromWorkspace('../sibling', deeper)).toEqual({ path: '../../../sibling' });
  });

  test('require legacyWorkspaceDir in all three exported functions', () => {
    const { projectRoot, workspaceDir } = project();
    expect(() => fromWorkspace('assets', { projectRoot, workspaceDir })).toThrow(/legacyWorkspaceDir/);
    expect(() => resolveValue('assets', 'src', { projectRoot, workspaceDir })).toThrow(/legacyWorkspaceDir/);
    expect(() => resolveProjectPaths({}, { projectRoot, workspaceDir, kind: 'fnode' })).toThrow(/legacyWorkspaceDir/);
    expect(() => fromWorkspace('assets', { projectRoot, workspaceDir, legacyWorkspaceDir: '  ' })).toThrow(/legacyWorkspaceDir/);
  });

  test('copy: "transform" warning reports the user-written src, not the rewritten workspace path', () => {
    const { projectRoot, workspaceDir } = project();
    const bunWs = path.join(workspaceDir, 'bun');
    fs.mkdirSync(bunWs, { recursive: true });
    const proj = path.join(projectRoot, 'warn-copy');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'assets', 'a.txt'), 'hi', 'utf8');
    fs.writeFileSync(path.join(proj, 'src', 'index.js'), 'export default async () => 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(proj, 'fnode.yml'),
      'name: warn-copy\nfeatures:\n  runtime:\n    type: bun\n  app: false\n  cli: false\n  copy:\n    options:\n      targets:\n        - src: assets/a.txt\n          dest: dist\n          transform: true\n',
      'utf8'
    );
    const r = spawnSync(process.execPath, [path.join(REPO, 'src', 'fnode-cli', 'index.js'), 'build', '--mode', 'file'], {
      cwd: proj,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('(target "assets/a.txt")');
    expect(r.stderr).not.toContain('../../assets/a.txt');
  }, 60_000);

  test('a whole document: copy, packages in a folder, crates; everything else is left alone', () => {
    const places = project({ 'crates/one/src/lib.rs': '', 'packages/two/package.json': '{}' });
    const oldDoc = {
      features: { copy: { options: { targets: [{ src: '../assets/a.txt', dest: 'dist' }] } } },
    };
    expect(() => resolveProjectPaths(oldDoc, { ...places, kind: 'fnode', warn: () => {} }))
      .toThrow(/copy: "\.\.\/assets\/a\.txt" counts from the old flat workspace folder, not the project root\. Write it from the project root: "assets\/a\.txt" \(run 'fnode migrate' to rewrite it\)\./);
    const doc = {
      name: '../assets',
      features: { copy: { options: { targets: [
        { src: 'assets', dest: 'dist' },
        { src: ['assets/a.txt', '!assets/b.md', '!**/*.map'], dest: '../assets' },
      ] } } },
      dependencies: [
        { package: 'two', version: 'file:packages/two' },
        { package: 'dot', version: './packages/two' },
        { package: 'react', version: '^18.2' },
        { package: 'far', version: 'file:///opt/x' },
        { package: 'linked', version: 'link:packages' },
        { package: 'linked-here', version: 'link:./packages/two' },
        { package: 'one', path: 'crates/one' },
      ],
    };
    const said = [];
    resolveProjectPaths(doc, { ...places, kind: 'fnode', warn: (line) => said.push(line) });
    expect(doc.name).toBe('../assets');
    expect(doc.features.copy.options.targets).toEqual([
      { src: '../assets', dest: 'dist' },
      { src: ['../assets/a.txt', '!../assets/b.md', '!**/*.map'], dest: '../assets' },
    ]);
    expect(doc.dependencies.map((dep) => dep.version ?? dep.path)).toEqual([
      'file:../packages/two', '../packages/two', '^18.2', 'file:///opt/x', 'link:packages', 'link:../packages/two', '../crates/one',
    ]);
    expect(said).toEqual([]);
  });

  test('a document without any of them, or in the form of a map, is no trouble', () => {
    const places = { ...project({ 'crates/one/src/lib.rs': '' }), kind: 'fnet', warn: () => { throw new Error('nothing to say'); } };
    expect(resolveProjectPaths({}, places)).toEqual({});
    expect(resolveProjectPaths({ features: { copy: true }, dependencies: { serde: '1', one: { path: 'crates/one' } } }, places))
      .toEqual({ features: { copy: true }, dependencies: { serde: '1', one: { path: '../crates/one' } } });
  });

  const FILE = `# a comment that stays
name: paths
features:
  s::runtime.type: bun
  copy:
    options:
      targets:
        - src: ../assets        # the old form
          dest: dist/default
        - { src: "../assets/*.md", dest: '../assets' }
        - src:
            - assets/a.txt
            - '../assets/b.md'
          dest: dist/default
t::other::features.copy.options.targets:
  - src: ../assets
    dest: dist
dependencies:
  - package: two
    version: file:../packages/two
commands:
  test: [fnode bun test ../assets]
`;

  test('migrate writes them from the project root and touches nothing else', () => {
    const { projectRoot } = project({ 'fnode.yml': FILE, 'packages/two/package.json': '{}' });
    const file = path.join(projectRoot, 'fnode.yml');
    const shown = migratePaths({ projectDir: projectRoot, kind: 'fnode', dryRun: true });
    expect(fs.readFileSync(file, 'utf8')).toBe(FILE);
    expect(shown.changed).toEqual([
      { line: 8, from: '../assets', to: 'assets' },
      { line: 10, from: '../assets/*.md', to: 'assets/*.md' },
      { line: 13, from: '../assets/b.md', to: 'assets/b.md' },
      { line: 16, from: '../assets', to: 'assets' },
      { line: 20, from: 'file:../packages/two', to: 'file:packages/two' },
    ]);
    expect(migratePaths({ projectDir: projectRoot, kind: 'fnode' }).changed).toEqual(shown.changed);
    expect(fs.readFileSync(file, 'utf8')).toBe(FILE
      .replace('src: ../assets        #', 'src: assets        #')
      .replace('"../assets/*.md"', '"assets/*.md"')
      .replace("'../assets/b.md'", "'assets/b.md'")
      .replace('- src: ../assets\n    dest: dist\n', '- src: assets\n    dest: dist\n')
      .replace('file:../packages/two', 'file:packages/two'));
    expect(migratePaths({ projectDir: projectRoot, kind: 'fnode' }).changed).toEqual([]);
  });

  test('migrate leaves the file readable, the steps of a flow alone, and what it cannot write to the person', () => {
    const { projectRoot } = project({ 'dist/x': '', 'crates/one/src/lib.rs': '', 'fnet.yml': `name: kept
features:
  copy:
    options:
      targets:
        - src: ../*.md
          dest: dist
        - src: ../{assets,b}/*
          dest: dist
        - src: ../dist
          dest: dist/old
        - src: &shared ../assets
          dest: dist
t::rs::dependencies:
  one: { path: ../crates/one }
flows:
  main:
    steps:
      - copy:
          call: src:cp
          args: { src: ../assets, note: *shared }
      - dependencies:
          call: src:look
          args: { path: ../assets }
` });
    const file = path.join(projectRoot, 'fnet.yml');
    const before = parse(fs.readFileSync(file, 'utf8'));
    const { changed, left } = migratePaths({ projectDir: projectRoot, kind: 'fnet' });
    expect(changed.map(({ from, to }) => [from, to])).toEqual([['../*.md', '*.md'], ['../{assets,b}/*', '{assets,b}/*'], ['../crates/one', 'crates/one']]);
    expect(left.map(({ from }) => from)).toEqual(['../dist', '../assets']);
    const after = parse(fs.readFileSync(file, 'utf8'));
    expect(after.features.copy.options.targets.map(({ src }) => src)).toEqual(['*.md', '{assets,b}/*', '../dist', '../assets']);
    expect(after['t::rs::dependencies'].one.path).toBe('crates/one');
    expect(after.flows).toEqual(before.flows);
  });

  test('a build fails on the old ../assets form and succeeds cleanly with assets', () => {
    const oldProj = project({
      'src/index.js': 'export default () => 1;\n',
      'fnode.yml': `name: paths\nfeatures:\n  s::runtime.type: bun\n  copy:\n    options:\n      targets:\n        - src: ../assets\n          dest: dist/default\n`,
    }).projectRoot;
    const rOld = spawnSync(process.execPath, [path.join(REPO, 'src/fnode-cli/index.js'), 'build'], { cwd: oldProj, encoding: 'utf8', timeout: 120_000 });
    expect(rOld.status).not.toBe(0);
    expect(rOld.stderr + rOld.stdout).toContain('counts from the old flat workspace folder');
    expect(rOld.stderr + rOld.stdout).toContain('"assets"');
    expect(rOld.stderr + rOld.stdout).toContain('fnode migrate');

    const newProj = project({
      'src/index.js': 'export default () => 1;\n',
      'fnode.yml': `name: paths\nfeatures:\n  s::runtime.type: bun\n  copy:\n    options:\n      targets:\n        - src: assets\n          dest: dist/default\n`,
    }).projectRoot;
    const workspaceDir = workspaceOf(newProj, 'bun');
    const rNew = spawnSync(process.execPath, [path.join(REPO, 'src/fnode-cli/index.js'), 'build'], { cwd: newProj, encoding: 'utf8', timeout: 120_000 });
    expect({ status: rNew.status, err: rNew.stderr }).toMatchObject({ status: 0 });
    expect(fs.readdirSync(path.join(workspaceDir, 'dist/default/assets')).sort()).toEqual(['a.txt', 'b.md']);
  }, 240_000);

  test('fnode migrate rewrites them in a project that is on bun, and in a Rust one', () => {
    const cli = (args, cwd) => spawnSync(process.execPath, [path.join(REPO, 'src/fnode-cli/index.js'), ...args], { cwd, encoding: 'utf8', timeout: 120_000 });
    const onBun = project({ 'fnode.yml': FILE, 'packages/two/package.json': '{}' }).projectRoot;
    const shown = cli(['migrate', '--dry-run'], onBun);
    expect({ status: shown.status, err: shown.stderr }).toEqual({ status: 0, err: '' });
    expect(shown.stdout).toContain('fnode.yml:8 would say assets (from the project root) instead of ../assets');
    expect(fs.readFileSync(path.join(onBun, 'fnode.yml'), 'utf8')).toBe(FILE);
    expect(cli(['migrate'], onBun).status).toBe(0);
    expect(fs.readFileSync(path.join(onBun, 'fnode.yml'), 'utf8')).toContain('version: file:packages/two');

    const rust = 'name: rusty\nfeatures:\n  runtime:\n    type: rust\ndependencies:\n  one: { path: ../crates/one }\n';
    const files = { 'src/index.rs': 'pub fn default() -> i64 { 1 }\n', 'crates/one/src/lib.rs': '', 'crates/one/Cargo.toml': '[package]\nname = "one"\nversion = "0.1.0"\n' };
    const { projectRoot } = project({ 'fnode.yml': rust, ...files });
    const workspaceDir = workspaceOf(projectRoot, 'rust');
    const crate = () => /^one = .*$/m.exec(fs.readFileSync(path.join(workspaceDir, 'Cargo.toml'), 'utf8'))[0];
    const before = cli(['build', '--mode', 'file'], projectRoot);
    expect(before.status).not.toBe(0);
    expect(before.stderr + before.stdout).toContain('Write it from the project root: "crates/one"');
    expect(cli(['migrate'], projectRoot).status).toBe(0);
    expect(fs.readFileSync(path.join(projectRoot, 'fnode.yml'), 'utf8')).toBe(rust.replace('../crates', 'crates'));
    const after = cli(['build', '--mode', 'file'], projectRoot);
    expect({ status: after.status, err: after.stderr }).toMatchObject({ status: 0 });
    expect(crate()).toBe('one = { path = "../../crates/one" }');
    // Nothing is left to do in a Rust project: said as before.
    const again = cli(['migrate'], projectRoot);
    expect({ status: again.status, err: again.stderr.trim() }).toEqual({ status: 1, err: 'This project builds with the rust runtime; migrate moves projects to bun.' });
  }, 240_000);
});
