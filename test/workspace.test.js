import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE, projectRootOf, validateWorkspaceName, workspaceOf, workspacePaths, workspaceUmbrellaOf } from '../src/utils/workspace.js';

const REPO = path.resolve(import.meta.dir, '..');
const ROOT = path.resolve('/tmp/some/project');

describe('where the workspace of a project is (fnetai/cli#484)', () => {
  test('from the project to its workspace and back', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-ws-root-')));
    try {
      fs.writeFileSync(path.join(tmp, 'fnode.yml'), 'name: demo\n', 'utf8');
      expect(workspaceUmbrellaOf(tmp)).toBe(path.join(tmp, '.workspace'));
      expect(workspaceOf(tmp, 'bun')).toBe(path.join(tmp, '.workspace', 'bun'));
      expect(projectRootOf(workspaceUmbrellaOf(tmp))).toBe(tmp);
      expect(projectRootOf(tmp)).toBeNull();
      expect(projectRootOf(path.join(workspaceOf(tmp, 'bun'), 'dist'))).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(workspaceOf(ROOT, 'bun')).toBe(path.join(ROOT, '.workspace', 'bun'));
    expect(() => workspaceOf(ROOT)).toThrow(/non-empty workspace name/);
    expect(projectRootOf(workspaceUmbrellaOf(ROOT))).toBeNull();
  });

  test('the paths generated files hold are right for the layout of today and for a deeper one', () => {
    expect(workspacePaths({ workspaceDir: workspaceUmbrellaOf(ROOT), projectRoot: ROOT })).toEqual({
      rootFromWorkspace: '..', rootFromEntry: '../../..', workspaceFromRoot: '.workspace',
    });
    expect(workspacePaths({ workspaceDir: workspaceOf(ROOT, 'bun'), projectRoot: ROOT })).toEqual({
      rootFromWorkspace: '../..', rootFromEntry: '../../../..', workspaceFromRoot: '.workspace/bun',
    });
  });

  // A path written by hand is right for one depth only, and nothing says so until a project breaks.
  // What a pattern cannot see (a computed path) is for own-entries.test.js and the compares.
  const HELP = [
    /describe: 'Write serialisable flow IR to \.workspace\/<name>\/flow\.ir\.json'/,
    /describe: 'Workspace name under \.workspace\/'/,
    /`Install the compiled CLI binary from \.workspace\/<name>\/\.bin\/`/,
    /must stay inside \.workspace\/<name>\/\.out\/|refuses symlinked \.workspace\/<name>\/\.out directory/,
    /Do not edit inside \.workspace\//,
  ];

  function handWritten(rel, text) {
    const code = text.trim();
    if (/^(\/\/|\*|\/\*|\{#|#)/.test(code)) return false;
    if (rel.startsWith('src/')) {
      const noFlagProp = code.replace(/\bargv\.f?workspace\b/g, 'argv_ws');
      return (/\.workspace\b/.test(noFlagProp) && !HELP.some((one) => one.test(noFlagProp)))
        || /typesRootDir = ['"`]\.\.['"`]/.test(code)
        || /dirname\((this\.)?#?(context\.projectDir|workspaceDir)\)/.test(code)
        || /(resolve|join)\((this\.)?#?(context\.projectDir|workspaceDir), *['"`]\.\./.test(code);
    }
    // Between templates, ../ is a path in template/ and not in the workspace.
    const written = code.replace(/\{%-?\s*(include|import|from|extends)\b.*?%\}/g, '');
    return /['"`]\.\.\/\.\.\/\.\.(\/(src|cli|app)\b|['"`])/.test(written);
  }

  test('validateWorkspaceName accepts safe lowercase names and rejects invalid or reserved ones', () => {
    for (const ok of ['bun', 'rust', 'rust-alt', 'app_2', 'v1.2', '0a']) {
      expect(validateWorkspaceName(ok)).toBe(ok);
    }
    const bad = [
      '', ' ', 'Bun', 'ALT', 'a/b', 'a\\b', '.', '..', 'a.', 'a..', '-a', '_a', '.a',
      'a b', 'a:b', 'con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'nul.txt',
      true, false, null, undefined, 42, ['a', 'b'],
    ];
    for (const name of bad) {
      expect(() => validateWorkspaceName(name, { source: '--fworkspace' })).toThrow(/Invalid --fworkspace/);
    }
    expect(() => workspaceOf(ROOT, 'BadName')).toThrow(/Invalid workspace name/);
    expect(() => workspaceOf(ROOT, 'con')).toThrow(/reserved Windows device name/);
  });

  test('no source or template writes the name or the depth of the workspace by hand', () => {
    const found = [];
    for (const file of new Bun.Glob('{src,template}/**/*').scanSync({ cwd: REPO })) {
      const rel = file.split(path.sep).join('/');
      if (rel === 'src/utils/workspace.js' || rel.includes('node_modules')) continue;
      fs.readFileSync(path.join(REPO, file), 'utf8').split('\n').forEach((line, i) => {
        if (handWritten(rel, line)) found.push(`${rel}:${i + 1} ${line.trim()}`);
      });
    }
    expect(found).toEqual([]);
  });

  test('what counts as written by hand', () => {
    for (const line of ["path.join(dir, '.workspace')", "'.workspace/src/core'", '`${root}/.workspace/.bin`', "this.atom.typesRootDir = '..';", 'path.dirname(context.projectDir)', "path.resolve(workspaceDir, '..')"]) {
      expect([line, handWritten('src/a.js', line)]).toEqual([line, true]);
    }
    for (const line of ["import x from '../../../cli/index.js';", 'const x = `../../../app`;', "list.includes('../../../src/a.js')"]) {
      expect([line, handWritten('template/a.njk', line)]).toEqual([line, true]);
    }
    for (const line of ['{%- include "../../../core/a.njk" %}', '{%- from "../../../serves.njk" import a %}', "import a from '../../../core/a.js';", '// from .workspace/']) {
      expect([line, handWritten('template/a.njk', line)]).toEqual([line, false]);
    }
  });
});
