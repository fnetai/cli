import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPartialEnv,
  renderPartialFile,
  renderTemplateFiles,
  renderTemplatesDir,
} from '../src/builder/common/render-template.js';

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-render-contract-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

describe('renderTemplatesDir & renderTemplateFiles contract (fnetai/cli#531)', () => {
  test('A: defaults overwriteExisting to false and skips existing rendered & unmatched files', async () => {
    await withTmp(async (tmp) => {
      const tpl = path.join(tmp, 'tpl');
      const out = path.join(tmp, 'out');
      writeFile(tpl, 'keep.txt.njk', 'TEMPLATE {{ v }}');
      writeFile(tpl, 'new.txt.njk', 'NEW {{ v }}');
      writeFile(tpl, 'static-keep.txt', 'TEMPLATE_STATIC');
      writeFile(tpl, 'static-new.txt', 'NEW_STATIC');

      writeFile(out, 'keep.txt', 'USER_KEEP');
      writeFile(out, 'static-keep.txt', 'USER_STATIC_KEEP');

      const res = await renderTemplatesDir({
        dir: tpl,
        outDir: out,
        context: { v: 'ok' },
        copyUnmatchedAlso: true,
      });

      expect(fs.readFileSync(path.join(out, 'keep.txt'), 'utf8')).toBe('USER_KEEP');
      expect(fs.readFileSync(path.join(out, 'new.txt'), 'utf8')).toBe('NEW ok');
      expect(fs.readFileSync(path.join(out, 'static-keep.txt'), 'utf8')).toBe('USER_STATIC_KEEP');
      expect(fs.readFileSync(path.join(out, 'static-new.txt'), 'utf8')).toBe('NEW_STATIC');
      expect(res).toEqual({
        files: [{ from: 'new.txt.njk', to: 'new.txt' }],
        unmatched: [{ from: 'static-new.txt', to: 'static-new.txt' }],
      });
    });
  });

  test('A: overwriteExisting: true overwrites rendered and unmatched files', async () => {
    await withTmp(async (tmp) => {
      const tpl = path.join(tmp, 'tpl');
      const out = path.join(tmp, 'out');
      writeFile(tpl, 'a.txt.njk', 'UPDATED {{ v }}');
      writeFile(tpl, 'b.txt', 'UPDATED_STATIC');
      writeFile(out, 'a.txt', 'OLD');
      writeFile(out, 'b.txt', 'OLD_STATIC');

      const res = await renderTemplatesDir({
        dir: tpl,
        outDir: out,
        context: { v: 'yes' },
        copyUnmatchedAlso: true,
        overwriteExisting: true,
      });

      expect(fs.readFileSync(path.join(out, 'a.txt'), 'utf8')).toBe('UPDATED yes');
      expect(fs.readFileSync(path.join(out, 'b.txt'), 'utf8')).toBe('UPDATED_STATIC');
      expect(res).toEqual({
        files: [{ from: 'a.txt.njk', to: 'a.txt' }],
        unmatched: [{ from: 'b.txt', to: 'b.txt' }],
      });
    });
  });

  test('B: overlay resolves ./ and ../ includes and imports with context from first dir', async () => {
    await withTmp(async (tmp) => {
      const flowDir = path.join(tmp, 'flow');
      const nodeDir = path.join(tmp, 'node');

      // Parent lives ONLY in nodeDir, includes:
      // - ./only-flow.njk (exists ONLY in flowDir)
      // - ./both.njk (exists in BOTH -> flowDir must win)
      // - ./macros.njk via `import ... with context` (exists in BOTH -> flowDir must win)
      // - ../shared.njk via `from ... import` (exists ONLY in flowDir)
      // - ./nested/entry.njk (exists ONLY in nodeDir, which includes ../only-flow.njk)
      writeFile(
        nodeDir,
        'v2/index.js.njk',
        [
          '{%- import "./macros.njk" as m with context -%}',
          '{%- from "../shared.njk" import greet -%}',
          'only={% include "./only-flow.njk" %}',
          'both={% include "./both.njk" %}',
          'macro={{ m.say() }}',
          'from={{ greet() }}',
          'nested={% include "./nested/entry.njk" %}',
        ].join('\n')
      );
      writeFile(nodeDir, 'v2/both.njk', 'NODE_BOTH');
      writeFile(nodeDir, 'v2/macros.njk', '{% macro say() %}NODE_MACRO:{{ who }}{% endmacro %}');
      writeFile(nodeDir, 'v2/nested/entry.njk', '[{% include "../only-flow.njk" %}]');

      writeFile(flowDir, 'v2/only-flow.njk', 'FLOW_ONLY');
      writeFile(flowDir, 'v2/both.njk', 'FLOW_BOTH');
      writeFile(flowDir, 'v2/macros.njk', '{% macro say() %}FLOW_MACRO:{{ who }}{% endmacro %}');
      writeFile(flowDir, 'shared.njk', '{% macro greet() %}FLOW_SHARED{% endmacro %}');

      const env = createPartialEnv([flowDir, nodeDir]);
      const parentPath = path.join(nodeDir, 'v2/index.js.njk');
      const out = await renderPartialFile(parentPath, env, { who: 'ok' }, parentPath);

      expect(out).toBe([
        'only=FLOW_ONLY',
        'both=FLOW_BOTH',
        'macro=FLOW_MACRO:ok',
        'from=FLOW_SHARED',
        'nested=[FLOW_ONLY]',
      ].join('\n'));
    });
  });

  test('B: PartialLoader.resolve emits POSIX forward slashes for Windows paths', () => {
    const env = createPartialEnv(['C:\\tpl\\flow', 'C:\\tpl\\node']);
    const loader = env.loaders[0];
    expect(loader.resolve('C:\\tpl\\node\\v2\\index.js.njk', './modes/a2a.njk')).toBe('v2/modes/a2a.njk');
    expect(loader.resolve('C:\\tpl\\node\\v2\\nested\\entry.njk', '../serves.njk')).toBe('v2/serves.njk');
  });

  test('C: renderTemplateFiles finds entry files through overlay and respects precedence', async () => {
    await withTmp(async (tmp) => {
      const flowDir = path.join(tmp, 'flow');
      const nodeDir = path.join(tmp, 'node');
      const out = path.join(tmp, 'out');
      writeFile(nodeDir, 'index.html.njk', 'HTML_FROM_NODE');
      writeFile(nodeDir, 'index.js.njk', 'JS_FROM_NODE');
      writeFile(flowDir, 'index.js.njk', 'JS_FROM_FLOW');

      const res = await renderTemplateFiles({
        dir: [flowDir, nodeDir],
        files: ['index.js.njk', 'index.html.njk'],
        outDir: out,
      });

      expect(fs.readFileSync(path.join(out, 'index.js'), 'utf8')).toBe('JS_FROM_FLOW');
      expect(fs.readFileSync(path.join(out, 'index.html'), 'utf8')).toBe('HTML_FROM_NODE');
      expect(res.files).toEqual([
        { from: 'index.js.njk', to: 'index.js' },
        { from: 'index.html.njk', to: 'index.html' },
      ]);

      await expect(
        renderTemplateFiles({ dir: [flowDir, nodeDir], files: ['missing.njk'], outDir: out })
      ).rejects.toThrow('Template not found: missing.njk');
    });
  });

  test('D: symlinks to files and .njk templates are copied and rendered', async () => {
    await withTmp(async (tmp) => {
      const tpl = path.join(tmp, 'tpl');
      const ext = path.join(tmp, 'ext');
      const out = path.join(tmp, 'out');
      fs.mkdirSync(tpl, { recursive: true });
      writeFile(ext, 'ca.pem', 'CERT_DATA');
      writeFile(ext, 'linked.txt.njk', 'HELLO {{ name }}');
      fs.symlinkSync(path.join(ext, 'ca.pem'), path.join(tpl, 'ca.pem'));
      fs.symlinkSync(path.join(ext, 'linked.txt.njk'), path.join(tpl, 'linked.txt.njk'));

      const res = await renderTemplatesDir({
        dir: tpl,
        outDir: out,
        context: { name: 'sym' },
        copyUnmatchedAlso: true,
        overwriteExisting: true,
      });

      expect(fs.readFileSync(path.join(out, 'ca.pem'), 'utf8')).toBe('CERT_DATA');
      expect(fs.readFileSync(path.join(out, 'linked.txt'), 'utf8')).toBe('HELLO sym');
      expect(res.files).toEqual([{ from: 'linked.txt.njk', to: 'linked.txt' }]);
      expect(res.unmatched).toEqual([{ from: 'ca.pem', to: 'ca.pem' }]);
    });
  });

  test('D: static Both wins over rendered Both.njk when copyUnmatchedAlso is true', async () => {
    await withTmp(async (tmp) => {
      const tpl = path.join(tmp, 'tpl');
      const out = path.join(tmp, 'out');
      writeFile(tpl, 'Both.njk', 'RENDERED');
      writeFile(tpl, 'Both', 'STATIC_WINS');

      await renderTemplatesDir({
        dir: tpl,
        outDir: out,
        copyUnmatchedAlso: true,
        overwriteExisting: true,
      });

      expect(fs.readFileSync(path.join(out, 'Both'), 'utf8')).toBe('STATIC_WINS');
    });
  });

  test('D: fallbackToRoot allows ./part.njk inside sub/ to fall back to root part.njk', async () => {
    await withTmp(async (tmp) => {
      const tpl = path.join(tmp, 'tpl');
      const outFallback = path.join(tmp, 'out-fb');
      const outStrict = path.join(tmp, 'out-strict');
      writeFile(tpl, 'part.njk', 'ROOT_PART');
      writeFile(tpl, 'sub/page.txt.njk', 'PAGE:{% include "./part.njk" %}');

      await renderTemplatesDir({
        dir: tpl,
        outDir: outFallback,
        overwriteExisting: true,
        stripPartialNewline: false,
        fallbackToRoot: true,
      });
      expect(fs.readFileSync(path.join(outFallback, 'sub/page.txt'), 'utf8')).toBe('PAGE:ROOT_PART');

      // When sub/part.njk exists, it still wins over root part.njk
      writeFile(tpl, 'sub/part.njk', 'SUB_PART');
      await renderTemplatesDir({
        dir: tpl,
        outDir: outFallback,
        overwriteExisting: true,
        stripPartialNewline: false,
        fallbackToRoot: true,
      });
      expect(fs.readFileSync(path.join(outFallback, 'sub/page.txt'), 'utf8')).toBe('PAGE:SUB_PART');

      // Without fallbackToRoot, missing sibling throws
      fs.rmSync(path.join(tpl, 'sub/part.njk'));
      await expect(
        renderTemplatesDir({ dir: tpl, outDir: outStrict, overwriteExisting: true })
      ).rejects.toThrow('template not found');
    });
  });

  test('D: empty directories, dotfiles, unmatched alias, follow false/true, and missing dir', async () => {
    await withTmp(async (tmp) => {
      const missing = path.join(tmp, 'does-not-exist');
      await expect(
        renderTemplatesDir({ dir: missing, outDir: path.join(tmp, 'o') })
      ).rejects.toThrow(`Templates directory does not exist: ${missing}`);

      const tpl = path.join(tmp, 'tpl');
      const target = path.join(tmp, 'target');
      const outNoFollow = path.join(tmp, 'out-no');
      const outFollow = path.join(tmp, 'out-yes');
      fs.mkdirSync(path.join(tpl, 'empty-dir'), { recursive: true });
      writeFile(tpl, '.gitignore.njk', 'node_modules');
      writeFile(tpl, '.env', 'FOO=bar');
      writeFile(target, 'linked.njk', 'L');
      fs.symlinkSync(target, path.join(tpl, 'sym'), 'dir');

      const rNo = await renderTemplatesDir({
        dir: tpl,
        outDir: outNoFollow,
        copyUnmatchedAlso: false,
        unmatched: true,
        follow: false,
      });
      expect(fs.statSync(path.join(outNoFollow, 'empty-dir')).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(outNoFollow, '.gitignore'), 'utf8')).toBe('node_modules');
      expect(fs.readFileSync(path.join(outNoFollow, '.env'), 'utf8')).toBe('FOO=bar');
      expect(fs.existsSync(path.join(outNoFollow, 'sym/linked'))).toBe(false);
      expect(rNo.files).toEqual([{ from: '.gitignore.njk', to: '.gitignore' }]);

      const rYes = await renderTemplatesDir({
        dir: tpl,
        outDir: outFollow,
        unmatched: false,
        copyUnmatchedAlso: true,
        follow: true,
      });
      expect(fs.readFileSync(path.join(outFollow, 'sym/linked'), 'utf8')).toBe('L');
      expect(fs.existsSync(path.join(outFollow, '.env'))).toBe(false);
      expect(rYes.unmatched).toEqual([]);
    });
  });

  test('E: throws on unsupported pattern / ignore globs and glob chars in renderTemplateFiles', async () => {
    await withTmp(async (tmp) => {
      const tpl = path.join(tmp, 'tpl');
      const out = path.join(tmp, 'out');
      writeFile(tpl, 'keep.njk', 'KEEP');
      writeFile(tpl, 'src/index.yml.njk', 'SRC');
      writeFile(tpl, 'src/.keep', 'DOTKEEP');

      await expect(
        renderTemplatesDir({ dir: tpl, outDir: out, pattern: 'sub/*.njk' })
      ).rejects.toThrow("renderTemplatesDir only renders '**/*.njk'");

      await expect(
        renderTemplatesDir({ dir: tpl, outDir: out, pattern: ['keep.njk'] })
      ).rejects.toThrow("renderTemplatesDir only renders '**/*.njk'");

      await expect(
        renderTemplatesDir({ dir: tpl, outDir: out, ignore: '*.txt' })
      ).rejects.toThrow('Unsupported ignore pattern: *.txt');

      await expect(
        renderTemplatesDir({ dir: tpl, outDir: out, ignore: ['a/*/b'] })
      ).rejects.toThrow('Unsupported ignore pattern: a/*/b');

      await expect(
        renderTemplateFiles({ dir: tpl, files: ['sub/*.njk'], outDir: out })
      ).rejects.toThrow('renderTemplateFiles does not accept glob patterns');

      // Valid ignore: prefix/** ignores dir, nested files, and dotfiles
      const res = await renderTemplatesDir({
        dir: tpl,
        outDir: out,
        ignore: ['src/**'],
        copyUnmatchedAlso: true,
      });
      expect(fs.existsSync(path.join(out, 'src'))).toBe(false);
      expect(res).toEqual({
        files: [{ from: 'keep.njk', to: 'keep' }],
        unmatched: [],
      });
    });
  });
});
