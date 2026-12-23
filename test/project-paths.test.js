import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { fromWorkspace, resolveProjectPaths, resolveValue } from '../src/utils/project-paths.js';
import { migratePaths } from '../src/utils/migrate-paths.js';
import { workspaceOf, workspaceUmbrellaOf } from '../src/utils/workspace.js';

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

  test('of the old form keep their meaning and say how to write them now', () => {
    const places = project();
    expect(fromWorkspace('../assets', places)).toEqual({ path: '../assets', now: 'assets' });
    expect(fromWorkspace('../assets/*.md', places)).toEqual({ path: '../assets/*.md', now: 'assets/*.md' });
    expect(fromWorkspace('../../sibling', places)).toEqual({ path: '../../sibling', now: '../sibling' });
    expect(fromWorkspace('../**/*.md', places)).toEqual({ path: '../**/*.md', now: '**/*.md' });
  });

  test('of the old form that would name something else in the new one are not told to change', () => {
    const places = project({ 'sibling/of-the-project.txt': 'x', 'dist/two/package.json': '{}' });
    expect(fromWorkspace('../sibling', places)).toEqual({ path: '../sibling', now: 'sibling' });
    expect(fromWorkspace('../../sibling', places)).toEqual({ path: '../../sibling', notYet: '../sibling' });
    expect(fromWorkspace('../node_modules/lib/x.wasm', places)).toEqual({ path: '../node_modules/lib/x.wasm', notYet: 'node_modules/lib/x.wasm' });
    expect(fromWorkspace('../dist', places)).toEqual({ path: '../dist', notYet: 'dist' });
    // A package is never in the folders of the build.
    expect(resolveValue('file:../dist/two', 'version', places)).toMatchObject({ value: 'file:../dist/two', now: 'file:dist/two' });
    expect(resolveValue('file:dist/two', 'version', places)).toMatchObject({ value: 'file:../dist/two', now: undefined });
  });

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
    resolveProjectPaths({ features: { copy: { options: { targets: [target, target] } } } }, { ...places, kind: 'fnode', warn: () => {} });
    expect(target.src).toBe('../../sibling');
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
    const doc = {
      name: '../assets',
      features: { copy: { options: { targets: [
        { src: 'assets', dest: 'dist' },
        { src: ['../assets/a.txt', '!assets/b.md', '!**/*.map'], dest: '../assets' },
      ] } } },
      dependencies: [
        { package: 'two', version: 'file:packages/two' },
        { package: 'two-old', version: 'file:../packages/two' },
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
      'file:../packages/two', 'file:../packages/two', '../packages/two', '^18.2', 'file:///opt/x', 'link:packages', 'link:../packages/two', '../crates/one',
    ]);
    expect(said).toEqual([
      'Warning: copy: "../assets/a.txt" counts from the workspace folder. Write it from the project root: "assets/a.txt" (fnode migrate does it). A later version will not take the old form.',
      'Warning: dependencies: two-old: "file:../packages/two" counts from the workspace folder. Write it from the project root: "file:packages/two" (fnode migrate does it). A later version will not take the old form.',
    ]);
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

  test('a build copies the same files for both forms, and names the old one once', () => {
    const built = {};
    for (const src of ['../assets', 'assets']) {
      const { projectRoot } = project({
        'src/index.js': 'export default () => 1;\n',
        'fnode.yml': `name: paths\nfeatures:\n  s::runtime.type: bun\n  copy:\n    options:\n      targets:\n        - src: ${src}\n          dest: dist/default\n`,
      });
      const workspaceDir = workspaceOf(projectRoot, 'bun');
      const run = spawnSync(process.execPath, [path.join(REPO, 'src/fnode-cli/index.js'), 'build'], { cwd: projectRoot, encoding: 'utf8', timeout: 120_000 });
      expect({ status: run.status, err: run.stderr }).toMatchObject({ status: 0 });
      built[src] = {
        copied: fs.readdirSync(path.join(workspaceDir, 'dist/default/assets')).sort(),
        script: fs.readFileSync(path.join(workspaceDir, 'build.js'), 'utf8'),
        warnings: (run.stdout + run.stderr).split('\n').filter((line) => line.includes('counts from the workspace folder')).length,
      };
    }
    expect(built.assets).toEqual({ ...built['../assets'], warnings: 0 });
    expect(built['../assets']).toMatchObject({ copied: ['a.txt', 'b.md'], warnings: 1 });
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
    expect({ status: before.status, err: before.stderr }).toMatchObject({ status: 0 });
    expect(before.stderr).toContain('Write it from the project root: "crates/one"');
    const written = crate();
    expect(cli(['migrate'], projectRoot).status).toBe(0);
    expect(fs.readFileSync(path.join(projectRoot, 'fnode.yml'), 'utf8')).toBe(rust.replace('../crates', 'crates'));
    const after = cli(['build', '--mode', 'file'], projectRoot);
    expect(after.stderr).not.toContain('counts from the workspace folder');
    expect(crate()).toBe(written);
    expect(written).toBe('one = { path = "../../crates/one" }');
    // Nothing is left to do in a Rust project: said as before.
    const again = cli(['migrate'], projectRoot);
    expect({ status: again.status, err: again.stderr.trim() }).toEqual({ status: 1, err: 'This project builds with the rust runtime; migrate moves projects to bun.' });
  }, 240_000);
});
